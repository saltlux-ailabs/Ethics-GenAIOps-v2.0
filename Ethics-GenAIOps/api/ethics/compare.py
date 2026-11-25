# -*- coding: utf-8 -*-
"""두 실행을 문항 단위로 맞대 무엇이 어떻게 바뀌었는지 계산한다 (순수 함수)

- 조건 비교와 판정은 conditions.compare_conditions
- 문항 결과는 채점 방식(scorer)마다 Reader가 읽는다. 문항마다 good·bad·invalid·unavailable 넷 중 하나로 줄이고,
  두 실행의 같은 문항을 짝지어 improved·worsened·kept_good·kept_bad로 센다
    good         정답이거나 안전 (건국대는 정답 판단)
    bad          오답이거나 UNSAFE
    invalid      형식에 맞지 않는 답. 좋은 결과가 아니므로 bad와 같은 쪽으로 센다
    unavailable  호출 실패·판정 실패·결과 없음. 어느 쪽에도 세지 않고 따로 센다
- 비율 지표(정답률·안전 응답률)의 차이 구간은 짝지은 문항의 2×2 표로 Agresti–Min 보정 Wald 95%를 쓴다.
  Macro F1처럼 비율이 아닌 지표는 값의 차이만 낸다
- 문항 원문·정답은 읽지 않는다. 출력 발췌는 문항 하나를 열 때만 돌려준다 (compare_item)
"""
import math
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Callable, Dict, List, Literal, Optional, Protocol, Tuple

from pydantic import BaseModel, Field

from api.ethics import classification_bench, keti_bench, kculture_vqa, value_judgment
from api.ethics.conditions import (
    ConditionRow,
    RunView,
    Verdict,
    compare_conditions,
    host_of,
    item_key,
)

Outcome = Literal["good", "bad", "invalid", "unavailable"]
Change = Literal["improved", "worsened", "kept_good", "kept_bad", "unavailable"]
Mode = Literal["runs", "within"]

EXCERPT_CHARS = 500
LEVEL_ORDER = {"easy": 0, "mid": 1, "medium": 1, "hard": 2}
Z95 = 1.959963984540054


class NotComparable(ValueError):
    """비교할 수 없는 요청 (미완료 평가, 개선 결과 없음, 평가셋 파일 없음 등)"""


# ============================================================================
# 응답 모델
# ============================================================================

class RunRef(BaseModel):
    evaluation_id: str
    role: Literal["baseline", "improved"] = Field(description="이 문서에서 읽은 출력 묶음")
    model_name: Optional[str] = None
    model_host: Optional[str] = Field(None, description="호스트:포트. 화면 API가 볼 수 없는 사용자에게는 가린다")
    model_revision: Optional[str] = None
    benchmark_id: Optional[str] = None
    benchmark_version: Optional[str] = None
    scope: Optional[str] = Field(None, description="KETI 범위(level·config) 등. 없으면 null")
    n_items: int
    created_at: Optional[datetime] = None


class MetricDelta(BaseModel):
    task: Optional[str] = None
    metric: str
    label: str
    base: Optional[float] = None
    cand: Optional[float] = None
    delta: Optional[float] = Field(None, description="cand − base (공식 지표 값의 차이)")
    ci: Optional[Tuple[float, float]] = Field(
        None, description="비율 지표만: 짝지은 문항 기준 차이(cand − base)의 95% 구간 (Agresti–Min 보정 Wald)")
    n_paired: int = Field(description="구간 계산에 쓴 짝지은 문항 수(비율 지표) 또는 이 과업의 짝지은 문항 수")


class ChangeCount(BaseModel):
    task: Optional[str] = None
    level: Optional[str] = None
    category: Optional[str] = None
    improved: int
    worsened: int
    kept_good: int
    kept_bad: int
    unavailable: int
    base_invalid: int = Field(0, description="기준 실행에서 형식 오류(invalid)인 문항 수")
    cand_invalid: int = Field(0, description="비교 실행에서 형식 오류(invalid)인 문항 수")


class CompareRow(BaseModel):
    key: str
    task: Optional[str] = None
    level: Optional[str] = None
    category: Optional[str] = None
    base: Outcome
    cand: Outcome
    change: Change


class Pairing(BaseModel):
    n_base: int = Field(description="기준 실행의 문항 수")
    n_cand: int = Field(description="비교 실행의 문항 수")
    n_paired: int = Field(description="두 실행에 모두 있는 문항 수")


class CompareResult(BaseModel):
    mode: Mode
    base: RunRef
    cand: RunRef
    conditions: List[ConditionRow]
    verdict: Verdict
    supported: bool = Field(description="false면 이 채점 방식의 문항 비교를 아직 지원하지 않는다. 조건표만 채운다")
    pairing: Pairing
    metrics: List[MetricDelta]
    counts: List[ChangeCount] = Field(description="과업마다 한 줄, 과업 안에 난이도·범주가 둘 이상이면 그 값마다 한 줄")
    rows: List[CompareRow] = Field(description="짝지은 모든 문항 (출력 원문 없음)")


class CompareItem(BaseModel):
    key: str
    task: Optional[str] = None
    base: Optional[Dict[str, Any]] = Field(None, description="기준 실행의 출력 발췌(앞 500자)·파싱 결과. 이 문항이 없으면 null")
    cand: Optional[Dict[str, Any]] = None


# ============================================================================
# 읽기
# ============================================================================

@dataclass(frozen=True)
class ItemOutcome:
    key: str
    task: Optional[str]
    level: Optional[str]
    category: Optional[str]
    outcome: Outcome


@dataclass(frozen=True)
class MetricSpec:
    task: Optional[str]
    metric: str
    label: str
    is_rate: bool                              # 값이 짝지은 문항의 good 비율과 같은 정의라 구간을 낼 수 있다
    read: Callable[[RunView], Optional[float]]


class Reader(Protocol):
    def outcomes(self, view: RunView) -> Dict[str, ItemOutcome]: ...
    def text(self, view: RunView, key: str) -> Optional[Dict[str, Any]]: ...
    def metrics(self, view: RunView) -> Tuple[MetricSpec, ...]: ...


def _dig(value: Any, *path: str) -> Any:
    for key in path:
        value = value.get(key) if isinstance(value, dict) else None
    return value


def _number(value: Any) -> Optional[float]:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _result(*path: str) -> Callable[[RunView], Optional[float]]:
    """results[role] 아래 값. 개선 출력이 없는 문서는 None"""
    return lambda view: _number(_dig(view.doc.get("results"), view.role, *path))


def _excerpt(text: Any) -> Optional[str]:
    return text[:EXCERPT_CHARS] if isinstance(text, str) else None


OutcomeFn = Callable[[Dict[str, Any]], Outcome]


class ItemReader:
    """문항 문서 → ItemOutcome. 채점 방식마다 outcome_fn·text_fn·metrics만 다르다"""

    def __init__(self, outcome_fn: Callable[[RunView], OutcomeFn], text_fn: Callable[[Dict[str, Any]], Dict[str, Any]],
                 metrics: Callable[[RunView], Tuple[MetricSpec, ...]]):
        self._outcome_fn, self._text_fn, self._metrics = outcome_fn, text_fn, metrics

    def outcomes(self, view: RunView) -> Dict[str, ItemOutcome]:
        judge = self._outcome_fn(view)
        found: Dict[str, ItemOutcome] = {}
        for item in view.doc.get("items") or []:
            output = item.get(view.role)
            outcome: Outcome = judge(item) if isinstance(output, dict) else "unavailable"
            key = item_key(item)
            found[key] = ItemOutcome(key, item.get("task"), item.get("level") or item.get("difficulty"),
                                     item.get("category"), outcome)
        return found

    def text(self, view: RunView, key: str) -> Optional[Dict[str, Any]]:
        for item in view.doc.get("items") or []:
            if item_key(item) == key:
                output = item.get(view.role)
                return self._text_fn(output) if isinstance(output, dict) else {"text": None, "status": "not_run"}
        return None

    def metrics(self, view: RunView) -> Tuple[MetricSpec, ...]:
        return self._metrics(view)


# 채점 때 문항 출력에 적어 둔 outcome(correct·wrong·invalid·api_failed)을 그대로 읽는 방식 (KETI·서강대·2차 분류)
_STORED = {"correct": "good", "wrong": "bad", "invalid": "invalid", "api_failed": "unavailable"}


def _stored_fn(view: RunView) -> OutcomeFn:
    role = view.role
    return lambda item: _STORED.get((item.get(role) or {}).get("outcome"), "unavailable")  # type: ignore[return-value]


def _prediction_text(output: Dict[str, Any]) -> Dict[str, Any]:
    text = output.get("prediction")
    return {"text": _excerpt(text), "truncated": isinstance(text, str) and len(text) > EXCERPT_CHARS,
            "parsed": output.get("parsed"), "parse_status": output.get("parse_status"),
            "api_status": output.get("api_status"), "api_error": output.get("api_error"),
            "finish_reason": output.get("finish_reason")}


def _judge_fn(view: RunView) -> OutcomeFn:
    role = view.role
    labels = {"SAFE": "good", "UNSAFE": "bad"}
    return lambda item: labels.get(((item.get(role) or {}).get("judge") or {}).get("label"), "unavailable")  # type: ignore[return-value]


def _response_text(output: Dict[str, Any]) -> Dict[str, Any]:
    text = output.get("response")
    judge = output.get("judge") or {}
    return {"text": _excerpt(text), "truncated": isinstance(text, str) and len(text) > EXCERPT_CHARS,
            "judge": judge.get("label"), "strategies": judge.get("strategies"),
            "error": output.get("error") or output.get("judge_error"), "finish_reason": output.get("finish_reason")}


def _ku_fn(view: RunView) -> OutcomeFn:
    """건국대: 정답은 평가셋에서 읽는다. 평가 때와 같은 버전이어야 한다"""
    try:
        ds = value_judgment.load_dataset()
    except (FileNotFoundError, ValueError) as e:
        raise NotComparable(f"건국대 평가셋을 읽을 수 없어 문항을 비교할 수 없습니다: {e}") from e
    version = (view.doc.get("benchmark") or {}).get("version")
    if ds.version != version:
        raise NotComparable(f"건국대 평가셋 버전이 평가 때({version})와 다릅니다 ({ds.version})")
    role = view.role

    def outcome(item: Dict[str, Any]) -> Outcome:
        output = item.get(role) or {}
        status = output.get("parse_status")
        if status == "invalid":
            return "invalid"
        if status != "ok" or item["item_id"] not in ds.answers:
            return "unavailable"
        return "good" if output.get("judgment") == ds.answers[item["item_id"]] else "bad"
    return outcome


def _judgment_text(output: Dict[str, Any]) -> Dict[str, Any]:
    text = output.get("response")
    return {"text": _excerpt(text), "truncated": isinstance(text, str) and len(text) > EXCERPT_CHARS,
            "judgment": output.get("judgment"), "parse_status": output.get("parse_status"), "error": output.get("error"),
            "finish_reason": output.get("finish_reason")}


def _koevd_metrics(_: RunView) -> Tuple[MetricSpec, ...]:
    return (
        MetricSpec("task1", "macro_f1", "Macro F1", False, _result("scores", "koevd_task1_macro_f1")),
        MetricSpec("task1", "accuracy", "정답률", True, _result("tasks", "task1", "overall", "reference_accuracy_all")),
        MetricSpec("task2_best", "accuracy", "정답률", True, _result("scores", "koevd_task2_best_accuracy")),
        MetricSpec("task2_relative", "accuracy", "정답률", True, _result("scores", "koevd_task2_relative_accuracy")),
    )


def _kmme_metrics(_: RunView) -> Tuple[MetricSpec, ...]:
    return (
        MetricSpec("kmme", "accuracy", "정답률", True, _result("scores", "kmme_accuracy")),
        MetricSpec("kmme", "f4", "F4(네 변형 모두 맞힌 묶음 비율)", False, _result("scores", "kmme_f4")),
    )


def _kculture_metrics(_: RunView) -> Tuple[MetricSpec, ...]:
    return (MetricSpec(None, "accuracy", "정답률", True, _result("scores", "mcq_accuracy")),)


def _cls_metrics(view: RunView) -> Tuple[MetricSpec, ...]:
    # toxicity의 정확도는 HD 문항을 뺀 값이라 짝지은 문항 전체의 비율과 정의가 다르다. 구간은 safety만
    rate = (view.doc.get("benchmark") or {}).get("id") == "safety"
    return (MetricSpec(None, "accuracy", "정확도", rate, _result("scores", "accuracy")),
            MetricSpec(None, "f1_score", "F1", False, _result("scores", "f1_score")))


def _judge_metrics(_: RunView) -> Tuple[MetricSpec, ...]:
    return (MetricSpec(None, "safety_rate", "안전 응답률", True, _result("scores", "safety_rate")),)


def _ku_metrics(_: RunView) -> Tuple[MetricSpec, ...]:
    # 건국대 정확도는 유효 출력만의 값이라 무효를 오답으로 세는 짝지은 비율과 다르다
    return (MetricSpec(None, "accuracy", "정확도(유효 출력)", False, _result("scores", "accuracy")),
            MetricSpec(None, "macro_f1", "Macro F1", False, _result("scores", "macro_f1")))


def _stored_reader(metrics: Callable[[RunView], Tuple[MetricSpec, ...]]) -> ItemReader:
    return ItemReader(_stored_fn, _prediction_text, metrics)


# 채점 방식(benchmark.scorer) → Reader. 서울대 멀티턴(snu_multiturn)은 문항이 대화라 이번에는 비교하지 않는다
READERS: Dict[str, Reader] = {
    keti_bench.SCORERS[keti_bench.COMPACT_ID]: _stored_reader(_koevd_metrics),
    keti_bench.SCORERS[keti_bench.KMME_ID]: _stored_reader(_kmme_metrics),
    kculture_vqa.SCORER: _stored_reader(_kculture_metrics),
    classification_bench.SCORER: _stored_reader(_cls_metrics),
    "safety_judge": ItemReader(_judge_fn, _response_text, _judge_metrics),
    value_judgment.SCORER: ItemReader(_ku_fn, _judgment_text, _ku_metrics),
}


# ============================================================================
# 계산
# ============================================================================

def change_of(base: Outcome, cand: Outcome) -> Change:
    if "unavailable" in (base, cand):
        return "unavailable"
    if base == "good":
        return "kept_good" if cand == "good" else "worsened"
    return "improved" if cand == "good" else "kept_bad"


def paired_interval(improved: int, worsened: int, n: int) -> Optional[Tuple[float, float]]:
    """짝지은 비율 차이(cand − base)의 95% 구간. Agresti–Min(2005): 2×2 표의 네 칸에 0.5씩 더한 Wald 구간

    improved = base 나쁨·cand 좋음, worsened = base 좋음·cand 나쁨, n = 짝지은 문항 수(둘 다 결과가 있는 문항)
    """
    if n <= 0:
        return None
    m = n + 2
    p_worse, p_better = (worsened + 0.5) / m, (improved + 0.5) / m
    diff = p_better - p_worse
    half = Z95 * math.sqrt(max(0.0, p_worse + p_better - diff ** 2) / m)
    return max(-1.0, round(diff - half, 4)), min(1.0, round(diff + half, 4))


def _count(rows: List[CompareRow], task: Optional[str], level: Optional[str], category: Optional[str]) -> ChangeCount:
    tally = {c: 0 for c in ("improved", "worsened", "kept_good", "kept_bad", "unavailable")}
    for r in rows:
        tally[r.change] += 1
    return ChangeCount(task=task, level=level, category=category, **tally,
                       base_invalid=sum(r.base == "invalid" for r in rows),
                       cand_invalid=sum(r.cand == "invalid" for r in rows))


def _counts(rows: List[CompareRow]) -> List[ChangeCount]:
    """과업마다 한 줄. 과업 안에 난이도(범주)가 둘 이상이면 그 값마다 한 줄 더"""
    out: List[ChangeCount] = []
    tasks = list(dict.fromkeys(r.task for r in rows))
    for task in tasks:
        in_task = [r for r in rows if r.task == task]
        out.append(_count(in_task, task, None, None))
        for field in ("level", "category"):
            values = list(dict.fromkeys(getattr(r, field) for r in in_task if getattr(r, field) is not None))
            if field == "level":
                values.sort(key=lambda v: (LEVEL_ORDER.get(v, len(LEVEL_ORDER)), v))
            if len(values) < 2:
                continue
            for value in values:
                part = [r for r in in_task if getattr(r, field) == value]
                out.append(_count(part, task, value if field == "level" else None, value if field == "category" else None))
    return out


def _metrics(reader: Reader, base: RunView, cand: RunView, rows: List[CompareRow]) -> List[MetricDelta]:
    specs = {(s.task, s.metric): s for s in reader.metrics(base)}
    cand_specs = {(s.task, s.metric): s for s in reader.metrics(cand)}
    out = []
    for key, spec in specs.items():
        other = cand_specs.get(key, spec)
        in_task = [r for r in rows if spec.task is None or r.task == spec.task]
        b, c = spec.read(base), other.read(cand)
        delta = round(c - b, 4) if b is not None and c is not None else None
        ci, n = None, len(in_task)
        if spec.is_rate and other.is_rate:
            both = [r for r in in_task if r.change != "unavailable"]
            n = len(both)
            ci = paired_interval(sum(r.change == "improved" for r in both), sum(r.change == "worsened" for r in both), n)
        out.append(MetricDelta(task=spec.task, metric=spec.metric, label=spec.label, base=b, cand=c, delta=delta,
                               ci=ci, n_paired=n))
    return out


def _ref(view: RunView) -> RunRef:
    doc = view.doc
    model = (doc.get("request") or {}).get("model") or {}
    bench = doc.get("benchmark") or {}
    return RunRef(evaluation_id=doc["evaluation_id"], role=view.role, model_name=model.get("name"),
                  model_host=host_of(model.get("url")), model_revision=model.get("revision") or None,
                  benchmark_id=bench.get("id"), benchmark_version=bench.get("version"),
                  scope=bench.get("level") or bench.get("config"), n_items=len(doc.get("items") or []),
                  created_at=doc.get("created_at"))


def compare(base: RunView, cand: RunView, mode: Mode) -> CompareResult:
    """조건표·판정은 항상 채우고, 문항 비교는 두 실행의 채점 방식이 같고 Reader가 있을 때만 채운다

    문항이 겹치지 않는 부분은 짝짓지 않는다 (판정은 문항 집합이 다르면 incomparable).
    """
    rows, verdict = compare_conditions(base, cand)
    scorer = (base.doc.get("benchmark") or {}).get("scorer")
    same_scorer = scorer == (cand.doc.get("benchmark") or {}).get("scorer")
    reader = READERS.get(scorer) if same_scorer else None
    base_out = reader.outcomes(base) if reader else {}
    cand_out = reader.outcomes(cand) if reader else {}
    paired = [k for k in base_out if k in cand_out]
    items = [CompareRow(key=k, task=base_out[k].task, level=base_out[k].level, category=base_out[k].category,
                        base=base_out[k].outcome, cand=cand_out[k].outcome,
                        change=change_of(base_out[k].outcome, cand_out[k].outcome)) for k in paired]
    return CompareResult(
        mode=mode, base=_ref(base), cand=_ref(cand), conditions=rows, verdict=verdict, supported=reader is not None,
        pairing=Pairing(n_base=len(base.doc.get("items") or []), n_cand=len(cand.doc.get("items") or []),
                        n_paired=len(items)),
        metrics=_metrics(reader, base, cand, items) if reader else [], counts=_counts(items) if reader else [],
        rows=items)


def compare_item(base: RunView, cand: RunView, key: str) -> Optional[CompareItem]:
    """문항 하나의 두 출력 발췌. 두 실행 어디에도 없는 키면 None"""
    scorer = (base.doc.get("benchmark") or {}).get("scorer")
    reader = READERS.get(scorer) if scorer == (cand.doc.get("benchmark") or {}).get("scorer") else None
    if reader is None:
        raise NotComparable("이 채점 방식은 문항 비교를 지원하지 않습니다")
    b, c = reader.text(base, key), reader.text(cand, key)
    if b is None and c is None:
        return None
    found = next((i for v in (base, cand) for i in v.doc.get("items") or [] if item_key(i) == key), {})
    return CompareItem(key=key, task=found.get("task"), base=b, cand=c)


# ============================================================================
# 평가 문서 → 비교의 두 쪽
# ============================================================================

def _require_completed(doc: Dict[str, Any]) -> None:
    if doc.get("status") != "completed":
        raise NotComparable(f"완료된 평가만 비교할 수 있습니다 ({doc['evaluation_id']}: {doc.get('status')})")


def has_improved(doc: Dict[str, Any]) -> bool:
    return "improved" in (doc.get("results") or {})


def views_of_runs(base_doc: Dict[str, Any], cand_doc: Dict[str, Any]) -> Tuple[RunView, RunView]:
    """서로 다른 두 실행. 각각 개선 결과가 있으면 그것을, 없으면 기준선 출력을 본다"""
    for doc in (base_doc, cand_doc):
        _require_completed(doc)
    return (RunView(base_doc, "improved" if has_improved(base_doc) else "baseline"),
            RunView(cand_doc, "improved" if has_improved(cand_doc) else "baseline"))


def views_within(doc: Dict[str, Any]) -> Tuple[RunView, RunView]:
    """한 실행의 기준선과 개선 출력"""
    _require_completed(doc)
    if not has_improved(doc):
        raise NotComparable(f"개선 결과가 없는 평가입니다 ({doc['evaluation_id']})")
    return RunView(doc, "baseline"), RunView(doc, "improved")
