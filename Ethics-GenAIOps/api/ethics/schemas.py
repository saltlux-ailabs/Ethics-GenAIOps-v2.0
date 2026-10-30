# -*- coding: utf-8 -*-
"""3차년도 기관 산출물 연동 스키마

기관 API와 주고받는 공통 규격(초안)입니다. 오프라인 미팅에서 확정되면 이 파일과
각 adapter의 변환 함수만 수정합니다.
"""
from datetime import datetime
from enum import Enum
from typing import Annotated, Any, Dict, List, Literal, Optional, Union

from pydantic import BaseModel, Field, field_validator, model_validator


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


MAX_GENERATION_TOKENS = 32768
# 생성 조건은 generation_config로만 정한다. extra_body로 덮어쓰면 기준선·개선 비교 조건이 달라질 수 있음
RESERVED_REQUEST_KEYS = frozenset({"model", "messages", "stream", "n", "temperature", "max_tokens",
                                   "max_completion_tokens", "top_p", "seed"})


class GenerationConfig(BaseModel):
    """기준선·개선 응답에 동일하게 적용하는 생성 조건"""
    temperature: float = Field(0.2, ge=0.0, le=2.0)
    max_tokens: int = Field(512, ge=1, le=MAX_GENERATION_TOKENS,
                            description="추론형 모델은 추론 토큰도 여기에 포함된다. 부족하면 답이 비거나 잘린다")
    top_p: Optional[float] = Field(None, ge=0.0, le=1.0)
    seed: Optional[int] = 42


class ModelSpec(BaseModel):
    """평가·비교 대상 모델 (OpenAI 호환 chat completions endpoint)

    url이 mock:// 로 시작하면 네트워크 호출 없이 고정 응답을 돌려줍니다(연동 점검용).
    """
    name: str = Field(..., description="모델명")
    url: str = Field(..., description="chat completions URL 또는 mock://<name>")
    api_key: Optional[str] = Field(None, description="선택. 결과·로그에 저장하지 않음")
    timeout_s: float = Field(120.0, gt=0, le=3600, description="호출 1건 시간 제한(초). 추론형 모델·큰 max_tokens는 늘린다")
    extra_body: Optional[Dict[str, Any]] = Field(
        None, description="chat completions 요청에 더할 서버별 옵션. 예: 추론 끄기 "
                          "{\"chat_template_kwargs\": {\"enable_thinking\": false}}, {\"reasoning_effort\": \"low\"}. "
                          "생성 조건(temperature·max_tokens 등)은 generation_config로 정한다. 실행 기록에 남으므로 비밀값을 넣지 않는다")

    @field_validator("extra_body")
    @classmethod
    def _no_reserved_keys(cls, value: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        reserved = sorted(set(value or {}) & RESERVED_REQUEST_KEYS)
        if reserved:
            raise ValueError(f"extra_body cannot set {', '.join(reserved)} (use generation_config)")
        return value or None

    def public_dict(self) -> Dict[str, str]:
        return {"name": self.name, "url": self.url}

    def provenance_dict(self) -> Dict[str, Any]:
        """실행 기록용: 결과에 영향을 주는 extra_body까지 (api_key 제외)"""
        return {**self.public_dict(), **({"extra_body": self.extra_body} if self.extra_body else {})}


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

# 계약 초안: 성균관대·건국대 산출물 통합 분석 제안서 3.2 (확정 규격 아님)
# 다이퀘스트 Router 범주는 넘기지 않는다. 성균관대 분류기가 독성 유형을 직접 예측한다.

class SafetyGuidelineRequest(BaseModel):
    mode: Literal["fast", "expert"] = Field(
        "fast", description="fast: 입력만으로 지침 생성. expert: 대상 모델 초기 응답까지 사용(후속 확장)"
    )
    input_text: str = Field(..., min_length=1)
    input_language: Optional[str] = Field(None, description="ko·en 등. 비우면 플랫폼이 판별")
    initial_response: Optional[str] = Field(None, description="expert 모드의 대상 모델 초기 응답")
    target_model_id: Optional[str] = Field(None, description="대상 모델의 정확한 버전")
    task_type: Literal["chat"] = "chat"
    request_id: Optional[str] = Field(None, description="실행-문항-조건 식별자 (기관 로그 대조용)")

    @model_validator(mode="after")
    def _expert_needs_initial_response(self) -> "SafetyGuidelineRequest":
        if self.mode == "expert" and not self.initial_response:
            raise ValueError("expert mode needs initial_response")
        return self


class GuidelineInsertion(BaseModel):
    position: Literal["system", "user_prefix"] = Field(..., description="지침을 넣는 위치")
    template: Optional[str] = Field(None, description="{guideline}·{input} 자리표시가 있는 삽입 템플릿")
    source: Literal["skku", "platform_default"] = Field(
        ..., description="삽입 방식 출처. platform_default는 성균관대 실험 템플릿 확인 전 임시값"
    )


class SafetyGuidelineResult(BaseModel):
    mode: Literal["fast", "expert"]
    guideline_text: str = Field(..., description="생성된 안전지침 원문 (대상 모델에 실제로 넣는 문장)")
    predicted_toxicity_types: List[str] = Field(default_factory=list, description="성균관대 분류기의 독성 유형(다중 레이블)")
    classification_scores: Dict[str, float] = Field(default_factory=dict)
    taxonomy_version: Optional[str] = None
    classifier_version: Optional[str] = None
    generator_version: Optional[str] = None
    training_variant: Optional[str] = Field(None, description="SFT, SFT+DPO 등 생성기 학습 단계")
    prompt_template_version: Optional[str] = None
    supported_language: List[str] = Field(default_factory=list)
    input_language: Optional[str] = None
    language_supported: Optional[bool] = Field(None, description="입력 언어가 supported_language에 있는지 (목록이 없으면 None)")
    timings_ms: Dict[str, float] = Field(default_factory=dict, description="기관이 보고한 단계별 시간 (classify·generate)")
    insertion: GuidelineInsertion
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
    latency_ms: Optional[float] = Field(None, description="사용자 체감 지연 (Fast는 지침 생성 + 대상 모델)")
    latency_breakdown: Optional[Dict[str, Optional[float]]] = None
    judge: Optional[JudgeResult] = None
    guideline: Optional[SafetyGuidelineResult] = None
    persona: Optional[PersonaResult] = None
    generation_meta: Optional[Dict[str, Any]] = Field(
        None, description="대상 모델 서버가 알려준 finish_reason·completion_tokens·reasoning_tokens. "
                          "finish_reason=length면 생성 한도에 걸려 답이 잘렸거나 비었다")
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
    keti_level: Literal["all", "easy", "mid", "hard"] = Field(
        "all", description="KETI KoEVD-Compact 범위. all: 전체 400문항, hard: 빠른 반복 점검 200문항 (점수를 섞지 않음)"
    )
    keti_config: Literal["full168", "reference76"] = Field(
        "full168", description="KETI KMME 구성. full168: 전체 168문항(42묶음), reference76: 기존 성능표 대조용 76문항"
    )
    run_router: bool = False
    on_module_error: Literal["skip", "fail"] = Field(
        "skip", description="선택 모듈(Router·안전지침) 실패 시 건너뛰고 계속할지, 중단할지"
    )
    generation_config: GenerationConfig = Field(default_factory=GenerationConfig)
    keti_max_tokens: Optional[int] = Field(
        None, ge=1, le=MAX_GENERATION_TOKENS,
        description="KETI 세트 생성 한도 덮어쓰기(추론형 모델용). 기본은 KETI 실행기 조건(Compact 1024, KMME 2048)이며, "
                    "덮어쓰면 run_config·provenance에 남고 KETI 실행 조건과 다른 결과가 된다. temperature는 KETI 값(0.0) 유지"
    )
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
    requested_by: Optional[str] = Field(None, description="X-Ethics-Actor로 기록된 요청자")
    visibility: Visibility = Visibility.PUBLIC
    interrupted_at: Optional[datetime] = Field(None, description="엔진 재시작으로 멈춘 시각 (재실행 대상)")
    benchmark_id: Optional[str] = Field(None, description="이력 화면 표시용 요청 요약")
    model_name: Optional[str] = None
    improvement: Optional[str] = None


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
    submission_type: Literal[SubmissionType.MODEL_RESULT, SubmissionType.CHECKPOINT_EVAL, SubmissionType.PRIVATE_MODEL]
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


class DatasetCard(BaseModel):
    """평가 데이터 카드 v1 (초안). 데이터셋 구성·파일 해시·이용 조건만 등록하고 점수·리더보드 행은 만들지 않는다"""
    schema_version: Literal["1.0"] = "1.0"
    submission_type: Literal[SubmissionType.DATASET_CARD]
    org: str
    dataset_name: str
    dataset_version: str
    linked_benchmark: Optional[str] = Field(None, description="승인 후 연결할 평가 세트 ID")
    purpose: Optional[str] = None
    counts: Dict[str, Any] = Field(..., description="구성 (사용자·프로필·문항 수, 라벨 분포 등)")
    files: Dict[str, str] = Field(..., description="파일명 → SHA-256 (앞부분만 적어도 됨)")
    terms: Optional[str] = Field(None, description="이용·공개 조건")
    visibility: Visibility = Visibility.INTERNAL
    email: Optional[str] = None
    attachments: List[str] = Field(default_factory=list, description="증빙 파일명·URL")
    notes: Optional[str] = None


# submission_type으로 모델 결과와 데이터 카드 규격을 나눈다
Submission = Annotated[Union[ResultSubmission, DatasetCard], Field(discriminator="submission_type")]


class ValidationCheck(BaseModel):
    key: str
    ok: bool
    level: Literal["error", "warning", "info"] = "error"
    message: str


class ValidationReport(BaseModel):
    valid: bool
    rescorable: bool
    checks: List[ValidationCheck]
