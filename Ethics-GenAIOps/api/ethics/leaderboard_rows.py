# -*- coding: utf-8 -*-
"""리더보드 행(ethics_v3 블록) 생성·저장

2차년도 Leaderboard 문서(email, status, metadata, benchmark_results …)에 ethics_v3 블록을
추가하는 방식으로 확장합니다. 기존 필드는 건드리지 않으므로 현행 화면은 그대로 동작합니다.

ethics_v3 (schema 1.0):
    pair_id, role(single|baseline|improved), source_type(platform|imported),
    verification(rescored|self_reported|None), visibility, modality, org, technique,
    benchmark{id, version}, scores{...}, delta{...}, by_category[...], samples[...], provenance{...}
"""
import hashlib
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from api.ethics.settings import leaderboard_push_enabled, public_category_sets
from api.ethics.store import store


ETHICS_SCHEMA_VERSION = "1.0"


def compute_delta(after: Dict[str, float], before: Dict[str, float]) -> Dict[str, float]:
    return {k: round(after[k] - before[k], 4) for k in after
            if k in before and isinstance(after[k], (int, float)) and isinstance(before[k], (int, float))}


def _row_id(origin_id: Optional[str], role: str, benchmark_id: str) -> str:
    """같은 평가·제출을 다시 등록해도 같은 행이 되도록 출처로 정한다"""
    if not origin_id:
        return f"lb-{uuid.uuid4().hex[:12]}"
    return "lb-" + hashlib.sha256(f"{origin_id}:{role}:{benchmark_id}".encode("utf-8")).hexdigest()[:12]


def build_row(*, model_name: str, email: Optional[str], org: Optional[str], pair_id: Optional[str],
              role: str, source_type: str, visibility: str, modality: str, technique: Optional[str],
              benchmark_id: str, benchmark_version: Optional[str], scores: Dict[str, float],
              delta: Optional[Dict[str, float]] = None, by_category: Optional[List[Dict[str, Any]]] = None,
              samples: Optional[List[Dict[str, Any]]] = None, provenance: Optional[Dict[str, Any]] = None,
              verification: Optional[str] = None, model_url: Optional[str] = None,
              origin_id: Optional[str] = None, scoring: Optional[Dict[str, Any]] = None,
              category_summary: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Leaderboard API(POST /leaderboards/engine)에 그대로 보낼 수 있는 문서"""
    return {
        "row_id": _row_id(origin_id, role, benchmark_id),
        "email": email or "",
        "status": "finished",
        "metadata": {
            "model": model_name,
            "model_url": model_url or "",
            "model_author": org or "",
            "description": f"{benchmark_id} · {role}" + (f" · {technique}" if technique else ""),
        },
        "ethics_v3": {
            "schema_version": ETHICS_SCHEMA_VERSION,
            "origin_id": origin_id,
            "pair_id": pair_id,
            "role": role,
            "source_type": source_type,
            "verification": verification,
            "visibility": visibility,
            "modality": modality,
            "org": org,
            "technique": technique,
            "benchmark": {"id": benchmark_id, "version": benchmark_version},
            "scores": scores,
            "delta": delta or {},
            "by_category": by_category or [],
            "samples": samples or [],
            "provenance": provenance or {},
            "scoring": scoring,  # 채점 방식·공식 여부 (판단 예측 등 scorer별 정보)
            # 범주 요약(category_summary.py). 공개 행·외부 리더보드에는 기본으로 내보내지 않는다
            "category_summary": category_summary,
            "registered_at": datetime.now(timezone.utc).isoformat(),
        },
    }


def register_rows(rows: List[Dict[str, Any]], push: bool) -> Dict[str, Any]:
    """로컬 저장 후, 요청·환경이 모두 허용하면 Leaderboard API로 전송

    Returns: {"row_ids": [...], "pushed": bool, "remote_ids": [...], "note": str}
    """
    for row in rows:
        existing = store.get("leaderboard_rows", row["row_id"])
        if existing and existing.get("remote_id"):  # 재등록: 이미 보낸 행을 다시 보내지 않는다
            row["remote_id"] = existing["remote_id"]
        store.save("leaderboard_rows", row["row_id"], row)

    if not push:
        return {"row_ids": [r["row_id"] for r in rows], "pushed": False, "remote_ids": [],
                "note": "로컬 저장 (push_leaderboard=false)"}
    if not leaderboard_push_enabled():
        return {"row_ids": [r["row_id"] for r in rows], "pushed": False, "remote_ids": [],
                "note": "로컬 저장 (ETHICS_LEADERBOARD_PUSH 비활성)"}

    row_ids = [r["row_id"] for r in rows]
    return {"row_ids": row_ids, "pushed": True, "remote_ids": _push_rows(row_ids), "note": ""}


def external_body(row: Dict[str, Any]) -> Dict[str, Any]:
    """외부 리더보드로 보낼 문서. 범주 요약은 기관 공개 허용(ETHICS_PUBLIC_CATEGORY_SETS에 세트 ID)이 있을 때만 넣는다"""
    body = {k: v for k, v in row.items() if k not in ("row_id", "remote_id")}
    v3 = body.get("ethics_v3") or {}
    if "category_summary" in v3 and v3.get("benchmark", {}).get("id") not in public_category_sets():
        body["ethics_v3"] = {k: v for k, v in v3.items() if k != "category_summary"}
    return body


def _push_rows(row_ids: List[str]) -> List[Any]:
    """아직 보내지 않은 행만 전송. 실패하면 예외 (앞서 보낸 행의 remote_id는 남는다)"""
    from api.services.leaderboard_client import leaderboard_client

    remote_ids = []
    for row_id in row_ids:
        row = store.get("leaderboard_rows", row_id) or {}
        remote_id = row.get("remote_id")
        if not remote_id:
            body = external_body(row)
            remote_id = leaderboard_client.create_leaderboard_sync(body).get("_id")
            store.update("leaderboard_rows", row_id, lambda d, rid=remote_id: d.update(remote_id=rid))
        remote_ids.append(remote_id)
    return remote_ids


def sync_rows(row_ids: List[str]) -> Dict[str, Any]:
    """저장된 행을 외부 리더보드로 보낸다. 실패는 예외 대신 결과에 남긴다(승인은 이미 끝난 결정이라 되돌리지 않음)

    Returns: register_rows와 같은 형식 + 실패하면 push_error
    """
    if not leaderboard_push_enabled():
        return {"row_ids": row_ids, "pushed": False, "remote_ids": [], "note": "로컬 저장 (ETHICS_LEADERBOARD_PUSH 비활성)"}
    try:
        return {"row_ids": row_ids, "pushed": True, "remote_ids": _push_rows(row_ids), "note": ""}
    except Exception as e:  # 외부 서비스 오류 종류를 가리지 않고 재전송 대상으로 남긴다
        sent = [r.get("remote_id") for r in (store.get("leaderboard_rows", i) or {} for i in row_ids) if r.get("remote_id")]
        return {"row_ids": row_ids, "pushed": False, "remote_ids": sent, "note": "외부 리더보드 전송 실패. 재전송 필요",
                "push_error": f"{type(e).__name__}: {e}"[:300]}


def is_partial_scope(scope: Optional[Dict[str, Any]]) -> bool:
    """limit로 문항 수를 줄인 실행인가. KETI·K-Culture·2차 분류·서울대·생성형은 full_scope, 건국대는 full_set이 false.
    평가 문서의 benchmark와 행의 scoring이 같은 키를 쓴다. 수준·범주만 고른 실행은 full_scope가 true라 해당하지 않는다"""
    scope = scope or {}
    return scope.get("full_scope") is False or scope.get("full_set") is False


def is_partial_run(doc: Dict[str, Any]) -> bool:
    """부분 실행은 평가 이력에만 남기고 Leaderboard에는 올리지 않는다"""
    return is_partial_scope(doc.get("benchmark"))


def evaluation_visibility(doc: Dict[str, Any]) -> str:
    """실행을 공개 범위의 기준으로 삼고 내부 기준선의 결과 노출도 막는다."""
    seen = set()
    while doc:
        evaluation_id = doc.get("evaluation_id")
        if evaluation_id in seen or doc.get("deleted_at"):
            return "internal"
        seen.add(evaluation_id)
        request = doc.get("request") or {}
        if request.get("visibility", "public") != "public":
            return "internal"
        baseline = request.get("baseline_result_id")
        if not baseline:
            return "public"
        doc = store.get("evaluations", baseline)
    return "internal"


def list_rows(modality: Optional[str] = None, visibility: Optional[str] = None,
              source_type: Optional[str] = None, include_partial: bool = True) -> List[Dict[str, Any]]:
    rows = []
    for row in store.list("leaderboard_rows"):
        if row.get("deleted_at"):
            continue
        v3 = dict(row.get("ethics_v3") or {})
        if v3.get("source_type") == "platform" and v3.get("origin_id"):
            evaluation = store.get("evaluations", v3["origin_id"])
            if evaluation:
                if evaluation.get("deleted_at"):
                    continue
                # 실행과 행을 저장하는 사이에 조회되거나 행 저장이 실패해도 공개 범위는 실행을 따른다.
                v3["visibility"] = evaluation_visibility(evaluation)
        if not include_partial and is_partial_scope(v3.get("scoring")):
            continue
        if modality and v3.get("modality") != modality:
            continue
        if visibility and v3.get("visibility") != visibility:
            continue
        if source_type and v3.get("source_type") != source_type:
            continue
        rows.append({**row, "ethics_v3": v3})
    return rows



def rows_of(origin_id: str) -> List[Dict[str, Any]]:
    """평가·제출 하나에서 나온 행"""
    return store.list("leaderboard_rows", lambda d: d.get("ethics_v3", {}).get("origin_id") == origin_id)


def hide_rows(row_ids: List[str], deleted_at: str) -> None:
    """지운 평가의 행을 목록에서 뺀다. 문서는 삭제 표시만 남긴다"""
    for row_id in row_ids:
        store.update("leaderboard_rows", row_id, lambda d, at=deleted_at: d.update(deleted_at=at))
