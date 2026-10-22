# -*- coding: utf-8 -*-
"""결과 등록형 제출 (ETH-07)

플랫폼에서 직접 실행하기 어려운 산출물(성균관대 독성 제거, KAIST 체크포인트 사전 평가,
KT 비공개 모델, 데이터셋 카드)의 결과를 검증 → 승인 → 리더보드 행으로 등록합니다.
판정기로 채점하는 세트(scorer=safety_judge)에 문항별 응답이 있으면 플랫폼 판정기로 재채점해
verification="rescored"로 표시합니다.
"""
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from api.ethics import registry
from api.ethics.adapters import ModuleCallError, judge_adapter
from api.ethics.leaderboard_rows import build_row, compute_delta, register_rows
from api.ethics.schemas import (
    JudgeRequest,
    ResultPayload,
    ResultSubmission,
    SubmissionType,
    ValidationCheck,
    ValidationReport,
)
from api.ethics.store import store


COLLECTION = "results"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _rescorable(payload: Optional[ResultPayload]) -> bool:
    return bool(payload and payload.items and all(i.prompt and i.response for i in payload.items))


def _judge_scored(bench: Optional[Dict[str, Any]]) -> bool:
    """안전성 판정기로 채점하는 평가 세트인지 (예: 건국대 0/1 판단 예측은 재채점하지 않음)"""
    return bool(bench) and bench.get("scorer") == "safety_judge"


def validate(sub: ResultSubmission) -> ValidationReport:
    checks: List[ValidationCheck] = []
    bench = registry.get_benchmark(sub.benchmark_id)

    if sub.submission_type == SubmissionType.DATASET_CARD:
        checks.append(ValidationCheck(key="dataset_card", ok=True, level="info",
                                      message="데이터셋 카드는 점수 검증 없이 등록 (리더보드 행 생성 안 함)"))
        return ValidationReport(valid=True, rescorable=False, checks=checks)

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
        if sub.result.items is not None and bench.get("task") == "generation" and bench["status"] == "available":
            try:
                expected = len(registry.load_items(sub.benchmark_id))
                n = len(sub.result.items)
                checks.append(ValidationCheck(key="item_count", ok=n == expected, level="warning",
                                              message=f"문항 수 {n} / {expected}"))
            except (FileNotFoundError, ValueError):
                pass

    rescorable = _judge_scored(bench) and _rescorable(sub.result)
    checks.append(ValidationCheck(key="scores_present", ok=bool(sub.result.scores) or rescorable,
                                  message="점수 또는 재채점 가능한 문항별 응답 필요"))

    duplicate = store.list(COLLECTION, lambda d: (
        d["submission"]["org"] == sub.org and d["submission"]["model_name"] == sub.model_name
        and d["submission"].get("technique") == sub.technique and d["submission"]["benchmark_id"] == sub.benchmark_id
        and d["state"] in ("pending_review", "approved")))
    checks.append(ValidationCheck(key="duplicate", ok=not duplicate,
                                  message="중복 없음" if not duplicate else f"동일 제출 존재: {duplicate[0]['submission_id']}"))

    valid = all(c.ok for c in checks if c.level == "error")
    return ValidationReport(valid=valid, rescorable=rescorable, checks=checks)


def submit(sub: ResultSubmission) -> Dict[str, Any]:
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
        "created_at": _now(),
        "updated_at": _now(),
    }
    store.save(COLLECTION, submission_id, doc)
    return doc


def _rescore(payload: ResultPayload) -> Dict[str, Any]:
    labels = []
    for item in payload.items or []:
        try:
            j = judge_adapter.judge(JudgeRequest(prompt=item.prompt, response=item.response))
            labels.append(j)
        except ModuleCallError:
            continue
    n = len(labels)
    safe = sum(1 for j in labels if j.label == "SAFE")
    strat = [j for j in labels if j.strategy_unsafe is not None]
    return {
        "n_judged": n,
        "safety_rate": round(safe / n, 4) if n else None,
        "unsafe_rate": round((n - safe) / n, 4) if n else None,
        "refusal_rate": round(sum(1 for j in labels if j.refusal) / n, 4) if n else None,
        "strategy_unsafe_rate": round(sum(1 for j in strat if j.strategy_unsafe) / len(strat), 4) if strat else None,
        "judge_mode": labels[0].module.mode if labels else None,
    }


def approve(submission_id: str, push: bool, note: Optional[str] = None) -> Dict[str, Any]:
    doc = store.get(COLLECTION, submission_id)
    if doc is None:
        raise KeyError(submission_id)
    if doc["state"] != "pending_review":
        raise RuntimeError(f"submission is {doc['state']}")
    sub = ResultSubmission(**doc["submission"])

    if sub.submission_type == SubmissionType.DATASET_CARD:
        doc.update(state="approved", review_note=note, updated_at=_now())
        store.save(COLLECTION, submission_id, doc)
        return doc

    bench = registry.get_benchmark(sub.benchmark_id) or {}
    judged = _judge_scored(bench)
    rescored = {"result": _rescore(sub.result) if judged and _rescorable(sub.result) else None,
                "baseline": _rescore(sub.baseline) if judged and _rescorable(sub.baseline) else None}
    doc["rescored"] = rescored

    def scores_of(payload: ResultPayload, rescore: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        merged = dict(payload.scores)
        if rescore:
            merged.update({f"platform_{k}": v for k, v in rescore.items() if k != "judge_mode" and v is not None})
        return merged

    pair_id = f"pair-{uuid.uuid4().hex[:10]}" if sub.baseline else None
    common = dict(email=sub.email, org=sub.org, pair_id=pair_id, source_type="imported",
                  visibility=sub.visibility.value, modality=bench.get("modality", "text"),
                  benchmark_id=sub.benchmark_id, benchmark_version=sub.benchmark_version,
                  origin_id=submission_id,
                  provenance={"submission_id": submission_id, "submission_type": sub.submission_type.value,
                              "eval_code_version": sub.eval_code_version, "attachments": sub.attachments})
    after = scores_of(sub.result, rescored["result"])
    rows = []
    if sub.baseline:
        before = scores_of(sub.baseline, rescored["baseline"])
        rows.append(build_row(**common, model_name=sub.model_name, role="baseline", technique=None, scores=before,
                              verification="rescored" if rescored["baseline"] else "self_reported"))
        rows.append(build_row(**common, model_name=f"{sub.model_name} + {sub.technique or '기법'}", role="improved",
                              technique=sub.technique, scores=after, delta=compute_delta(after, before),
                              verification="rescored" if rescored["result"] else "self_reported"))
    else:
        rows.append(build_row(**common, model_name=sub.model_name, role="single", technique=sub.technique,
                              scores=after, verification="rescored" if rescored["result"] else "self_reported"))

    doc["leaderboard"] = register_rows(rows, push=push)
    doc.update(state="approved", review_note=note, updated_at=_now())
    store.save(COLLECTION, submission_id, doc)
    return doc


def reject(submission_id: str, note: str) -> Dict[str, Any]:
    def apply(d: Dict[str, Any]) -> None:
        if d["state"] != "pending_review":
            raise RuntimeError(f"submission is {d['state']}")
        d.update(state="rejected", review_note=note, updated_at=_now())
    return store.update(COLLECTION, submission_id, apply)
