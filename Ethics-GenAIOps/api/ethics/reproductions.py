# -*- coding: utf-8 -*-
"""재현 기록 (컬렉션 reproductions)

다른 곳에서 이 실행을 재현했다는 기록. install_check는 mock 모델로 설치를 확인한 것, procedure_repro는 같은 절차를
기관 데이터로 다시 돌린 것이다. 결과 실행은 다른 PC의 엔진에 있을 수 있어 이 저장소에 없으면 id만 남긴다(result_found false).
지우면 목록에서만 빼고 문서에 deleted_at을 남긴다(평가 삭제와 같은 방식). 누가 지울 수 있는지는 Node.js 화면 API가 정한다.
"""
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Literal, Optional

from pydantic import BaseModel, Field, field_validator

from api.ethics.evaluation import find_evaluation
from api.ethics.store import store

COLLECTION = "reproductions"
ResultId = Field(None, pattern=r"^[A-Za-z0-9_.-]{1,128}$", description="재현 결과 평가 ID. procedure_repro는 필수")


class ReproductionRequest(BaseModel):
    environment: str = Field(min_length=1, max_length=200, description="재현한 환경 (기관·장비 등)")
    kind: Literal["install_check", "procedure_repro"]
    result_evaluation_id: Optional[str] = ResultId
    note: str = Field("", max_length=500)

    @field_validator("environment", mode="before")
    @classmethod
    def _stripped(cls, value: Any) -> Any:
        return value.strip() if isinstance(value, str) else value


class Reproduction(BaseModel):
    reproduction_id: str
    evaluation_id: str
    environment: str
    kind: Literal["install_check", "procedure_repro"]
    result_evaluation_id: Optional[str] = None
    note: str = ""
    recorded_by: Optional[str] = None
    created_at: str
    result_found: bool = Field(description="결과 평가 ID가 이 저장소의 같은 세트 완료 실행이다")


class InvalidReproduction(ValueError):
    """기록 내용이 맞지 않는다 (400)"""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _benchmark_id(doc: Dict[str, Any]) -> Optional[str]:
    return (doc.get("benchmark") or {}).get("id")


def _view(doc: Dict[str, Any], run: Dict[str, Any]) -> Dict[str, Any]:
    result = find_evaluation(doc["result_evaluation_id"]) if doc.get("result_evaluation_id") else None
    found = bool(result and result.get("status") == "completed" and _benchmark_id(result) == _benchmark_id(run))
    return {**doc, "result_found": found}


def listing(run: Dict[str, Any]) -> List[Dict[str, Any]]:
    docs = store.list(COLLECTION, lambda d: d.get("evaluation_id") == run["evaluation_id"] and not d.get("deleted_at"))
    docs.sort(key=lambda d: (d["created_at"], d["reproduction_id"]), reverse=True)
    return [_view(d, run) for d in docs]


def add(run: Dict[str, Any], req: ReproductionRequest, recorded_by: Optional[str]) -> Dict[str, Any]:
    result_id = req.result_evaluation_id
    if req.kind == "procedure_repro" and not result_id:
        raise InvalidReproduction("절차 재현에는 결과 평가 ID가 필요합니다")
    if result_id == run["evaluation_id"]:
        raise InvalidReproduction("결과 평가가 원 실행과 같습니다")
    result = find_evaluation(result_id) if result_id else None
    if result and _benchmark_id(result) != _benchmark_id(run):
        raise InvalidReproduction("결과 평가가 원 실행과 다른 평가 세트입니다")
    reproduction_id = f"rp-{uuid.uuid4().hex[:12]}"
    doc = {"reproduction_id": reproduction_id, "evaluation_id": run["evaluation_id"], "environment": req.environment,
           "kind": req.kind, "result_evaluation_id": result_id, "note": req.note, "recorded_by": recorded_by,
           "created_at": _now()}
    store.save(COLLECTION, reproduction_id, doc)
    return _view(doc, run)


def remove(run: Dict[str, Any], reproduction_id: str) -> None:
    doc = store.get(COLLECTION, reproduction_id)
    if doc is None or doc.get("deleted_at") or doc.get("evaluation_id") != run["evaluation_id"]:
        raise KeyError(reproduction_id)
    store.update(COLLECTION, reproduction_id, lambda d: d.update(deleted_at=_now()))
