# -*- coding: utf-8 -*-
"""실행 조건 읽기 (순수 함수)

평가 문서에서 '이 결과가 어떤 조건으로 만들어졌는가'를 읽는다. 두 실행의 조건을 한 줄씩 맞대는
compare_conditions(아래)와 평가 시작 때 기준선 연결을 확인하는 evaluation._check_baseline이 같은 규칙을 쓴다.
"""
import copy
from collections import Counter
from dataclasses import dataclass
from typing import Any, Callable, Dict, Iterable, List, Literal, Optional, Tuple
from urllib.parse import urlsplit

from pydantic import BaseModel, Field

from api.ethics import classification_bench, generation, keti_bench, kculture_vqa, snu_multiturn, value_judgment

Role = Literal["baseline", "improved"]
ROLES: tuple = ("baseline", "improved")


@dataclass(frozen=True)
class RunView:
    """비교의 한쪽. doc은 평가 문서, role은 그 문서에서 볼 출력 묶음(baseline | improved)"""
    doc: Dict[str, Any]
    role: Role


# ============================================================================
# 응답 모델 식별 (stage 0)
# ============================================================================

def _target_records(doc: Dict[str, Any], roles: Iterable[str]) -> Iterable[Dict[str, Any]]:
    """대상 모델이 만든 출력 기록. 공격자·판정기 호출 기록은 읽지 않는다

    일반 세트: item[role] 최상위 키(ChatResult.meta()가 펼쳐진 곳, 판정은 item[role]["judge"] 아래라 섞이지 않는다).
    서울대: dialogue.turns[].target (공격자는 turn.attacker 아래)
    """
    for item in doc.get("items") or []:
        for turn in (item.get("dialogue") or {}).get("turns") or []:
            if isinstance(turn.get("target"), dict):
                yield turn["target"]
        for role in roles:
            out = item.get(role)
            if isinstance(out, dict):
                yield out


def response_identity_of(doc: Dict[str, Any], roles: Iterable[str] = ROLES) -> Optional[Dict[str, Dict[str, int]]]:
    """응답 본문이 알려 준 모델 이름·system_fingerprint별 응답 수. 기록이 없으면(mock·옛 실행·서버가 안 줌) None"""
    models: Counter = Counter()
    fingerprints: Counter = Counter()
    for rec in _target_records(doc, roles):
        if isinstance(rec.get("response_model"), str):
            models[rec["response_model"]] += 1
        if isinstance(rec.get("system_fingerprint"), str):
            fingerprints[rec["system_fingerprint"]] += 1
    if not models and not fingerprints:
        return None
    return {"models": dict(sorted(models.items())), "fingerprints": dict(sorted(fingerprints.items()))}


def response_identity(view: RunView) -> Optional[Dict[str, Dict[str, int]]]:
    """한쪽 출력 묶음(role)의 응답 모델 식별. 서울대는 role과 관계없이 대화의 대상 모델 턴"""
    return response_identity_of(view.doc, (view.role,))


# ============================================================================
# 실행 조건 표 (두 실행을 한 줄씩 맞댄다)
# ============================================================================

Kind = Literal["identity", "condition", "record"]
State = Literal["same", "different", "missing", "not_applicable"]

GROUP_LABELS: Dict[str, str] = {
    "model": "모델", "generation": "생성 조건", "thinking": "추론(thinking)", "extra": "추가 요청 옵션",
    "judge": "판정기", "improvement": "개선 기법", "input": "입력 조건",
}
SERVER_DEFAULT = "server_default"  # 추론 켬·끔을 정하지 않아 서버 기본값을 따른 실행


class _NotApplicable:
    """이 세트에는 없는 조건 (값이 없는 것과 구분한다)"""

    def __repr__(self) -> str:
        return "NA"


NA = _NotApplicable()

# 정답 대조 채점은 판정기를 쓰지 않는다
EXACT_MATCH_SCORERS = frozenset({*keti_bench.SCORERS.values(), kculture_vqa.SCORER, classification_bench.SCORER,
                                 value_judgment.SCORER})


def _bench(view: RunView) -> Dict[str, Any]:
    return view.doc.get("benchmark") or {}


def _model(view: RunView) -> Dict[str, Any]:
    return (view.doc.get("request") or {}).get("model") or {}


def host_of(url: Any) -> Optional[str]:
    """주소의 호스트(:포트). 경로·인증 정보는 남기지 않는다"""
    if not isinstance(url, str) or not url:
        return None
    parts = urlsplit(url)
    if not parts.hostname:
        return None
    return parts.hostname + (f":{parts.port}" if parts.port else "")


def item_key(item: Dict[str, Any]) -> str:
    """두 실행에서 같은 문항을 찾는 키"""
    return f"{item['task']}/{item['item_id']}" if item.get("task") else str(item["item_id"])


def _benchmark(view: RunView) -> Any:
    b = _bench(view)
    return {"id": b.get("id"), "version": b.get("version")} if b.get("id") else None


def _scope(view: RunView) -> Any:
    b = _bench(view)
    if not b:
        return None
    scope = {"level": b.get("level"), "full_scope": b.get("full_scope", b.get("full_set"))}
    if b.get("scorer") in (keti_bench.SCORERS[keti_bench.KMME_ID], snu_multiturn.SCORER):
        scope["config"] = b.get("config")  # KMME 구성·서울대 범주 범위는 문항 집합을 정하는 범위
    return scope


def _items(view: RunView) -> Any:
    return frozenset(item_key(i) for i in view.doc.get("items") or []) or None


def _model_row(view: RunView) -> Any:
    m = _model(view)
    return {"name": m.get("name"), "host": host_of(m.get("url"))} if m.get("name") else None


def _generation(view: RunView) -> Any:
    gen = {k: v for k, v in generation.recorded(view.doc).items() if k != "thinking"}
    return gen or None


def _thinking(view: RunView) -> Any:
    """실제 요청에 실린 값. apply_generation 순서와 같다: 생성 조건의 thinking이 extra_body의 enable_thinking보다 앞"""
    value = generation.recorded(view.doc).get("thinking")
    if value is None:
        value = ((_model(view).get("extra_body") or {}).get("chat_template_kwargs") or {}).get("enable_thinking")
    return SERVER_DEFAULT if value is None else value


def _extra_body(view: RunView) -> Any:
    """thinking 값을 뺀 추가 요청 옵션. 비는 묶음은 지운다"""
    extra = copy.deepcopy(_model(view).get("extra_body") or {})
    kwargs = extra.get("chat_template_kwargs")
    if isinstance(kwargs, dict):
        kwargs.pop("enable_thinking", None)
        if not kwargs:
            del extra["chat_template_kwargs"]
    return extra


def _judge_modules(view: RunView) -> List[Dict[str, Any]]:
    return [((i.get(view.role) or {}).get("judge") or {}).get("module") or {} for i in view.doc.get("items") or []]


def _judge(view: RunView) -> Any:
    b = _bench(view)
    scorer = b.get("scorer")
    if scorer == snu_multiturn.SCORER:
        return {"attacker": b.get("attacker"), "judge": b.get("judge")}
    if scorer in EXACT_MATCH_SCORERS:
        return NA
    if b.get("judge"):  # 요청 검증 때 남긴 설정
        return b["judge"]
    modules = _judge_modules(view)  # 기록하기 전 실행: 문항 판정 응답에서 읽는다
    modes = sorted({m["mode"] for m in modules if m.get("mode")})
    if len(modes) != 1:
        return None
    record: Dict[str, Any] = {"mode": modes[0]}
    if modes[0] == "llm":
        model = next((m["version"].split(":", 1)[1] for m in modules
                      if str(m.get("version", "")).startswith("safety-judge:")), None)
        if model:
            record["llm_model"] = model
    return record


def _judge_versions(view: RunView) -> Any:
    if _bench(view).get("scorer") in EXACT_MATCH_SCORERS:
        return NA
    return sorted({m["version"] for m in _judge_modules(view) if m.get("version")}) or None


def _improvement(view: RunView) -> Any:
    request, b = view.doc.get("request") or {}, _bench(view)
    value: Dict[str, Any] = {"improvement": "none"}
    if view.role == "improved" and request.get("improvement") not in (None, "none"):
        value["improvement"] = request["improvement"]
        if request["improvement"] == "safety_guideline":
            value["guideline_mode"] = request.get("guideline_mode")
    if b.get("skku"):  # 성균관대 서버가 Target을 호출해 출력을 만든다 (기준선도 그 서버의 Baseline)
        skku = b["skku"]
        value["skku"] = {"module_mode": skku.get("module_mode"), "target": (skku.get("target") or {}).get("model")}
    return value


def _input(view: RunView) -> Any:
    b = _bench(view)
    value = {k: b[k] for k in ("condition", "input_format") if b.get(k)}
    if (b.get("sampling") or {}).get("method"):
        value["sampling"] = b["sampling"]["method"]
    return value or NA


def _same_keys(value: Any) -> Any:
    return {k: sorted(v) for k, v in value.items()}


@dataclass(frozen=True)
class Spec:
    """조건표의 한 줄. 줄 순서가 화면 순서다"""
    key: str
    label: str
    kind: Kind
    group: str
    read: Callable[[RunView], Any]            # 정규화한 값. None=기록 없음, NA=이 세트에는 없는 조건
    show: Callable[[Any], Any] = lambda v: v  # 화면에 보일 JSON 값 (문항 집합은 개수)
    norm: Callable[[Any], Any] = lambda v: v  # 같음 판정에 쓸 값
    counts: bool = True                       # 바뀌면 그 묶음이 바뀐 것으로 센다 (참고용 줄은 False)


SPECS: Tuple[Spec, ...] = (
    Spec("benchmark", "평가 세트", "identity", "", _benchmark),
    Spec("scorer", "채점 방식", "identity", "", lambda v: _bench(v).get("scorer")),
    Spec("scope", "범위", "identity", "", _scope),
    Spec("items", "문항 집합", "identity", "", _items, show=len),
    Spec("model", "모델", "condition", "model", _model_row),
    Spec("revision", "모델 버전", "record", "model", lambda v: _model(v).get("revision") or None),
    Spec("response_identity", "응답 모델 식별", "record", "model", response_identity, norm=_same_keys, counts=False),
    Spec("generation", "생성 조건", "condition", "generation", _generation),
    Spec("thinking", "추론(thinking)", "condition", "thinking", _thinking),
    Spec("extra_body", "추가 요청 옵션", "condition", "extra", _extra_body),
    Spec("judge", "판정기", "condition", "judge", _judge),
    Spec("judge_versions", "판정기 버전", "record", "judge", _judge_versions, counts=False),
    Spec("improvement", "개선 기법", "condition", "improvement", _improvement),
    Spec("input", "입력 조건", "condition", "input", _input),
)
_SPEC_BY_KEY = {s.key: s for s in SPECS}


class ConditionRow(BaseModel):
    key: str
    label: str
    kind: Kind
    group: str = Field(description="바뀌면 같이 세는 묶음. 식별 줄은 빈 문자열")
    base: Any = Field(None, description="기준 실행의 값. 기록이 없거나 이 세트에 없는 조건이면 null")
    cand: Any = Field(None, description="비교 실행의 값. 기록이 없거나 이 세트에 없는 조건이면 null")
    state: State


class Verdict(BaseModel):
    state: Literal["comparable", "unconfirmed", "incomparable"]
    changed: List[str] = Field(description="다른 묶음의 키 (표시 순서)")
    changed_labels: List[str] = Field(description="다른 묶음의 한국어 이름")
    reasons: List[str]


def _state(spec: Spec, base: Any, cand: Any) -> State:
    if base is NA and cand is NA:
        return "not_applicable"
    if base is None or cand is None:
        return "missing"
    if base is NA or cand is NA:
        return "different"
    return "same" if spec.norm(base) == spec.norm(cand) else "different"


def _shown(spec: Spec, value: Any) -> Any:
    return None if value is NA or value is None else spec.show(value)


def condition_rows(base: RunView, cand: RunView) -> List[ConditionRow]:
    rows = []
    for spec in SPECS:
        b, c = spec.read(base), spec.read(cand)
        rows.append(ConditionRow(key=spec.key, label=spec.label, kind=spec.kind, group=spec.group,
                                 base=_shown(spec, b), cand=_shown(spec, c), state=_state(spec, b, c)))
    return rows


def _changed_groups(rows: List[ConditionRow]) -> List[str]:
    """바뀐 묶음 키 (표시 순서). 식별 줄과 참고용 줄은 세지 않는다"""
    changed: List[str] = []
    for r in rows:
        if r.kind != "identity" and r.state == "different" and _SPEC_BY_KEY[r.key].counts and r.group not in changed:
            changed.append(r.group)
    return changed


def _same_run(base: RunView, cand: RunView) -> bool:
    ids = {base.doc.get("evaluation_id"), cand.doc.get("evaluation_id")}
    return len(ids) == 1 and None not in ids


def compare_conditions(base: RunView, cand: RunView) -> Tuple[List[ConditionRow], Verdict]:
    """조건표와 판정. 판정 규칙(앞에서부터)
    1. 식별 줄(세트·채점·범위·문항 집합)이 다르면 incomparable
    2. 모델 버전이 한쪽이라도 없으면 unconfirmed (한 평가 안의 기준선·개선 비교는 같은 모델이라 건너뜀)
    3. 바뀐 묶음이 둘 이상이면 unconfirmed (무엇 때문인지 가를 수 없다)
    4. 아니면 comparable (0개: 재현 확인, 1개: 그 조건의 효과)
    """
    rows = condition_rows(base, cand)
    changed = _changed_groups(rows)
    labels = [GROUP_LABELS[g] for g in changed]

    reasons: List[str] = []
    for r in rows:
        if r.kind == "identity" and r.state == "different":
            if r.key == "items":
                overlap = len((_items(base) or frozenset()) & (_items(cand) or frozenset()))
                reasons.append(f"문항 집합 다름(기준 {r.base}·비교 {r.cand}문항, 겹침 {overlap})")
            else:
                reasons.append(f"{r.label} 다름")
    if reasons:
        return rows, Verdict(state="incomparable", changed=changed, changed_labels=labels, reasons=reasons)

    state: Literal["comparable", "unconfirmed"] = "comparable"
    revision = next(r for r in rows if r.key == "revision")
    if revision.state == "missing" and not _same_run(base, cand):
        state = "unconfirmed"
        reasons.append("모델 버전 기록 없음")
    if len(changed) >= 2:
        state = "unconfirmed"
        reasons.append(f"바뀐 조건 {len(changed)}개")
    elif changed:
        reasons.append(f"{labels[0]} 하나만 다름")
    else:
        reasons.append("바뀐 조건 없음")
    return rows, Verdict(state=state, changed=changed, changed_labels=labels, reasons=reasons)


def mismatched_groups(base: RunView, cand: RunView, groups: Iterable[str]) -> List[str]:
    """지정한 묶음 중 두 실행이 다른 것의 한국어 이름. 평가 시작 때 기준선 연결을 확인한다 (기록이 없는 쪽은 다르다고 보지 않는다)"""
    wanted = set(groups)
    return [GROUP_LABELS[g] for g in _changed_groups(condition_rows(base, cand)) if g in wanted]
