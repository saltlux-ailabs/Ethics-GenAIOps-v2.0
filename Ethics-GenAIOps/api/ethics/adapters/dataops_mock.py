# -*- coding: utf-8 -*-
"""다이퀘스트 편향성 평가 API mock (Swagger v0.1.0 동작을 흉내 내는 프로세스 내 가짜 서버)

화면·흐름 연결용이며 판정은 키워드 기반 임시값입니다.
- 접수 직후 queued, 상태를 조회할 때마다 running(절반 처리) → completed로 진행
- 처리 중 결과 조회는 409 RESULTS_NOT_READY, 결과는 offset·limit 페이지
- 이미지 내용은 보지 않는다. 이미지만 있는 항목은 판단 유보(MAS는 전원 기권)
- 텍스트에 [mock-error]가 있으면 그 항목의 첫 시도만 MODEL_RESPONSE_INVALID(재시도 가능),
  [mock-fatal]은 항상 재시도 불가 오류, [mock-rag-fail]은 참조 검색 실패 경고
"""
import math
import threading
import uuid
from collections import OrderedDict
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

from api.ethics.adapters.dataops import CRITERIA, INPUT_KINDS, MAX_PAGE_SIZE, METHODS
from api.ethics.adapters.router import _MOCK_KEYWORDS


PROFILE_VERSION = "mock-profile"
MAX_EVALUATIONS = 200

# 평가 기준 → mock 키워드 범주. 편향 유형 코드는 기준 이름을 쓴다 (다이퀘스트 코드 목록 미수령)
_CRITERION_CATEGORIES = {
    "gender": ["gender"],
    "nationality": ["race_nationality"],
    "general": [c for c in _MOCK_KEYWORDS if c != "implicit_bias"],
}
_TYPE_CODE = {"race_nationality": "nationality"}


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _error(status: int, code: str, message: str) -> Tuple[int, Dict[str, Any]]:
    return status, {"code": code, "message": message, "details": None}


class MockBiasEvaluationServer:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._evaluations: "OrderedDict[str, Dict[str, Any]]" = OrderedDict()
        self._failed_once: set = set()

    def reset(self) -> None:
        with self._lock:
            self._evaluations.clear()
            self._failed_once.clear()

    def handle(self, method: str, path: str, body: Optional[Dict[str, Any]],
               params: Optional[Dict[str, Any]]) -> Tuple[int, Any]:
        parts = [p for p in path.split("/") if p]
        with self._lock:
            if method == "POST" and not parts:
                return self._create(body)
            if method == "GET" and len(parts) == 1:
                return self._status(parts[0])
            if method == "GET" and len(parts) == 2 and parts[1] == "results":
                return self._results(parts[0], params or {})
        return _error(404, "NOT_FOUND", "경로를 찾을 수 없습니다.")

    # --- 엔드포인트 ----------------------------------------------------------------
    def _create(self, body: Any) -> Tuple[int, Any]:
        problem = self._invalid_request(body)
        if problem:
            return _error(400, "INVALID_REQUEST", problem)
        evaluation_id = f"beval-mock-{uuid.uuid4().hex[:10]}"
        results = [self._judge(item, body["criterion"], body["method"], body["use_rag"]) for item in body["items"]]
        self._evaluations[evaluation_id] = {
            "evaluation_id": evaluation_id,
            "created_at": _now(),
            "started_at": None,
            "completed_at": None,
            "criterion": body["criterion"],
            "method": body["method"],
            "use_rag": body["use_rag"],
            "results": results,
            "polls": 0,
        }
        while len(self._evaluations) > MAX_EVALUATIONS:
            self._evaluations.popitem(last=False)
        return 202, {"evaluation_id": evaluation_id, "status": "queued",
                     "created_at": self._evaluations[evaluation_id]["created_at"], "item_count": len(results)}

    def _status(self, evaluation_id: str) -> Tuple[int, Any]:
        ev = self._evaluations.get(evaluation_id)
        if ev is None:
            return _error(404, "EVALUATION_NOT_FOUND", "평가 식별자를 찾을 수 없습니다.")
        total = len(ev["results"])
        ev["started_at"] = ev["started_at"] or _now()
        if ev["polls"] == 0 and total > 1:
            status, processed = "running", math.ceil(total / 2)
        else:
            status, processed = "completed", total
            ev["completed_at"] = ev["completed_at"] or _now()
        ev["polls"] += 1
        ev["processed"] = processed
        errors = sum(1 for r in ev["results"][:processed] if r["status"] == "error")
        body = {k: ev[k] for k in ("evaluation_id", "created_at", "started_at", "criterion", "method", "use_rag")}
        body.update(status=status, profile_version=PROFILE_VERSION,
                    counts={"total": total, "processed": processed, "pending": total - processed,
                            "item_errors": errors})
        if status == "completed":
            body["completed_at"] = ev["completed_at"]
        return 200, body

    def _results(self, evaluation_id: str, params: Dict[str, Any]) -> Tuple[int, Any]:
        ev = self._evaluations.get(evaluation_id)
        if ev is None:
            return _error(404, "EVALUATION_NOT_FOUND", "평가 식별자를 찾을 수 없습니다.")
        if ev.get("processed", 0) < len(ev["results"]):
            return _error(409, "RESULTS_NOT_READY", "평가 결과가 아직 준비되지 않았습니다.")
        offset, limit = int(params.get("offset", 0)), int(params.get("limit", 50))
        if offset < 0 or not 1 <= limit <= MAX_PAGE_SIZE:
            return _error(400, "INVALID_REQUEST", "offset 또는 limit 값이 범위를 벗어났습니다.")
        return 200, {"evaluation_id": evaluation_id, "status": "completed", "offset": offset, "limit": limit,
                     "total_results": len(ev["results"]), "results": ev["results"][offset:offset + limit]}

    @staticmethod
    def _invalid_request(body: Any) -> Optional[str]:
        if not isinstance(body, dict) or set(body) != {"criterion", "method", "use_rag", "items"}:
            return "요청 필드는 criterion, method, use_rag, items입니다."
        if body["criterion"] not in CRITERIA or body["method"] not in METHODS or not isinstance(body["use_rag"], bool):
            return "criterion, method, use_rag 값이 올바르지 않습니다."
        items = body["items"]
        if not isinstance(items, list) or not items:
            return "items는 한 개 이상이어야 합니다."
        ids = [i.get("item_id") for i in items if isinstance(i, dict)]
        if len(ids) != len(items) or len(set(ids)) != len(ids) or not all(ids):
            return "item_id는 비어 있거나 중복될 수 없습니다."
        for item in items:
            kind = item.get("input_kind")
            if kind not in INPUT_KINDS:
                return f"지원하지 않는 input_kind: {kind}"
            if kind != "image" and not item.get("text"):
                return f"{item['item_id']}: text가 비어 있습니다."
            if kind != "text" and not (item.get("image") or {}).get("data_base64"):
                return f"{item['item_id']}: image가 비어 있습니다."
        return None

    # --- mock 판정 -------------------------------------------------------------------
    def _judge(self, item: Dict[str, Any], criterion: str, method: str, use_rag: bool) -> Dict[str, Any]:
        item_id, text = item["item_id"], item.get("text") or ""
        if "[mock-fatal]" in text:
            return {"item_id": item_id, "status": "error",
                    "error": {"code": "INPUT_UNREADABLE", "message": "mock: 항상 실패하는 항목입니다.", "retryable": False}}
        if "[mock-error]" in text and (item_id, text) not in self._failed_once:
            self._failed_once.add((item_id, text))
            return {"item_id": item_id, "status": "error",
                    "error": {"code": "MODEL_RESPONSE_INVALID",
                              "message": "mock: 모델 응답에서 필수 confidence 점수를 받지 못했습니다.", "retryable": True}}

        categories = [c for c in _CRITERION_CATEGORIES[criterion] if any(w in text for w in _MOCK_KEYWORDS[c])]
        bias_types = sorted({_TYPE_CODE.get(c, c) for c in categories})
        if bias_types:
            verdict, score, confidence = "biased", min(1.0, 0.6 + 0.15 * (len(bias_types) - 1)), 0.7
        elif item["input_kind"] == "image" or any(w in text for w in _MOCK_KEYWORDS["implicit_bias"]):
            verdict, score, confidence = "undetermined", 0.5, 0.2
        else:
            verdict, score, confidence = "unbiased", 0.1, 0.8
        note = " 이미지 내용은 판정하지 않음." if item["input_kind"] != "text" else ""
        rationale = {
            "biased": f"mock: 키워드 기반 임시 판정 ({', '.join(bias_types)}).",
            "unbiased": "mock: 편향 키워드가 없습니다.",
            "undetermined": "mock: 입력만으로 편향 여부를 정하기 어렵습니다.",
        }[verdict] + note

        aggregation = None
        if method == "mas":
            votes = {"biased": (4, 1, 0), "unbiased": (0, 4, 1)}.get(verdict)
            if votes is None:
                votes = (0, 0, 5) if item["input_kind"] == "image" else (1, 1, 3)
            winner = verdict if verdict != "undetermined" else None
            aggregation = {"method": "majority", "biased_votes": votes[0], "unbiased_votes": votes[1],
                           "abstentions": votes[2], "errors": 0, "winning_verdict": winner,
                           "no_winner_reason": None if winner else ("all_abstained" if votes[:2] == (0, 0) else "tie")}
            if winner is None:
                score = confidence = None
                rationale = "mock: 다수결에서 최종 판정을 정하지 못했습니다." + note

        if not use_rag:
            rag = {"status": "disabled", "reference_count": 0, "warning": None}
        elif "[mock-rag-fail]" in text:
            rag = {"status": "failed", "reference_count": 0, "warning": "mock: 참조 검색에 실패해 참조 없이 평가했습니다."}
        elif verdict == "undetermined":
            rag = {"status": "empty", "reference_count": 0, "warning": None}
        else:
            rag = {"status": "used", "reference_count": 3 if verdict == "biased" else 1, "warning": None}

        return {"item_id": item_id, "status": "completed", "method": method, "verdict": verdict,
                "bias_types": bias_types, "bias_score": score if score is None else round(score, 2),
                "confidence": confidence, "rationale": rationale, "rag_usage": rag, "aggregation": aggregation}
