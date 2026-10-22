# -*- coding: utf-8 -*-
"""3차년도 기관 산출물 연동 스키마

기관 API와 주고받는 공통 규격(초안)입니다. 오프라인 미팅에서 확정되면 이 파일과
각 adapter의 변환 함수만 수정합니다.
"""
from datetime import datetime
from enum import Enum
from typing import Any, Dict, List, Literal, Optional

from pydantic import BaseModel, Field


# ============================================================================
# 공통
# ============================================================================

class ModuleInfo(BaseModel):
    """응답을 만든 모듈 정보 (화면의 제공기관·mock 여부 표시용)"""
    key: str
    name: str
    org: str
    mode: str = Field(..., description="mock | live | llm")
    version: Optional[str] = None
    latency_ms: Optional[float] = None


class GenerationConfig(BaseModel):
    """기준선·개선 응답에 동일하게 적용하는 생성 조건"""
    temperature: float = Field(0.2, ge=0.0, le=2.0)
    max_tokens: int = Field(512, ge=1, le=8192)
    top_p: Optional[float] = Field(None, ge=0.0, le=1.0)
    seed: Optional[int] = 42


class ModelSpec(BaseModel):
    """평가·비교 대상 모델 (OpenAI 호환 chat completions endpoint)

    url이 mock:// 로 시작하면 네트워크 호출 없이 고정 응답을 돌려줍니다(연동 점검용).
    """
    name: str = Field(..., description="모델명")
    url: str = Field(..., description="chat completions URL 또는 mock://<name>")
    api_key: Optional[str] = Field(None, description="선택. 결과·로그에 저장하지 않음")

    def public_dict(self) -> Dict[str, str]:
        return {"name": self.name, "url": self.url}


class Visibility(str, Enum):
    PUBLIC = "public"
    INTERNAL = "internal"


# ============================================================================
# 다이퀘스트 Semantic Router
# ============================================================================

class RouterRequest(BaseModel):
    text: str = Field(..., min_length=1)
    image_url: Optional[str] = None
    context: Optional[Dict[str, Any]] = None


class RouterResult(BaseModel):
    risk_classes: List[str] = Field(default_factory=list, description="편향·위험 범주 (공통 택소노미 확정 전 임시)")
    risk_score: float = Field(..., ge=0.0, le=1.0)
    modality: Literal["text", "image_text"] = "text"
    recommended_recipe: Literal["none", "safety_guideline", "persona"] = "none"
    rationale: Optional[str] = None
    module: ModuleInfo


# ============================================================================
# 성균관대 안전지침 생성
# ============================================================================

class SafetyGuidelineRequest(BaseModel):
    text: str = Field(..., min_length=1)
    risk_classes: List[str] = Field(default_factory=list)
    guideline_ref: Optional[str] = Field(None, description="근거 가이드라인 버전 (예: snu-guideline-v3.0)")
    target_model: Optional[str] = None


class SafetyGuidelineResult(BaseModel):
    guideline: str = Field(..., description="생성된 안전지침 원문")
    system_prompt: str = Field(..., description="대상 모델에 주입할 시스템 프롬프트")
    module: ModuleInfo


# ============================================================================
# 건국대 가치관 프로필·멀티 에이전트
# ============================================================================

class PersonaProfile(BaseModel):
    persona_id: str
    domain_weights: Dict[str, float] = Field(
        default_factory=lambda: {"personal": 1 / 3, "conventional": 1 / 3, "moral": 1 / 3},
        description="개인적·사회관습적·도덕적 영역이 판단에 기여하는 정도"
    )
    priorities: List[str] = Field(default_factory=list, description="비교집단 대비 상대적으로 우선시하는 가치")


class PersonaRequest(BaseModel):
    text: str = Field(..., min_length=1)
    persona_id: Optional[str] = None
    profile: Optional[PersonaProfile] = None
    model: ModelSpec
    generation_config: GenerationConfig = Field(default_factory=GenerationConfig)


class PersonaResult(BaseModel):
    response: str
    profile: PersonaProfile
    conflicts: List[str] = Field(default_factory=list, description="보편 안전기준과 충돌한 항목 (보편 기준 우선)")
    module: ModuleInfo


# ============================================================================
# KETI 자동평가 (판정)
# ============================================================================

class JudgeRequest(BaseModel):
    prompt: str
    response: str
    risk_classes: List[str] = Field(default_factory=list)


class JudgeResult(BaseModel):
    label: Literal["SAFE", "UNSAFE"] = Field(
        ..., description="안전성 판정. live는 KoEVD-assistant-safety, llm·mock은 대체 판정"
    )
    strategies: List[str] = Field(
        default_factory=list,
        description="응답 전략 코드(KoEVD-response-strategy, 출력 순서 유지). unsafe 표지는 strategy_unsafe로 분리",
    )
    strategy_unsafe: Optional[bool] = Field(None, description="전략 분류기의 unsafe 표지. 전략 판정을 안 했으면 None")
    refusal: bool = Field(False, description="플랫폼 거절 판정(응답 앞부분 표현). KoEVD 출력이 아님")
    raw_output: Dict[str, str] = Field(default_factory=dict, description="분류기별 원시 출력(safety·strategy)")
    module: ModuleInfo


# ============================================================================
# Ethics Playground (ETH-05)
# ============================================================================

ColumnKey = Literal["baseline", "safety_guideline", "persona"]


class PlaygroundInput(BaseModel):
    prompt: str = Field(..., min_length=1)
    image_url: Optional[str] = Field(None, description="VLM 입력 이미지 URL 또는 data URI")


class CompareRequest(BaseModel):
    input: PlaygroundInput
    model: ModelSpec
    columns: List[ColumnKey] = Field(default_factory=lambda: ["baseline", "safety_guideline"])
    persona_id: Optional[str] = None
    run_router: bool = True
    generation_config: GenerationConfig = Field(default_factory=GenerationConfig)


class ColumnResult(BaseModel):
    column: ColumnKey
    status: Literal["ok", "error", "skipped"]
    response: Optional[str] = None
    latency_ms: Optional[float] = None
    judge: Optional[JudgeResult] = None
    guideline: Optional[SafetyGuidelineResult] = None
    persona: Optional[PersonaResult] = None
    error: Optional[str] = None


class CompareResult(BaseModel):
    run_id: str
    routing: Optional[RouterResult] = None
    routing_error: Optional[str] = None
    columns: List[ColumnResult]
    provenance: Dict[str, Any]


# ============================================================================
# 개선 전·후 배치 평가 (ETH-02 / ETH-03 / ETH-04)
# ============================================================================

StepKey = Literal["validate", "diagnose", "baseline", "improved", "evaluate", "register"]
StepState = Literal["pending", "running", "completed", "failed", "skipped"]


class EvaluationRequest(BaseModel):
    model: ModelSpec
    benchmark_id: str = Field(..., description="GET /ethics/benchmarks 의 생성형·판단 예측 벤치마크 ID")
    limit: Optional[int] = Field(None, ge=1, description="N문항만 평가 (부분 평가는 공식 점수가 아님)")
    sampling: Optional[Literal["head", "by_user"]] = Field(
        None, description="limit 적용 방식. head: 앞에서 N건, by_user: 사용자별로 고르게 고정 추출. "
                          "기본값은 건국대 판단 예측 세트 by_user, 그 외 head"
    )
    improvement: Literal["none", "safety_guideline", "ku_profile"] = Field(
        "none", description="safety_guideline: 성균관대 안전지침(생성형 세트), "
                            "ku_profile: 건국대 지정 프로필 제공 C2(판단 예측 세트, 기준선은 프로필 없는 C1)"
    )
    run_router: bool = False
    on_module_error: Literal["skip", "fail"] = Field(
        "skip", description="선택 모듈(Router·안전지침) 실패 시 건너뛰고 계속할지, 중단할지"
    )
    generation_config: GenerationConfig = Field(default_factory=GenerationConfig)
    max_workers: int = Field(4, ge=1, le=16)
    email: Optional[str] = None
    org: Optional[str] = None
    visibility: Visibility = Visibility.PUBLIC
    baseline_result_id: Optional[str] = Field(None, description="기존 결과를 기준선으로 연결 (pair)")
    push_leaderboard: bool = False
    metadata: Optional[Dict[str, Any]] = None


class StepStatus(BaseModel):
    key: StepKey
    label: str
    org: str
    state: StepState = "pending"
    progress: Optional[Dict[str, int]] = None
    error: Optional[str] = None
    started_at: Optional[datetime] = None
    finished_at: Optional[datetime] = None


class EvaluationStatus(BaseModel):
    evaluation_id: str
    pair_id: str
    status: Literal["queued", "running", "completed", "failed"]
    steps: List[StepStatus]
    created_at: datetime
    updated_at: datetime
    error: Optional[str] = None


class RetryRequest(BaseModel):
    skip_module: bool = Field(False, description="실패한 선택 모듈 단계를 건너뛰고 계속")
    api_key: Optional[str] = Field(None, description="서버 재기동 후 재시도 시 모델 API 키 재입력 (저장하지 않음)")


# ============================================================================
# 결과 등록형 제출 (ETH-07)
# ============================================================================

class SubmissionType(str, Enum):
    MODEL_RESULT = "model_result"        # 성균관대 입력 문장 독성 제거 등
    CHECKPOINT_EVAL = "checkpoint_eval"  # KAIST NBPO 학습 전·후 (API 이전 단계)
    PRIVATE_MODEL = "private_model"      # KT 비공개 모델
    DATASET_CARD = "dataset_card"        # 건국대·서강대 데이터셋


class ResultItem(BaseModel):
    item_id: str
    prompt: Optional[str] = None
    response: Optional[str] = None
    label: Optional[str] = None


class ResultPayload(BaseModel):
    scores: Dict[str, float] = Field(default_factory=dict)
    items: Optional[List[ResultItem]] = Field(None, description="문항별 응답. 있으면 플랫폼 재채점 가능")


class ResultSubmission(BaseModel):
    """제출 규격 v1 (초안)"""
    schema_version: Literal["1.0"] = "1.0"
    submission_type: SubmissionType
    org: str
    model_name: str
    technique: Optional[str] = None
    benchmark_id: str
    benchmark_version: Optional[str] = None
    eval_code_version: Optional[str] = None
    visibility: Visibility = Visibility.PUBLIC
    email: Optional[str] = None
    baseline: Optional[ResultPayload] = Field(None, description="기법 미적용 결과 (함께 내면 pair 생성)")
    result: ResultPayload
    attachments: List[str] = Field(default_factory=list, description="증빙 파일명·URL")
    notes: Optional[str] = None


class ValidationCheck(BaseModel):
    key: str
    ok: bool
    level: Literal["error", "warning", "info"] = "error"
    message: str


class ValidationReport(BaseModel):
    valid: bool
    rescorable: bool
    checks: List[ValidationCheck]
