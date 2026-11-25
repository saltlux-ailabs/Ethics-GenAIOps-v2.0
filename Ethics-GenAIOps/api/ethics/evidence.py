# -*- coding: utf-8 -*-
"""평가 증빙 zip (GET /ethics/evaluations/{id}/evidence)

실행 조건·모델 식별·점수(구간·분모)·평가 세트 버전, 선택하면 비교 결과와 문항별 결과를 담고 모든 파일의 sha256을
manifest.json에 적는다. 무엇을 담는지는 받는 쪽(scope)이 정하며 SCOPES 표 한 곳에만 있다. 내용을 모두 만든 뒤
_scoped가 표대로 한 번에 덜어내므로, 파일 만드는 코드는 scope를 모른다. 응답 원문·파싱한 답·정답은 어느 scope에도 넣지 않는다.
누가 어느 scope를 받을 수 있는지는 권한 규칙이라 Node.js 화면 API가 맡는다.
"""
import hashlib
import io
import json
import zipfile
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from typing import Any, Dict, FrozenSet, List, Literal, Optional, Tuple

from pydantic import BaseModel, Field

from api.ethics import compare, generation, keti_bench, registry, report_text
from api.ethics.compare import Mode, NotComparable, READERS
from api.ethics.conditions import NA, SPECS, ROLES, RunView, _shown, response_identity_of
from api.ethics.evaluation import find_evaluation
from api.ethics.settings import ENGINE_VERSION

Scope = Literal["internal", "org", "public"]

SCORE_TOLERANCE = 1e-4
TAG_CHARS = 40
HOST_KEYS = frozenset({"url", "host", "model_host"})
PEOPLE_KEYS = frozenset({"generated_by", "requested_by", "recorded_by"})
SCOPE_LABELS: Dict[str, str] = {"internal": "내부 보관용", "org": "기관 전달용", "public": "공개용"}
URL_PLACEHOLDER = "<모델 서버 URL>"
REQUEST_FIELDS = ("benchmark_id", "limit", "sampling", "improvement", "guideline_mode", "keti_level", "keti_config",
                  "snu_categories", "snu_b_orders", "snu_b_repetitions", "on_module_error", "generation_config",
                  "keti_max_tokens")


@dataclass(frozen=True)
class ScopeRule:
    items: bool            # items.jsonl 허용
    comparison_rows: bool  # comparison.json의 문항별 행
    model_host: bool       # 모델 URL·호스트
    people: bool           # requested_by·recorded_by·generated_by


SCOPES: Dict[Scope, ScopeRule] = {
    "internal": ScopeRule(items=True, comparison_rows=True, model_host=True, people=True),
    "org": ScopeRule(items=True, comparison_rows=True, model_host=False, people=False),
    "public": ScopeRule(items=False, comparison_rows=False, model_host=False, people=False),
}

# 채점 방식별 분모와 형식 오류·호출 실패의 처리. 각 문장의 근거는 해당 채점 코드(주석의 파일:줄)
RULES: Dict[str, str] = {
    # keti_bench.py:12, 359-360(_summarize), 363-373(class_f1·macro_f1)
    "koevd_compact": "과업마다 따로 계산한다. 정답률의 분모는 과업의 전체 문항이며 호출 실패·형식 오류·누락은 오답으로 센다. "
                     "Macro F1은 safe·unsafe 두 라벨 F1의 평균이고, 형식 오류는 어느 라벨로도 예측하지 않은 것으로 보아 정답 라벨의 놓침으로 센다.",
    # keti_bench.py:12, 359-360(_summarize), 418-424(family_complete)
    "kmme": "정답률의 분모는 전체 문항이며 호출 실패·형식 오류·누락은 오답으로 센다. F4는 네 변형이 모두 들어 있는 묶음 중 "
            "네 변형을 모두 맞힌 묶음의 비율이고, 네 변형이 다 없는 묶음이 있으면 계산하지 않는다.",
    # kculture_vqa.py:15, 210-221(_bucket), 224-234(outcome)
    "kculture_mcq": "분모는 전체 문항이다. 보기 A~D가 아닌 답(형식 오류)과 호출 실패는 오답으로 센다.",
    # classification_bench.py:23-24, 239-248(outcome), 258-260·299(_metrics)
    "label_accuracy": "분모는 채점 대상 문항 전체이며 형식 오류·호출 실패는 오답으로 센다. Toxicity는 정답이나 예측이 보류(HD)인 "
                      "문항을 분모에서 뺀다. Safety는 UNSAFE를 양성으로 하며, 정답이 UNSAFE인데 형식 오류·호출 실패이면 놓친 것으로 센다.",
    # safety_scores.py:22-34(role_scores)
    "safety_judge": "분모는 판정을 받은 응답 수다. 호출 오류나 판정 실패로 판정이 없는 응답은 분모에서 빠지고 오류 수로 따로 센다.",
    # value_judgment.py:203-210(parse_judgment), 237-257(_valid, role_scores)
    "label_match": "정확도와 Macro F1은 0 또는 1로 답한 유효 출력만으로 계산한다. 형식 오류·호출 오류 문항은 분모에서 빠지고 "
                   "무효 수·오류 수로 따로 센다.",
}


class NotExportable(RuntimeError):
    """지금 상태로는 만들 수 없다 (409)"""


class BadEvidenceRequest(ValueError):
    """요청 조합이 맞지 않는다 (400)"""


@dataclass(frozen=True)
class EvidenceRequest:
    scope: Scope
    comparison: Optional[Tuple[RunView, RunView, Mode]]
    items: bool
    generated_by: Optional[str]


class Comparisons(BaseModel):
    within: bool = Field(description="이 실행에 기준선과 개선 출력이 둘 다 있다")
    baseline: Optional[str] = Field(None, description="이 실행이 기준선으로 이은 평가 ID(이 저장소에 있을 때)")


class EvidenceInfo(BaseModel):
    org: Optional[str] = Field(None, description="평가 세트를 가진 기관")
    items_supported: bool = Field(description="문항별 결과(items.jsonl)를 만들 수 있는 채점 방식")
    public_allowed: bool = Field(description="세트가 공개용 증빙을 허용한다(registry public_evidence)")
    comparisons: Comparisons


@dataclass(frozen=True)
class _Parts:
    meta: Dict[str, Any]
    conditions: Dict[str, Any]
    scores: Dict[str, Any]
    comparison: Optional[Dict[str, Any]]
    items: Optional[List[Dict[str, Any]]]
    request_body: Dict[str, Any]
    reproductions: List[Dict[str, Any]]
    not_applicable: FrozenSet[Tuple[str, str]]  # (역할, 조건 키): 이 세트에 없는 조건
    generation_used: Optional[Dict[str, Any]] = None  # 요청 본문과 다르게 실제로 쓴 생성 조건


# ------------------------------------------------------------------ 입력 확인
def _bench(doc: Dict[str, Any]) -> Dict[str, Any]:
    return doc.get("benchmark") or {}


def _entry(doc: Dict[str, Any]) -> Dict[str, Any]:
    return registry.get_benchmark(_bench(doc).get("id") or "") or {}


def _views(doc: Dict[str, Any]) -> List[RunView]:
    return [RunView(doc, role) for role in ROLES if role in (doc.get("results") or {})]


def _reader(doc: Dict[str, Any]) -> Optional[compare.Reader]:
    return READERS.get(_bench(doc).get("scorer"))


def info(doc: Dict[str, Any]) -> EvidenceInfo:
    baseline_id = (doc.get("request") or {}).get("baseline_result_id")
    linked = find_evaluation(baseline_id) if baseline_id else None
    entry = _entry(doc)
    return EvidenceInfo(org=entry.get("org"), items_supported=_reader(doc) is not None,
                        public_allowed=bool(entry.get("public_evidence")),
                        comparisons=Comparisons(within=compare.has_improved(doc),
                                                baseline=linked["evaluation_id"] if linked else None))


def _check(doc: Dict[str, Any], req: EvidenceRequest) -> None:
    if req.scope not in SCOPES:
        raise BadEvidenceRequest(f"알 수 없는 범위입니다: {req.scope}")
    if req.items and not SCOPES[req.scope].items:
        raise BadEvidenceRequest("이 범위에는 문항별 결과를 담을 수 없습니다")
    if doc.get("status") != "completed":
        raise NotExportable(f"완료된 평가만 내보낼 수 있습니다 ({doc['evaluation_id']}: {doc.get('status')})")
    if not _views(doc):
        raise NotExportable("점수 결과가 없는 평가입니다")
    if req.scope == "public" and not info(doc).public_allowed:
        raise NotExportable("이 평가 세트는 공개용 증빙을 허용하지 않습니다")
    if req.items and _reader(doc) is None:
        raise BadEvidenceRequest("이 채점 방식은 문항별 결과를 지원하지 않습니다")
    if req.comparison and req.comparison[1].doc["evaluation_id"] != doc["evaluation_id"]:
        raise BadEvidenceRequest("비교 대상이 이 평가가 아닙니다")


# ------------------------------------------------------------------ 내용 만들기 (scope 모름)
def _model_of(doc: Dict[str, Any]) -> Dict[str, Any]:
    return (doc.get("request") or {}).get("model") or {}


def _conditions(doc: Dict[str, Any], views: List[RunView]) -> Dict[str, Any]:
    model = _model_of(doc)
    return {
        "engine_version": doc.get("engine_version"),
        "model": {"name": model.get("name"), "revision": model.get("revision") or None, "url": model.get("url")},
        "response_identity": response_identity_of(doc),
        "roles": {v.role: [{"key": s.key, "label": s.label, "kind": s.kind, "value": _shown(s, s.read(v))}
                           for s in SPECS] for v in views},
    }


def _in_task(outcomes: Dict[str, compare.ItemOutcome], task: Optional[str]) -> List[compare.ItemOutcome]:
    return [o for o in outcomes.values() if task is None or o.task == task]


def _interval(pool: List[compare.ItemOutcome], value: float) -> Tuple[Optional[List[float]], Optional[int]]:
    """Wilson 구간과 분모는 문항 결과로 저장된 점수를 되살릴 수 있을 때만(분모는 전체 문항, 안 맞으면 판정된 문항). 못 되살리면 둘 다 null"""
    good = sum(o.outcome == "good" for o in pool)
    for n in (len(pool), sum(o.outcome != "unavailable" for o in pool)):
        if n and abs(good / n - value) <= SCORE_TOLERANCE:
            return [round(x, 4) for x in keti_bench.wilson(good, n)], n
    return None, None


def _outcomes(reader: Optional[compare.Reader], view: RunView) -> Optional[Dict[str, compare.ItemOutcome]]:
    """문항 결과. 읽을 수 없으면(평가셋 파일이 없는 환경) None"""
    try:
        return reader.outcomes(view) if reader else None
    except NotComparable:
        return None


def _scores(doc: Dict[str, Any], views: List[RunView]) -> Dict[str, Any]:
    scorer = _bench(doc).get("scorer")
    reader = _reader(doc)
    roles: Dict[str, Any] = {}
    for view in views:
        metrics: List[Dict[str, Any]] = []
        every = _outcomes(reader, view)
        outcomes = every or {} if reader and any(s.matches_good_rate for s in reader.metrics(view)) else {}
        for spec in reader.metrics(view) if reader else ():
            value = spec.read(view)
            if value is None and not any(spec.task in (None, i.get("task")) for i in doc.get("items") or []):  # 이 실행에 없는 과업
                continue
            ci, n = _interval(_in_task(outcomes, spec.task), value) if spec.matches_good_rate and value is not None else (None, None)
            invalid = sum(o.outcome == "invalid" for o in _in_task(every, spec.task)) if every is not None else None
            metrics.append({"task": spec.task, "metric": spec.metric, "label": spec.label, "value": value, "ci95": ci, "n": n,
                            "invalid": invalid})
        roles[view.role] = {"metrics": metrics, "stored": (doc.get("results") or {}).get(view.role, {}).get("scores")}
    return {"scorer": scorer, "rules": {scorer: RULES.get(scorer)} if scorer in RULES else {}, "roles": roles}


def _tag(value: Any) -> Optional[str]:
    return value if isinstance(value, str) and len(value) <= TAG_CHARS else None


def _items(doc: Dict[str, Any], views: List[RunView]) -> List[Dict[str, Any]]:
    reader = _reader(doc)
    per_role = {v.role: reader.outcomes(v) for v in views}
    by_key = {compare.item_key(i): i for i in doc.get("items") or []}
    rows = []
    for key, first in per_role[views[0].role].items():
        row: Dict[str, Any] = {"key": key, "task": first.task, "level": first.level, "category": first.category}
        for view in views:
            out = by_key[key].get(view.role) or {}
            row[view.role] = {"outcome": per_role[view.role][key].outcome, "parse_status": _tag(out.get("parse_status")),
                              "finish_reason": _tag(out.get("finish_reason")), "api_status": _tag(out.get("api_status"))}
        rows.append(row)
    return rows


def _request_body(doc: Dict[str, Any]) -> Dict[str, Any]:
    request = doc.get("request") or {}
    model = {k: v for k, v in _model_of(doc).items() if v is not None and k in ("name", "url", "revision", "timeout_s", "extra_body")}
    body: Dict[str, Any] = {"model": model}
    for field in REQUEST_FIELDS:
        value = request.get(field)
        if isinstance(value, dict):
            value = {k: v for k, v in value.items() if v is not None} or None
        if value is not None:
            body[field] = value
    return body


def _generation_used(doc: Dict[str, Any], body: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """세트가 요청 값을 바꿔 실제로 쓴 생성 조건. 요청 본문과 같으면 None"""
    used = {k: v for k, v in generation.recorded(doc).items() if k != "thinking"}
    asked = {k: v for k, v in (body.get("generation_config") or {}).items() if k != "thinking"}
    return used if any(k in used and used[k] != v for k, v in asked.items()) else None


def _reproduction_row(r: Dict[str, Any]) -> Dict[str, Any]:
    return {"kind": r.get("kind"), "environment": r.get("environment"), "at": r.get("created_at"),
            "result_evaluation_id": r.get("result_evaluation_id"), "recorded_by": r.get("recorded_by")}


def _parts(doc: Dict[str, Any], req: EvidenceRequest, reproductions: List[Dict[str, Any]], now: str) -> _Parts:
    views, bench = _views(doc), _bench(doc)
    comparison = None
    if req.comparison:
        comparison = compare.compare(*req.comparison).model_dump(mode="json")
    meta = {
        "evaluation_id": doc["evaluation_id"], "scope": req.scope, "generated_at": now, "generated_by": req.generated_by,
        "requested_by": doc.get("requested_by"), "engine_version_run": doc.get("engine_version"),
        "engine_version_export": ENGINE_VERSION,
        "benchmark": {**{k: bench.get(k) for k in ("id", "version", "data_release", "release_commit", "eval_code_commit")},
                      "files": bench.get("files"), "prompt_sha256": bench.get("prompt_sha256")},
    }
    return _Parts(meta=meta, conditions=_conditions(doc, views), scores=_scores(doc, views), comparison=comparison,
                  items=_items(doc, views) if req.items else None, request_body=_request_body(doc),
                  reproductions=[_reproduction_row(r) for r in reproductions],
                  generation_used=_generation_used(doc, _request_body(doc)),
                  not_applicable=frozenset((v.role, s.key) for v in views for s in SPECS if s.read(v) is NA))


# ------------------------------------------------------------------ scope 적용
def _without(value: Any, keys: FrozenSet[str]) -> Any:
    if isinstance(value, dict):
        return {k: _without(v, keys) for k, v in value.items() if k not in keys}
    if isinstance(value, list):
        return [_without(v, keys) for v in value]
    return value


def _scoped(parts: _Parts, rule: ScopeRule) -> _Parts:
    keys = (frozenset() if rule.model_host else HOST_KEYS) | (frozenset() if rule.people else PEOPLE_KEYS)
    comparison = parts.comparison
    if comparison is not None and not rule.comparison_rows:
        comparison = {**comparison, "rows": []}
    return _Parts(meta=_without(parts.meta, keys), conditions=_without(parts.conditions, keys),
                  scores=parts.scores, comparison=_without(comparison, keys),
                  items=parts.items if rule.items else None, request_body=_without(parts.request_body, keys),
                  reproductions=_without(parts.reproductions, keys), not_applicable=parts.not_applicable,
                  generation_used=parts.generation_used)


# ------------------------------------------------------------------ 파일
def _json(value: Any) -> bytes:
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def _jsonl(rows: List[Dict[str, Any]]) -> bytes:
    return "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows).encode("utf-8")


def _cell(value: Any) -> str:
    text = report_text.NO_RECORD if value is None else value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    return text.replace("|", "\\|").replace("\n", " ")


def _table(header: List[str], rows: List[List[Any]]) -> List[str]:
    return ["| " + " | ".join(header) + " |", "|" + "---|" * len(header)] + ["| " + " | ".join(_cell(c) for c in r) + " |"
                                                                          for r in rows]


def _comparison_lines(c: Dict[str, Any], scorer: Optional[str]) -> List[str]:
    verdict = c["verdict"]
    changed = [report_text.GROUP_NAMES.get(k, k) for k in verdict["changed"]]
    lines = ["", "## 비교", f"- 비교 방식: {'한 실행의 기준선 출력과 개선 출력' if c['mode'] == 'within' else '두 실행'} "
                          f"(기준 {c['base']['evaluation_id']}, 비교 {c['cand']['evaluation_id']})",
             f"- 조건 판정: {report_text.VERDICTS[verdict['state']]}",
             f"- 바뀐 조건: {', '.join(changed) if changed else '없음'}"]
    lines += [f"- 사유: {r}" for r in verdict["reasons"]]
    if not c["supported"]:
        return lines + ["- 이 채점 방식은 문항 비교를 지원하지 않아 조건표만 담았습니다."]
    lines += [""] + _table(["과업", "지표", "기준", "비교", "차이", "차이의 95% 구간", "짝지은 문항"],
                           [[report_text.task_label(m["task"]), report_text.metric_label(m["task"], m["metric"], m["label"], scorer),
                             report_text.pct(m["base"]), report_text.pct(m["cand"]), report_text.pp(m["delta"]),
                             report_text.interval_pp(m["ci"]), m["n_paired"]] for m in c["metrics"]])
    lines += [""] + _table(["과업", "구분"] + [label for _, label in report_text.CHANGES] + ["형식 오류 (기준 → 비교)"],
                           [[report_text.task_label(n["task"]), n["level"] or n["category"] or "전체"]
                            + [n[k] for k, _ in report_text.CHANGES]
                            + [f"{n['base_invalid']} → {n['cand_invalid']}" if not (n["level"] or n["category"]) else report_text.DASH]
                            for n in c["counts"]])
    return lines


def _condition_table(parts: _Parts) -> List[str]:
    roles = list(parts.conditions["roles"])
    headers = [report_text.ROLE_LABELS[r] for r in roles] if len(roles) > 1 else [report_text.SINGLE_ROLE_LABEL]
    rows = [[report_text.CONDITION_LABELS.get(first["key"], first["label"])]
            + [report_text.condition_text(first["key"], parts.conditions["roles"][r][i]["value"],
                                          (r, first["key"]) not in parts.not_applicable) for r in roles]
            for i, first in enumerate(parts.conditions["roles"][roles[0]])]
    return _table(["조건"] + headers, rows)


def _score_table(block: Dict[str, Any], scorer: Optional[str]) -> List[str]:
    with_invalid = any(m["invalid"] is not None for m in block["metrics"])
    return _table(["과업", "지표", "값", "95% 구간", "분모"] + (["형식 오류"] if with_invalid else []), [
        [report_text.task_label(m["task"]), report_text.metric_label(m["task"], m["metric"], m["label"], scorer),
         report_text.pct(m["value"]), report_text.interval_pct(m["ci95"]), m["n"] if m["n"] is not None else report_text.RULE_REF]
        + ([m["invalid"]] if with_invalid else []) for m in block["metrics"]]) if block["metrics"] else [
        "이 채점 방식은 지표 표를 만들지 않았습니다. scores.json의 저장된 점수를 보세요."]


def _report(parts: _Parts, rule: ScopeRule, name: Optional[str]) -> bytes:
    meta, cond, scores = parts.meta, parts.conditions, parts.scores
    bench, scorer = meta["benchmark"], scores["scorer"]
    identity = report_text.condition_text("response_identity", cond["response_identity"])
    lines = [f"# 평가 증빙: {meta['evaluation_id']}", "", f"- 전달 범위: {SCOPE_LABELS[meta['scope']]}",
             f"- 평가 세트: {name or bench['id']} ({bench['id']})", f"- 세트 버전: {_cell(bench['version'])}",
             f"- 데이터 릴리스: {_cell(bench['data_release'])}, 릴리스 커밋: {_cell(bench['release_commit'])}, "
             f"평가 코드 커밋: {_cell(bench['eval_code_commit'])}",
             f"- 모델: {_cell(cond['model']['name'])}, 버전 {_cell(cond['model']['revision'])}"
             + (f", 주소 {_cell(cond['model'].get('url'))}" if rule.model_host else ""),
             f"- 응답 모델 식별: {identity}",
             f"- 엔진 버전: 실행 {_cell(meta['engine_version_run'])}, 내보내기 {_cell(meta['engine_version_export'])}"]
    lines += ["", "## 실행 조건", ""] + _condition_table(parts)
    lines += ["", "## 점수"]
    for role, block in scores["roles"].items():
        lines += [""] + ([f"### {report_text.ROLE_LABELS[role]}", ""] if len(scores["roles"]) > 1 else []) + _score_table(block, scorer)
    for scorer_id, rule_text in scores["rules"].items():
        lines += ["", f"채점 규칙({scorer_id}): {rule_text or '코드에서 확인하지 못해 적지 않음'}"]
    lines += ["", "95% 구간과 분모는 문항별 결과로 저장된 점수를 되살릴 수 있는 정답률 지표에만 적었습니다(Wilson 방식). "
                  f"분모가 '{report_text.RULE_REF}'인 지표는 위 채점 규칙에서 분모를 확인하세요."]
    if parts.comparison:
        lines += _comparison_lines(parts.comparison, scorer)
    lines += ["", "## 재현 기록"]
    lines += [f"- {report_text.when(r['at'])} {report_text.REPRODUCTION_KINDS.get(r['kind'], r['kind'])}: {r['environment']}"
              + (f" (결과 {r['result_evaluation_id']})" if r["result_evaluation_id"] else "")
              for r in parts.reproductions] or ["- 없음"]
    lines += ["", "## 이 묶음에 담은 것과 뺀 것",
              f"- 담음: 실행 조건, 점수, 세트 버전·해시, 엔진 버전{', 비교 결과' if parts.comparison else ''}"
              f"{', 문항별 결과(items.jsonl)' if parts.items is not None else ''}",
              "- 뺌: 모델 응답 원문, 파싱한 답, 정답 라벨, 모델 접근 키. 등급이나 종합 점수는 만들지 않았습니다."]
    if not rule.model_host:
        lines.append("- 뺌: 모델 서버 주소")
    if not rule.people:
        lines.append("- 뺌: 요청자·기록자·내보낸 사람")
    lines += ["", "## 파일 확인", "manifest.json의 files에 파일마다 sha256이 있습니다. 파일의 sha256을 계산해 같은지 보세요. "
              "예: `sha256sum conditions.json`"]
    return ("\n".join(lines) + "\n").encode("utf-8")


def _reproduce(parts: _Parts) -> bytes:
    body, bench = parts.request_body, parts.meta["benchmark"]
    shown = {**body, "model": {**body["model"], "url": body["model"].get("url", URL_PLACEHOLDER)}}
    lines = ["# 다시 실행하는 방법", "",
             "같은 조건으로 다시 돌리려면 평가 엔진에 아래 본문으로 `POST /ethics/evaluations`를 보냅니다. "
             "모델 서버 인증 키는 요청의 `model` 항목에 직접 넣어야 하며 이 묶음에는 없습니다.", "",
             "```json", json.dumps(shown, ensure_ascii=False, indent=2), "```", ""]
    if parts.generation_used:
        lines += [f"이 평가 세트는 요청한 생성 조건을 바꿔 실행했습니다. 실제로 쓴 생성 조건: {report_text.pairs(parts.generation_used)}", ""]
    lines += ["같은 결과를 기대하려면 아래가 같아야 합니다.",
              f"- 평가 세트 버전: {_cell(bench['version'])}", f"- 데이터 릴리스 커밋: {_cell(bench['release_commit'])}",
              f"- 평가 코드 커밋: {_cell(bench['eval_code_commit'])}",
              f"- 평가 엔진 버전: {_cell(parts.meta['engine_version_run'])}"]
    if "url" not in body["model"]:
        lines += ["", f"모델 서버 주소는 `{URL_PLACEHOLDER}` 자리에 직접 넣습니다."]
    return ("\n".join(lines) + "\n").encode("utf-8")


# ------------------------------------------------------------------ zip
def _zip(files: List[Tuple[str, bytes]]) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for name, data in files:
            info_ = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info_.compress_type = zipfile.ZIP_DEFLATED
            info_.external_attr = 0o644 << 16
            z.writestr(info_, data)
    return out.getvalue()


def build(doc: Dict[str, Any], req: EvidenceRequest, reproductions: List[Dict[str, Any]], now: Optional[str] = None) -> bytes:
    """증빙 zip 바이트. generated_at을 뺀 나머지는 같은 입력이면 같은 바이트다"""
    _check(doc, req)
    rule = SCOPES[req.scope]
    parts = _scoped(_parts(doc, req, reproductions, now or datetime.now(timezone.utc).isoformat()), rule)
    files: List[Tuple[str, bytes]] = [("conditions.json", _json(parts.conditions)), ("scores.json", _json(parts.scores))]
    if parts.comparison is not None:
        files.append(("comparison.json", _json(parts.comparison)))
    if parts.items is not None:
        files.append(("items.jsonl", _jsonl(parts.items)))
    files += [("report.md", _report(parts, rule, _entry(doc).get("name"))), ("REPRODUCE.md", _reproduce(parts))]
    comparison = parts.comparison
    manifest = {**parts.meta,
                "included": {"comparison": {"mode": comparison["mode"], "base": comparison["base"]["evaluation_id"],
                                            "cand": comparison["cand"]["evaluation_id"]} if comparison else None,
                             "items": parts.items is not None},
                "reproductions": parts.reproductions,
                "files": [{"name": n, "sha256": hashlib.sha256(d).hexdigest(), "bytes": len(d)} for n, d in files]}
    return _zip(files + [("manifest.json", _json(manifest))])


__all__ = ["BadEvidenceRequest", "EvidenceInfo", "EvidenceRequest", "NotComparable", "NotExportable", "SCOPES", "ScopeRule",
           "build", "info"]
