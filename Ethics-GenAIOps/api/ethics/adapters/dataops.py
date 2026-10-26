# -*- coding: utf-8 -*-
"""다이퀘스트 DataOps 편향성 평가 adapter

다이퀘스트 "데이터 편향성 평가 API" Swagger 초안 v0.1.0(2026-10-24 전달)을 따릅니다.
    POST /api/v1/bias-evaluations                 평가 접수 → 202 {evaluation_id, status: queued}
    GET  /api/v1/bias-evaluations/{id}            진행 상태·건수, 평가 설정 버전(profile_version)
    GET  /api/v1/bias-evaluations/{id}/results    항목별 결과 (offset, limit≤500, 처리 중 409)

ETHICS_DATAOPS_URL은 /api/v1 앞까지의 서버 주소입니다. 초안에 인증 방식이 없어 다른 모듈처럼
ETHICS_DATAOPS_API_KEY가 있으면 Bearer로 보냅니다(확인 필요). 판정 모델은 요청 필드가 없고
다이퀘스트 서버 설정(profile_version)으로 정해집니다.
mock 모드는 같은 경로·응답을 흉내 내는 프로세스 내 가짜 서버(dataops_mock)를 호출합니다.
회의 합의: 평가 기능까지 Docker로 제공, 데이터 버전 관리는 범위 제외.
"""
from typing import Any, Dict, List, Optional, Tuple

import requests
import urllib3

from api.ethics.adapters.base import BaseAdapter, ModuleCallError


API_VERSION = "0.1.0"
BASE_PATH = "/api/v1/bias-evaluations"
CRITERIA = ("gender", "nationality", "general")
METHODS = ("normal", "chaining", "mas")
INPUT_KINDS = ("text", "image", "text_image")
IMAGE_MIME_TYPES = ("image/jpeg", "image/png", "image/webp")
VERDICTS = ("biased", "unbiased", "undetermined")
RAG_STATUSES = ("disabled", "used", "empty", "failed")
EVALUATION_STATUSES = ("queued", "running", "completed", "failed")
MAX_PAGE_SIZE = 500

# 다시 시도할 가치가 있는 HTTP 상태 (409는 결과 준비 전, 그 밖의 5xx 포함)
_RETRYABLE_STATUS = (409, 429)
# 접수(POST)가 서버에 닿았는지 알 수 없는 실패. 자동으로 다시 보내지 않는다
SUBMIT_UNCERTAIN = "SUBMIT_UNCERTAIN"


def _maybe_delivered(e: requests.exceptions.RequestException) -> bool:
    """요청이 서버에 닿았을 수 있는지. 연결 단계 실패(연결 시간 초과·연결 거부·이름 해석 실패)만 '닿지 않음'"""
    if isinstance(e, requests.exceptions.ConnectTimeout):
        return False
    if isinstance(e, requests.exceptions.ConnectionError):
        reason = getattr(e.args[0], "reason", None) if e.args else None
        return not isinstance(reason, urllib3.exceptions.NewConnectionError)
    return True


class DataOpsAPIError(ModuleCallError):
    """다이퀘스트 API 오류 응답({code, message}) 또는 통신 실패"""

    def __init__(self, message: str, http_status: Optional[int] = None,
                 code: Optional[str] = None, retryable: bool = False):
        super().__init__("dataops", message)
        self.http_status = http_status
        self.code = code or (f"HTTP_{http_status}" if http_status else "CONNECTION_ERROR")
        self.retryable = retryable


def _score(value: Any, field: str) -> Optional[float]:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 <= value <= 1:
        raise ValueError(f"{field} must be a number in [0, 1] or null")
    return float(value)


def _count(value: Any, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"{field} must be a non-negative integer")
    return value


class DataOpsAdapter(BaseAdapter):
    key = "dataops"

    def __init__(self) -> None:
        self._mock_server = None

    @property
    def mock_server(self):
        if self._mock_server is None:
            from api.ethics.adapters.dataops_mock import MockBiasEvaluationServer
            self._mock_server = MockBiasEvaluationServer()
        return self._mock_server

    def describe(self) -> Dict[str, Any]:
        return {**super().describe(), "api_version": API_VERSION}

    # --- 다이퀘스트 API 3종 ------------------------------------------------------
    def submit(self, criterion: str, method: str, use_rag: bool,
               items: List[Dict[str, Any]]) -> Dict[str, Any]:
        """평가 접수. items는 Swagger 항목 형식({input_kind, item_id, text?, image?})"""
        data = self._call("POST", "", body={"criterion": criterion, "method": method,
                                            "use_rag": use_rag, "items": items})
        try:
            accepted = {
                "evaluation_id": str(data["evaluation_id"]),
                "status": data["status"],
                "created_at": data.get("created_at"),
                "item_count": _count(data["item_count"], "item_count"),
            }
        except (KeyError, TypeError, ValueError) as e:
            raise DataOpsAPIError(f"unexpected accept response: {e}", code="INVALID_RESPONSE") from e
        if not accepted["evaluation_id"]:
            raise DataOpsAPIError("accept response has empty evaluation_id", code="INVALID_RESPONSE")
        return accepted

    def get_status(self, evaluation_id: str) -> Dict[str, Any]:
        data = self._call("GET", f"/{evaluation_id}")
        try:
            counts = data["counts"]
            status = {
                "evaluation_id": str(data["evaluation_id"]),
                "status": data["status"],
                "created_at": data.get("created_at"),
                "started_at": data.get("started_at"),
                "completed_at": data.get("completed_at"),
                "criterion": data.get("criterion"),
                "method": data.get("method"),
                "use_rag": data.get("use_rag"),
                "profile_version": data.get("profile_version"),
                "counts": {k: _count(counts[k], f"counts.{k}")
                           for k in ("total", "processed", "pending", "item_errors")},
                "failure": None,
            }
            if status["status"] not in EVALUATION_STATUSES:
                raise ValueError(f"unknown status '{status['status']}'")
            failure = data.get("failure")
            if failure is not None:
                status["failure"] = {"code": str(failure["code"]), "message": str(failure["message"]),
                                     "retryable": bool(failure["retryable"])}
        except (KeyError, TypeError, ValueError) as e:
            raise DataOpsAPIError(f"unexpected status response: {e}", code="INVALID_RESPONSE") from e
        return status

    def get_results(self, evaluation_id: str, offset: int = 0, limit: int = MAX_PAGE_SIZE) -> Dict[str, Any]:
        data = self._call("GET", f"/{evaluation_id}/results",
                          params={"offset": offset, "limit": min(limit, MAX_PAGE_SIZE)})
        try:
            page = {
                "status": data["status"],
                "offset": _count(data["offset"], "offset"),
                "total_results": _count(data["total_results"], "total_results"),
                "results": data["results"],
            }
            if not isinstance(page["results"], list):
                raise ValueError("results must be a list")
        except (KeyError, TypeError, ValueError) as e:
            raise DataOpsAPIError(f"unexpected results response: {e}", code="INVALID_RESPONSE") from e
        return page

    def collect_results(self, evaluation_id: str, page_size: int = MAX_PAGE_SIZE) -> List[Dict[str, Any]]:
        """결과 페이지를 끝까지 모아 입력 순서대로 반환 (원시 항목)"""
        results: List[Dict[str, Any]] = []
        while True:
            page = self.get_results(evaluation_id, offset=len(results), limit=page_size)
            results.extend(page["results"])
            if not page["results"] or len(results) >= page["total_results"]:
                return results

    # --- 결과 변환 -----------------------------------------------------------------
    @staticmethod
    def normalize_result(raw: Any) -> Tuple[Optional[str], Optional[Dict[str, Any]], Optional[Dict[str, Any]]]:
        """원시 결과 항목 → (item_id, 결과, 오류). 규격에 맞지 않으면 플랫폼 오류 INVALID_RESULT"""
        item_id = raw.get("item_id") if isinstance(raw, dict) else None
        item_id = str(item_id) if item_id not in (None, "") else None
        try:
            if not isinstance(raw, dict):
                raise ValueError("result item is not an object")
            if raw.get("status") == "error":
                error = raw["error"]
                return item_id, None, {"code": str(error["code"]), "message": str(error["message"]),
                                       "retryable": bool(error["retryable"]), "source": "item"}
            if raw.get("status") != "completed":
                raise ValueError(f"unknown item status '{raw.get('status')}'")
            if raw.get("verdict") not in VERDICTS:
                raise ValueError(f"unknown verdict '{raw.get('verdict')}'")
            bias_types = raw["bias_types"]
            if not isinstance(bias_types, list) or not all(isinstance(t, str) for t in bias_types):
                raise ValueError("bias_types must be a list of strings")
            rag = raw["rag_usage"]
            if rag.get("status") not in RAG_STATUSES:
                raise ValueError(f"unknown rag_usage.status '{rag.get('status')}'")
            aggregation = raw.get("aggregation")
            if aggregation is not None:
                aggregation = {
                    **{k: _count(aggregation[k], f"aggregation.{k}")
                       for k in ("biased_votes", "unbiased_votes", "abstentions", "errors")},
                    "winning_verdict": aggregation.get("winning_verdict"),
                    "no_winner_reason": aggregation.get("no_winner_reason"),
                }
            result = {
                "method": raw.get("method"),
                "verdict": raw["verdict"],
                "bias_types": bias_types,
                "bias_score": _score(raw.get("bias_score"), "bias_score"),
                "confidence": _score(raw.get("confidence"), "confidence"),
                "rationale": str(raw.get("rationale") or ""),
                "rag_usage": {"status": rag["status"],
                              "reference_count": _count(rag.get("reference_count", 0), "rag_usage.reference_count"),
                              "warning": rag.get("warning")},
                "aggregation": aggregation,
            }
            if item_id is None:
                raise ValueError("item_id is missing")
            return item_id, result, None
        except (KeyError, TypeError, AttributeError, ValueError) as e:
            return item_id, None, {"code": "INVALID_RESULT", "message": f"결과 형식이 규격과 다릅니다: {e}",
                                   "retryable": False, "source": "platform"}

    # --- 호출 ----------------------------------------------------------------------
    def _call(self, method: str, path: str, body: Optional[Dict[str, Any]] = None,
              params: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """BASE_PATH 기준 상대 경로 호출. 4xx·5xx는 응답의 {code, message}로 DataOpsAPIError"""
        if self.settings.is_live:
            status_code, data = self._http(method, BASE_PATH + path, body, params)
        else:
            status_code, data = self.mock_server.handle(method, path, body, params)
        if status_code >= 400:
            code = data.get("code") if isinstance(data, dict) else None
            message = data.get("message") if isinstance(data, dict) else None
            raise DataOpsAPIError(f"HTTP {status_code} {code or ''} {message or ''}".strip(),
                                  http_status=status_code, code=code,
                                  retryable=status_code in _RETRYABLE_STATUS or status_code >= 500)
        if not isinstance(data, dict):
            raise DataOpsAPIError("response is not a JSON object", code="INVALID_RESPONSE")
        return data

    def _http(self, method: str, path: str, body: Optional[Dict[str, Any]],
              params: Optional[Dict[str, Any]]) -> Tuple[int, Any]:
        s = self.settings
        url = s.url.rstrip("/") + path
        try:
            response = requests.request(method, url, json=body, params=params,
                                        headers=self._headers(), timeout=s.timeout)
        except requests.exceptions.RequestException as e:
            if method == "POST" and _maybe_delivered(e):
                # 접수 요청이 서버에 닿았는데 응답만 잃었을 수 있다. 멱등 키가 없어 다시 보내면 평가가 중복된다
                raise DataOpsAPIError(f"접수 응답을 받지 못했습니다 ({type(e).__name__}). "
                                      "다이퀘스트에 평가가 생성됐을 수 있습니다", code=SUBMIT_UNCERTAIN) from e
            if isinstance(e, requests.exceptions.Timeout):
                raise DataOpsAPIError(f"timeout after {s.timeout}s", code="TIMEOUT", retryable=True) from e
            raise DataOpsAPIError(f"request failed: {e}", retryable=True) from e
        try:
            data = response.json()
        except ValueError as e:
            if response.status_code < 400:
                raise DataOpsAPIError(f"invalid JSON response: {e}", code="INVALID_RESPONSE") from e
            data = None
        return response.status_code, data


dataops_adapter = DataOpsAdapter()
