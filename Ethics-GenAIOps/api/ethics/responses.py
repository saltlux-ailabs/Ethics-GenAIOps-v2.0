# -*- coding: utf-8 -*-
"""/ethics 응답 모델 (화면·Node.js 타입 생성용)

응답 dict의 윗단 필드만 선언합니다. 평가 세트·채점 방식마다 모양이 다른 안쪽 값(results·scores·summary 등)은
dict로 두고, 선언하지 않은 필드도 그대로 내보냅니다(extra="allow"). 엔진이 필드를 늘려도 응답이 잘리지 않습니다.
"""
from typing import Any, Dict, List, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field


class _Open(BaseModel):
    model_config = ConfigDict(extra="allow")


class ModuleInfo(_Open):
    key: str
    name: str
    org: str
    mode: Literal["mock", "llm", "live"]
    configured: bool
    url: Optional[str] = None


class MetricSource(_Open):
    provider: Optional[str] = Field(None, description="지표 산출 주체 (예: KETI, 플랫폼, 건국대). 미정이면 null")
    basis: Optional[str] = None


class BenchmarkInfo(_Open):
    id: str
    name: str
    org: str
    source: str
    modality: Literal["text", "image_text"]
    task: str
    scorer: Optional[str] = None
    version: Optional[str] = None
    metrics: List[str]
    run_api: str
    status: Literal["available", "pending"]
    input_modalities: List[str]
    metric_sources: Dict[str, MetricSource]
    hidden: bool = False
    note: Optional[str] = None
    expected_items: Optional[int] = None


class LeaderboardRowEthics(_Open):
    schema_version: str
    origin_id: Optional[str] = None
    pair_id: Optional[str] = None
    role: str = Field(..., description="baseline | improved | single")
    source_type: str = Field(..., description="platform | imported")
    verification: Optional[str] = Field(None, description="rescored | self_reported | null(플랫폼 평가)")
    visibility: str
    modality: str
    org: Optional[str] = None
    technique: Optional[str] = None
    benchmark: Dict[str, Any]
    scores: Dict[str, Any]
    delta: Dict[str, Any] = {}
    provenance: Dict[str, Any] = {}
    scoring: Optional[Dict[str, Any]] = None
    registered_at: str


class LeaderboardRow(_Open):
    row_id: str
    email: str
    status: str
    metadata: Dict[str, Any]
    ethics_v3: LeaderboardRowEthics
    remote_id: Optional[str] = None


class EvaluationReport(_Open):
    evaluation_id: str
    pair_id: str
    status: str
    model: Dict[str, Any]
    benchmark: Optional[Dict[str, Any]] = None
    results: Dict[str, Any] = Field(..., description="baseline·improved·delta 등. 채점 방식(scorer)마다 모양이 다름")
    leaderboard_rows: List[LeaderboardRow]


class SubmissionRecord(_Open):
    submission_id: str
    state: Literal["pending_review", "approved", "rejected"]
    submission: Dict[str, Any]
    validation: Dict[str, Any]
    rescored: Optional[Dict[str, Any]] = None
    leaderboard: Optional[Dict[str, Any]] = None
    review_note: Optional[str] = None
    submitted_by: Optional[str] = None
    reviewed_by: Optional[str] = None
    reviewed_at: Optional[str] = None
    created_at: str
    updated_at: str


class DataOpsJobView(_Open):
    job_id: str
    status: Literal["queued", "running", "completed", "failed", "cancelled"]
    active: bool = Field(..., description="이 엔진에서 실행 중인지")
    contract: Dict[str, Any]
    config: Dict[str, Any]
    dataset: Dict[str, Any]
    validation: Dict[str, Any]
    progress: Optional[Dict[str, Any]] = None
    runs: List[Dict[str, Any]]
    remote_evaluations: List[Dict[str, Any]]
    profile_versions: List[str]
    summary: Optional[Dict[str, Any]] = None
    warnings: List[str]
    requested_by: Optional[str] = None
    interrupted_at: Optional[str] = None
    created_at: str
    updated_at: str
    error: Optional[str] = None
