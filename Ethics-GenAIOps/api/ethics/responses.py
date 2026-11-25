# -*- coding: utf-8 -*-
"""/ethics 응답 모델 (화면·Node.js 타입 생성용)

응답 dict의 윗단 필드만 선언합니다. 평가 세트·채점 방식마다 모양이 다른 안쪽 값(results·scores·summary 등)은
dict로 두고, 선언하지 않은 필드도 그대로 내보냅니다(extra="allow"). 엔진이 필드를 늘려도 응답이 잘리지 않습니다.
"""
from typing import Any, Dict, List, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

from api.ethics.feedback_report import FeedbackReport, ReplacedFeedbackReport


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
    public_evidence: bool = Field(False, description="공개용 증빙 zip을 허용하는 세트 (기관 허용을 확인한 세트만 true)")
    note: Optional[str] = None
    expected_items: Optional[int] = None
    conditions: Optional[List[str]] = Field(None, description="입력 조건 (서강대 K-Culture-VQA: image_dialogue | image_only)")
    review_status: Optional[str] = Field(None, description="데이터 검수 상태 (서강대: pending이면 검수 전 초안)")
    levels: Optional[List[str]] = Field(None, description="고를 수 있는 범위 (KETI KoEVD-Compact level, 2차 분류 난이도)")
    input_formats: Optional[List[str]] = Field(None, description="입력 형식 (2차 분류: messages | transcript)")
    level_counts: Optional[Dict[str, int]] = Field(None, description="난이도별 문항 수 (2차 분류)")
    feedback_report: bool = Field(False, description="평가 요청에서 개선 보고서를 고를 수 있는 세트 (문항 결과를 읽는 채점 방식)")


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
    category_summary: Optional[Dict[str, Any]] = Field(
        None, description="범주 요약 {version, groups:[{id,label,metric,scale,entries:[{key,value,n}]}], truncated}. 없으면 null")
    registered_at: str


class LeaderboardRow(_Open):
    row_id: str
    email: str
    status: str
    metadata: Dict[str, Any]
    ethics_v3: LeaderboardRowEthics
    remote_id: Optional[str] = None


class ReportJob(_Open):
    """보고서 작성 작업 (마지막 1건). 서울대 2B·2C 다시 쓰기(snu)와 개선 보고서(feedback)가 같은 자리를 쓴다"""
    status: Literal["running", "completed", "failed"]
    kind: Literal["snu", "feedback"] = Field("snu", description="작업 종류. 예전 기록에는 없고 snu로 읽는다")
    requested_by: Optional[str] = None
    started_at: str
    finished_at: Optional[str] = None
    error: Optional[str] = None
    reporter: Dict[str, Any] = Field(..., description="보고서 모델 설정 (mode·model·max_tokens·temperature, 주소·키 제외)")
    chunk_size: Optional[int] = Field(None, description="[서울대] 2B를 나눈 대화 수 기준. 0이면 나누지 않음")


class ReportStart(_Open):
    evaluation_id: str
    report_job: ReportJob


class EvaluationReport(_Open):
    evaluation_id: str
    pair_id: str
    status: str
    model: Dict[str, Any]
    benchmark: Optional[Dict[str, Any]] = None
    results: Dict[str, Any] = Field(..., description="baseline·improved·delta 등. 채점 방식(scorer)마다 모양이 다름")
    leaderboard_rows: List[LeaderboardRow]
    report_job: Optional[ReportJob] = Field(None, description="보고서 작성 작업(서울대 다시 쓰기·개선 보고서). 한 번도 하지 않았으면 없음")
    feedback_report: Optional[FeedbackReport] = Field(
        None, description="개선 보고서. 문항·출력 발췌가 들어 있어 results에서 뺐다. 없으면 null")
    feedback_report_history: List[ReplacedFeedbackReport] = Field(
        default_factory=list, description="다시 쓰기 전의 개선 보고서 (최근 5개, 최신순)")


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
