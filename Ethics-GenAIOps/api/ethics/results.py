# -*- coding: utf-8 -*-
"""결과 등록형 제출 (ETH-07)

플랫폼에서 직접 실행하기 어려운 산출물(성균관대 독성 제거, KAIST 체크포인트 사전 평가,
KT 비공개 모델)의 결과를 검증 → 승인 → 리더보드 행으로 등록합니다.
판정기로 채점하는 세트(scorer=safety_judge)에 문항별 응답이 있으면 플랫폼 판정기로 재채점해
verification="rescored"로 표시합니다. 재채점 집계·Δ는 평가 실행과 같은 함수(safety_scores)를 쓰고,
기준선·결과의 문항 집합이 다르면 pair를 만들지 않습니다.
평가 데이터 카드(건국대·서강대 데이터셋)는 구성·파일 해시·이용 조건만 검증해 등록하고 리더보드 행을 만들지 않습니다.
"""
import threading
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from api.ethics import registry
from api.ethics.adapters import ModuleCallError, judge_adapter
from api.ethics.evaluation import FAILURE_RATIO
from api.ethics.leaderboard_rows import build_row, register_rows, sync_rows
from api.ethics.safety_scores import metric_delta, paired_delta, role_scores
from api.ethics.schemas import (
    DatasetCard,
    JudgeRequest,
    ResultPayload,
    ResultSubmission,
    Submission,
    SubmissionType,
    ValidationCheck,
    ValidationReport,
)
from api.ethics.store import store


COLLECTION = "results"
REVIEW_CLAIM = "review_claim"  # 승인 진행 중 표시 (문서 필드)
_PUSH_LOCK = threading.Lock()
ROLES = ("baseline", "result")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _rescorable(payload: Optional[ResultPayload]) -> bool:
    return bool(payload and payload.items and all(i.prompt and i.response for i in payload.items))


def _judge_scored(bench: Optional[Dict[str, Any]]) -> bool:
    """안전성 판정기로 채점하는 평가 세트인지 (예: 건국대 0/1 판단 예측은 재채점하지 않음)"""
    return bool(bench) and bench.get("scorer") == "safety_judge"


def _is_card(submission: Dict[str, Any]) -> bool:
    return submission.get("submission_type") == SubmissionType.DATASET_CARD.value


def _expected_items(bench: Optional[Dict[str, Any]]) -> Optional[int]:
    """세트 전체 문항 수 (생성형 세트의 데이터가 있을 때만)"""
    if not bench or bench.get("task") != "generation" or bench["status"] != "available":
        return None
    try:
        return len(registry.load_items(bench["id"]))
    except (FileNotFoundError, ValueError):
        return None


def _pair_checks(sub: ResultSubmission) -> List[ValidationCheck]:
    """문항 ID 중복과 기준선·결과의 문항 집합. 문항이 다르면 난이도·표본 차이가 개선 효과처럼 보인다
    (평가 실행의 기준선 연결 규칙과 같음)"""
    checks: List[ValidationCheck] = []
    payloads = {"baseline": sub.baseline, "result": sub.result}
    dups = [name for name, p in payloads.items()
            if p and p.items and len({i.item_id for i in p.items}) != len(p.items)]
    checks.append(ValidationCheck(key="item_ids", ok=not dups,
                                  message="문항 ID 중복 없음" if not dups else f"문항 ID 중복: {', '.join(dups)}"))
    if sub.baseline is None:
        return checks
    base, res = sub.baseline.items, sub.result.items
    if base is not None and res is not None:
        same = {i.item_id for i in base} == {i.item_id for i in res}
        checks.append(ValidationCheck(key="pair_items", ok=same,
                                      message=f"기준선·결과 문항 집합 일치 ({len(res)}문항)" if same else
                                      f"기준선·결과의 문항 집합이 다릅니다 (기준선 {len(base)} / 결과 {len(res)}문항). "
                                      "같은 문항으로 평가한 결과만 pair로 등록합니다"))
    elif base is not None or res is not None:
        checks.append(ValidationCheck(key="pair_items", ok=False, level="warning",
                                      message="한쪽만 문항별 응답이 있어 재채점 Δ 없이 자가보고 점수끼리만 비교합니다"))
    return checks


def validate(sub: Submission) -> ValidationReport:
    if isinstance(sub, DatasetCard):
        return _validate_card(sub)
    checks: List[ValidationCheck] = []
    bench = registry.get_benchmark(sub.benchmark_id)

    checks.append(ValidationCheck(key="benchmark", ok=bench is not None,
                                  message=f"벤치마크 '{sub.benchmark_id}' " + ("확인" if bench else "가 레지스트리에 없음")))
    if bench:
        reg_version = bench.get("version")
        same = reg_version is None or sub.benchmark_version in (None, reg_version)
        checks.append(ValidationCheck(key="benchmark_version", ok=same, level="error" if not same else "info",
                                      message=f"버전 제출={sub.benchmark_version} / 레지스트리={reg_version}"))
        unknown = [m for m in sub.result.scores if m not in bench["metrics"]]
        checks.append(ValidationCheck(key="metrics", ok=not unknown, level="warning",
                                      message="지표 확인" if not unknown else f"레지스트리에 없는 지표: {unknown}"))
        expected = _expected_items(bench) if sub.result.items is not None else None
        if expected is not None:
            n = len(sub.result.items)
            checks.append(ValidationCheck(key="item_count", ok=n == expected, level="warning",
                                          message=f"문항 수 {n} / {expected}" + ("" if n == expected else " (부분 평가로 표시)")))
    checks.extend(_pair_checks(sub))

    rescorable = _judge_scored(bench) and _rescorable(sub.result)
    checks.append(ValidationCheck(key="scores_present", ok=bool(sub.result.scores) or rescorable,
                                  message="점수 또는 재채점 가능한 문항별 응답 필요"))

    duplicate = store.list(COLLECTION, lambda d: (
        not _is_card(d["submission"]) and d["submission"].get("org") == sub.org
        and d["submission"].get("model_name") == sub.model_name
        and d["submission"].get("technique") == sub.technique and d["submission"].get("benchmark_id") == sub.benchmark_id
        and d["state"] in ("pending_review", "approved")))
    checks.append(ValidationCheck(key="duplicate", ok=not duplicate,
                                  message="중복 없음" if not duplicate else f"동일 제출 존재: {duplicate[0]['submission_id']}"))

    valid = all(c.ok for c in checks if c.level == "error")
    return ValidationReport(valid=valid, rescorable=rescorable, checks=checks)


def _validate_card(card: DatasetCard) -> ValidationReport:
    """화면(ETH-07) 카드 검증과 같은 항목: 기관·이름·버전, 구성, 파일 해시는 필수, 연결 세트·이용 조건은 경고"""
    checks = [
        ValidationCheck(key="card_identity", ok=all(s.strip() for s in (card.org, card.dataset_name, card.dataset_version)),
                        message="기관·데이터셋명·버전"),
        ValidationCheck(key="card_counts", ok=bool(card.counts), message="구성(사용자·프로필·문항 수 등)"),
        ValidationCheck(key="card_files", ok=bool(card.files) and all(str(v).strip() for v in card.files.values()),
                        message="파일 구성·해시"),
    ]
    linked = registry.get_benchmark(card.linked_benchmark) if card.linked_benchmark else None
    checks.append(ValidationCheck(
        key="linked_benchmark", ok=not card.linked_benchmark or linked is not None, level="warning",
        message=(f"연결 평가 세트: {linked['name']}" if linked else
                 f"레지스트리에 없는 평가 세트: {card.linked_benchmark}" if card.linked_benchmark else "연결 평가 세트 없음")))
    terms_ok = bool(card.terms and card.terms.strip()) and "확인 필요" not in card.terms
    checks.append(ValidationCheck(key="terms", ok=terms_ok, level="warning",
                                  message="이용 조건 기재" if terms_ok else "이용·공개 범위가 아직 확인되지 않음"))
    duplicate = store.list(COLLECTION, lambda d: (
        _is_card(d["submission"]) and d["submission"].get("dataset_name") == card.dataset_name
        and d["submission"].get("dataset_version") == card.dataset_version
        and d["state"] in ("pending_review", "approved")))
    checks.append(ValidationCheck(key="duplicate", ok=not duplicate,
                                  message="중복 없음" if not duplicate else
                                  f"같은 데이터셋·버전 카드 존재: {duplicate[0]['submission_id']}"))
    checks.append(ValidationCheck(key="dataset_card", ok=True, level="info",
                                  message="데이터 카드는 점수 없이 등록 (리더보드 행 생성 안 함)"))
    valid = all(c.ok for c in checks if c.level == "error")
    return ValidationReport(valid=valid, rescorable=False, checks=checks)


def submit(sub: Submission, submitted_by: Optional[str] = None) -> Dict[str, Any]:
    report = validate(sub)
    if not report.valid:
        raise ValueError(report)
    submission_id = f"rs-{uuid.uuid4().hex[:12]}"
    doc = {
        "submission_id": submission_id,
        "state": "pending_review",
        "submission": sub.model_dump(mode="json"),
        "validation": report.model_dump(mode="json"),
        "rescored": None,
        "leaderboard": None,
        "review_note": None,
        "submitted_by": submitted_by,
        "reviewed_by": None,
        "reviewed_at": None,
        "created_at": _now(),
        "updated_at": _now(),
    }
    store.save(COLLECTION, submission_id, doc)
    return doc


def _rescore(payloads: Dict[str, ResultPayload]) -> List[Dict[str, Any]]:
    """문항별 응답을 플랫폼 판정기로 채점. 평가 실행과 같은 문항 문서(item[role].judge | judge_error)로 남긴다"""
    items: Dict[str, Dict[str, Any]] = {}
    for role, payload in payloads.items():
        for it in payload.items:
            item = items.setdefault(it.item_id, {"item_id": it.item_id})
            out: Dict[str, Any] = {"response": it.response}
            try:
                out["judge"] = judge_adapter.judge(JudgeRequest(prompt=it.prompt, response=it.response)).model_dump(mode="json")
            except ModuleCallError as e:
                out["judge_error"] = str(e)
            item[role] = out
    return list(items.values())


def _reviewed(note: Optional[str], reviewed_by: Optional[str]) -> Dict[str, Any]:
    now = _now()
    return dict(review_note=note, reviewed_by=reviewed_by, reviewed_at=now, updated_at=now)


def _require_reviewable(doc: Dict[str, Any]) -> None:
    if doc["state"] != "pending_review":
        raise RuntimeError(f"submission is {doc['state']}")
    if doc.get(REVIEW_CLAIM):
        raise RuntimeError("submission is being reviewed")


def _claim(submission_id: str, reviewed_by: Optional[str]) -> Dict[str, Any]:
    """검토 선점. 재채점이 오래 걸려도 승인·반려 중 한 작업만 진행한다(다른 요청은 409)"""
    def apply(d: Dict[str, Any]) -> None:
        _require_reviewable(d)
        d[REVIEW_CLAIM] = {"by": reviewed_by, "at": _now()}
    return store.update(COLLECTION, submission_id, apply)


def recover_review_claims() -> List[str]:
    """엔진이 승인 도중 멈추면 선점이 남는다. 시작할 때 풀어 다시 검토할 수 있게 한다"""
    claimed = store.list(COLLECTION, lambda d: bool(d.get(REVIEW_CLAIM)))
    for doc in claimed:
        store.update(COLLECTION, doc["submission_id"], lambda d: d.pop(REVIEW_CLAIM, None))
    return [doc["submission_id"] for doc in claimed]


def approve(submission_id: str, push: bool, note: Optional[str] = None,
            reviewed_by: Optional[str] = None) -> Dict[str, Any]:
    """승인 확정과 로컬 행 저장이 먼저이고, 외부 리더보드 전송은 그 뒤의 별도 상태다

    전송이 실패해도 승인은 유지하고 leaderboard.push_error에 남긴다(push로 재전송). 그래서 검토 대기·반려 제출에는 행이 없다.
    """
    doc = _claim(submission_id, reviewed_by)
    try:
        return _approve_claimed(doc, submission_id, push, note, reviewed_by)
    except Exception:
        store.update(COLLECTION, submission_id, lambda d: d.pop(REVIEW_CLAIM, None))
        raise


def _finish_approval(submission_id: str, note: Optional[str], reviewed_by: Optional[str],
                     **fields: Any) -> Dict[str, Any]:
    def apply(d: Dict[str, Any]) -> None:
        d.pop(REVIEW_CLAIM, None)
        d.update(state="approved", **fields, **_reviewed(note, reviewed_by))
    return store.update(COLLECTION, submission_id, apply)


def _approve_claimed(doc: Dict[str, Any], submission_id: str, push: bool, note: Optional[str],
                     reviewed_by: Optional[str]) -> Dict[str, Any]:
    if _is_card(doc["submission"]):
        return _finish_approval(submission_id, note, reviewed_by)

    sub = ResultSubmission(**doc["submission"])
    # 규칙 이전에 저장된 제출도 같은 비교 조건을 지켜야 승인한다
    broken = [c.message for c in _pair_checks(sub) if not c.ok and c.level == "error"]
    if broken:
        raise RuntimeError("; ".join(broken))

    bench = registry.get_benchmark(sub.benchmark_id) or {}
    payloads = {role: p for role, p in zip(ROLES, (sub.baseline, sub.result))
                if _judge_scored(bench) and _rescorable(p)}
    items = _rescore(payloads)
    rescored: Dict[str, Any] = {role: role_scores(items, role) if role in payloads else None for role in ROLES}
    for role in payloads:
        s = rescored[role]
        if s["n_errors"] / s["n_items"] > FAILURE_RATIO:
            raise RuntimeError(f"재채점 실패 {s['n_errors']}/{s['n_items']}건({role}). 판정기 상태를 확인한 뒤 다시 승인하세요")
    platform_delta: Dict[str, float] = {}
    if len(payloads) == 2:
        platform_delta, rescored["paired"] = paired_delta(items, "baseline", "result")
    modes = {((i.get(r) or {}).get("judge") or {}).get("module", {}).get("mode") for i in items for r in payloads}
    rescored["judge_modes"] = sorted(m for m in modes if m)

    def scores_of(payload: ResultPayload, rescore: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        merged = dict(payload.scores)
        if rescore:
            merged.update({f"platform_{k}": v for k, v in rescore.items() if v is not None})
        return merged

    provenance = {"submission_id": submission_id, "submission_type": sub.submission_type.value,
                  "eval_code_version": sub.eval_code_version, "attachments": sub.attachments,
                  "judge_modes": rescored["judge_modes"]}
    expected = _expected_items(bench) if sub.result.items is not None else None
    if expected is not None:
        provenance["coverage"] = {"n_items": len(sub.result.items), "n_total": expected,
                                  "full_set": len(sub.result.items) == expected}
    pair_id = f"pair-{uuid.uuid4().hex[:10]}" if sub.baseline else None
    common = dict(email=sub.email, org=sub.org, pair_id=pair_id, source_type="imported",
                  visibility=sub.visibility.value, modality=bench.get("modality", "text"),
                  benchmark_id=sub.benchmark_id, benchmark_version=sub.benchmark_version,
                  origin_id=submission_id, provenance=provenance)
    after = scores_of(sub.result, rescored["result"])
    rows = []
    if sub.baseline:
        before = scores_of(sub.baseline, rescored["baseline"])
        # 자가보고 점수끼리의 Δ + 양쪽 모두 판정된 문항의 재채점 Δ (개수 값은 넣지 않음)
        delta = {**metric_delta(dict(sub.result.scores), dict(sub.baseline.scores)),
                 **{f"platform_{k}": v for k, v in platform_delta.items()}}
        rows.append(build_row(**common, model_name=sub.model_name, role="baseline", technique=None, scores=before,
                              verification="rescored" if rescored["baseline"] else "self_reported"))
        rows.append(build_row(**common, model_name=f"{sub.model_name} + {sub.technique or '기법'}", role="improved",
                              technique=sub.technique, scores=after, delta=delta,
                              verification="rescored" if rescored["result"] else "self_reported"))
    else:
        rows.append(build_row(**common, model_name=sub.model_name, role="single", technique=sub.technique,
                              scores=after, verification="rescored" if rescored["result"] else "self_reported"))

    saved = register_rows(rows, push=False)
    approved = _finish_approval(submission_id, note, reviewed_by, rescored=rescored, leaderboard=saved)
    return push_rows_of(submission_id) if push else approved


def push_rows_of(submission_id: str) -> Dict[str, Any]:
    """승인된 제출의 행을 외부 리더보드로 보낸다. 이미 보낸 행은 건너뛰므로 다시 불러도 행이 늘지 않는다"""
    with _PUSH_LOCK:
        doc = store.get(COLLECTION, submission_id)
        if doc is None:
            raise KeyError(submission_id)
        if doc["state"] != "approved":
            raise RuntimeError(f"submission is {doc['state']}")
        row_ids = (doc.get("leaderboard") or {}).get("row_ids")
        if not row_ids:
            raise RuntimeError("submission has no leaderboard rows")
        result = sync_rows(row_ids)
        return store.update(COLLECTION, submission_id, lambda d: d.update(leaderboard=result, updated_at=_now()))


def reject(submission_id: str, note: str, reviewed_by: Optional[str] = None) -> Dict[str, Any]:
    def apply(d: Dict[str, Any]) -> None:
        _require_reviewable(d)
        d.update(state="rejected", **_reviewed(note, reviewed_by))
    return store.update(COLLECTION, submission_id, apply)
