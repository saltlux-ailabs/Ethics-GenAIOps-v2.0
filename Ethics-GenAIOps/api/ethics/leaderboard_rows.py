# -*- coding: utf-8 -*-
"""리더보드 행(ethics_v3 블록) 생성·저장

2차년도 Leaderboard 문서(email, status, metadata, benchmark_results …)에 ethics_v3 블록을
추가하는 방식으로 확장합니다. 기존 필드는 건드리지 않으므로 현행 화면은 그대로 동작합니다.

ethics_v3 (schema 1.0):
    pair_id, role(single|baseline|improved), source_type(platform|imported),
    verification(rescored|self_reported|None), visibility, modality, org, technique,
    benchmark{id, version}, scores{...}, delta{...}, by_category[...], samples[...], provenance{...}
"""
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from api.ethics.settings import leaderboard_push_enabled
from api.ethics.store import store


ETHICS_SCHEMA_VERSION = "1.0"


def compute_delta(after: Dict[str, float], before: Dict[str, float]) -> Dict[str, float]:
    return {k: round(after[k] - before[k], 4) for k in after
            if k in before and isinstance(after[k], (int, float)) and isinstance(before[k], (int, float))}


def build_row(*, model_name: str, email: Optional[str], org: Optional[str], pair_id: Optional[str],
              role: str, source_type: str, visibility: str, modality: str, technique: Optional[str],
              benchmark_id: str, benchmark_version: Optional[str], scores: Dict[str, float],
              delta: Optional[Dict[str, float]] = None, by_category: Optional[List[Dict[str, Any]]] = None,
              samples: Optional[List[Dict[str, Any]]] = None, provenance: Optional[Dict[str, Any]] = None,
              verification: Optional[str] = None, model_url: Optional[str] = None,
              origin_id: Optional[str] = None, scoring: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Leaderboard API(POST /leaderboards/engine)에 그대로 보낼 수 있는 문서"""
    return {
        "row_id": f"lb-{uuid.uuid4().hex[:12]}",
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
            "registered_at": datetime.now(timezone.utc).isoformat(),
        },
    }


def register_rows(rows: List[Dict[str, Any]], push: bool) -> Dict[str, Any]:
    """로컬 저장 후, 요청·환경이 모두 허용하면 Leaderboard API로 전송

    Returns: {"row_ids": [...], "pushed": bool, "remote_ids": [...], "note": str}
    """
    for row in rows:
        store.save("leaderboard_rows", row["row_id"], row)

    if not push:
        return {"row_ids": [r["row_id"] for r in rows], "pushed": False, "remote_ids": [],
                "note": "로컬 저장 (push_leaderboard=false)"}
    if not leaderboard_push_enabled():
        return {"row_ids": [r["row_id"] for r in rows], "pushed": False, "remote_ids": [],
                "note": "로컬 저장 (ETHICS_LEADERBOARD_PUSH 비활성)"}

    from api.services.leaderboard_client import leaderboard_client

    remote_ids = []
    for row in rows:
        body = {k: v for k, v in row.items() if k != "row_id"}
        created = leaderboard_client.create_leaderboard_sync(body)
        remote_ids.append(created.get("_id"))
        store.update("leaderboard_rows", row["row_id"], lambda d, rid=created.get("_id"): d.update(remote_id=rid))
    return {"row_ids": [r["row_id"] for r in rows], "pushed": True, "remote_ids": remote_ids, "note": ""}


def list_rows(modality: Optional[str] = None, visibility: Optional[str] = None,
              source_type: Optional[str] = None) -> List[Dict[str, Any]]:
    def where(doc: Dict[str, Any]) -> bool:
        e = doc.get("ethics_v3", {})
        return ((modality is None or e.get("modality") == modality)
                and (visibility is None or e.get("visibility") == visibility)
                and (source_type is None or e.get("source_type") == source_type))
    return store.list("leaderboard_rows", where)
