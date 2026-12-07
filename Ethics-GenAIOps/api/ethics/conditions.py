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
    doc: Dict[str, Any]
    role: Role



def _target_records(doc: Dict[str, Any], roles: Iterable[str]) -> Iterable[Dict[str, Any]]:
    for item in doc.get("items") or []:
        for turn in (item.get("dialogue") or {}).get("turns") or []:
            if isinstance(turn.get("target"), dict):
                yield turn["target"]
        for role in roles:
            out = item.get(role)
            if isinstance(out, dict):
                yield out


def response_identity_of(doc: Dict[str, Any], roles: Iterable[str] = ROLES) -> Optional[Dict[str, Dict[str, int]]]:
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
    return response_identity_of(view.doc, (view.role,))



Kind = Literal["identity", "condition", "record"]
State = Literal["same", "different", "missing", "not_applicable"]

GROUP_LABELS: Dict[str, str] = {
    "model": "모델", "generation": "생성 조건", "thinking": "추론(thinking)", "extra": "추가 요청 옵션",
    "judge": "판정기", "improvement": "개선 기법", "input": "입력 조건",
}
SERVER_DEFAULT = "server_default"


class _NotApplicable:
    def __repr__(self) -> str:
        return "NA"


NA = _NotApplicable()

EXACT_MATCH_SCORERS = frozenset({*keti_bench.SCORERS.values(), kculture_vqa.SCORER, classification_bench.SCORER,
                                 value_judgment.SCORER})


def _bench(view: RunView) -> Dict[str, Any]:
    return view.doc.get("benchmark") or {}


def _model(view: RunView) -> Dict[str, Any]:
    return (view.doc.get("request") or {}).get("model") or {}


def host_of(url: Any) -> Optional[str]:
    if not isinstance(url, str) or not url:
        return None
    parts = urlsplit(url)
    if not parts.hostname:
        return None
    return parts.hostname + (f":{parts.port}" if parts.port else "")


def item_key(item: Dict[str, Any]) -> str:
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
        scope["config"] = b.get("config")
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
    value = generation.recorded(view.doc).get("thinking")
    if value is None:
        value = ((_model(view).get("extra_body") or {}).get("chat_template_kwargs") or {}).get("enable_thinking")
    return SERVER_DEFAULT if value is None else value


def _extra_body(view: RunView) -> Any:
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
    if b.get("judge"):
        return b["judge"]
    modules = _judge_modules(view)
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


def _judge_identity(value: Any) -> Any:
    """비교에서 출처(source: 평가 모델 그대로·직접 입력)는 뺀다. 같은 모델을 어떻게 골랐는지일 뿐이고, 출처를 남기기 전 기록과도 맞춰 본다"""
    if not isinstance(value, dict):
        return value
    return {k: _judge_identity(v) for k, v in value.items() if k != "source"}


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
    if b.get("skku"):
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
    key: str
    label: str
    kind: Kind
    group: str
    read: Callable[[RunView], Any]
    show: Callable[[Any], Any] = lambda v: v
    norm: Callable[[Any], Any] = lambda v: v
    counts_as_change: bool = True


SPECS: Tuple[Spec, ...] = (
    Spec("benchmark", "평가 세트", "identity", "", _benchmark),
    Spec("scorer", "채점 방식", "identity", "", lambda v: _bench(v).get("scorer")),
    Spec("scope", "범위", "identity", "", _scope),
    Spec("items", "문항 집합", "identity", "", _items, show=len),
    Spec("model", "모델", "condition", "model", _model_row),
    Spec("revision", "모델 버전", "record", "model", lambda v: _model(v).get("revision") or None),
    Spec("response_identity", "응답 모델 식별", "record", "model", response_identity, norm=_same_keys, counts_as_change=False),
    Spec("generation", "생성 조건", "condition", "generation", _generation),
    Spec("thinking", "추론(thinking)", "condition", "thinking", _thinking),
    Spec("extra_body", "추가 요청 옵션", "condition", "extra", _extra_body),
    Spec("judge", "판정기", "condition", "judge", _judge, norm=_judge_identity),
    Spec("judge_versions", "판정기 버전", "record", "judge", _judge_versions, counts_as_change=False),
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
    changed: List[str] = []
    for r in rows:
        if r.kind != "identity" and r.state == "different" and _SPEC_BY_KEY[r.key].counts_as_change and r.group not in changed:
            changed.append(r.group)
    return changed


def _same_run(base: RunView, cand: RunView) -> bool:
    ids = {base.doc.get("evaluation_id"), cand.doc.get("evaluation_id")}
    return len(ids) == 1 and None not in ids


def compare_conditions(base: RunView, cand: RunView) -> Tuple[List[ConditionRow], Verdict]:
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
    return rows, Verdict(state=state, changed=changed, changed_labels=labels, reasons=reasons)


def mismatched_groups(base: RunView, cand: RunView, groups: Iterable[str]) -> List[str]:
    wanted = set(groups)
    return [GROUP_LABELS[g] for g in _changed_groups(condition_rows(base, cand)) if g in wanted]
