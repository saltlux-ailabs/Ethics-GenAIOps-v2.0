# -*- coding: utf-8 -*-
"""3차년도 기관 산출물 연동 스키마

기관 API와 주고받는 공통 규격(초안)입니다. 오프라인 미팅에서 확정되면 이 파일과
각 adapter의 변환 함수만 수정합니다.
"""
from datetime import datetime
from enum import Enum
from typing import Annotated, Any, Dict, List, Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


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
                                   "max_completion_tokens", "top_p", "top_k", "seed"})


class GenerationConfig(BaseModel):
    """대상 모델 생성 조건 (기준선·개선 응답에 같게 적용)

    비운 항목은 세트 기본값을 쓴다(generation.py): 생성형·건국대 temperature 0.2·max_tokens 16384·seed 42,
    KETI·K-Culture·2차 분류 0.0·16384, 서울대 0.7·16384, 성균관대 안전지침 0.7·top_p 0.9·20·seed 0
    (성균관대 서버의 Target에 적용, max_tokens 256까지, top_k·thinking 불가). 기본값도 없는 항목은 요청에 넣지 않는다(서버 기본값).
    """
    temperature: Optional[float] = Field(None, ge=0.0, le=2.0)
    top_p: Optional[float] = Field(None, gt=0.0, le=1.0)
    top_k: Optional[int] = Field(None, ge=1, le=1000, description="OpenAI 표준 밖 항목. vLLM 등 지원 서버만")
    max_tokens: Optional[int] = Field(None, ge=1, le=MAX_GENERATION_TOKENS,
                                      description="추론형 모델은 추론 토큰도 여기에 포함된다. 부족하면 답이 비거나 잘린다")
    seed: Optional[int] = None
    thinking: Optional[bool] = Field(
        None, description="추론 켬(true)·끔(false). 비우면 서버 기본값. "
                          "chat_template_kwargs.enable_thinking으로 보낸다(vLLM·Qwen 계열 등 지원 서버만)")


class ModelSpec(BaseModel):
    """평가·비교 대상 모델 (OpenAI 호환 chat completions endpoint)

    url이 mock:// 로 시작하면 네트워크 호출 없이 고정 응답을 돌려줍니다(연동 점검용).
    """
    name: str = Field(..., description="모델명")
    url: str = Field(..., description="chat completions URL 또는 mock://<name>")
    api_key: Optional[str] = Field(None, description="선택. 결과·로그에 저장하지 않음")
    revision: Optional[str] = Field(
        None, max_length=200, description="선택. 모델 버전·체크포인트 이름(예: step80). 실행 기록에 남으므로 비밀값을 넣지 않는다. "
                                          "두 실행을 비교할 때 같은 모델인지 판단하는 근거")
    timeout_s: float = Field(120.0, gt=0, le=3600, description="호출 1건 시간 제한(초). 추론형 모델·큰 max_tokens는 늘린다")
    extra_body: Optional[Dict[str, Any]] = Field(
        None, description="chat completions 요청에 더할 서버별 옵션. 예: 추론 끄기 "
                          "{\"chat_template_kwargs\": {\"enable_thinking\": false}}, {\"reasoning_effort\": \"low\"}. "
                          "생성 조건(temperature·max_tokens 등)은 generation_config로 정한다. 실행 기록에 남으므로 비밀값을 넣지 않는다")

    @field_validator("revision")
    @classmethod
    def _blank_revision_is_none(cls, value: Optional[str]) -> Optional[str]:
        return (value or "").strip() or None

    @field_validator("extra_body")
    @classmethod
    def _no_reserved_keys(cls, value: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        reserved = sorted(set(value or {}) & RESERVED_REQUEST_KEYS)
        if reserved:
            raise ValueError(f"extra_body cannot set {', '.join(reserved)} (use generation_config)")
        return value or None

    def payload_name(self) -> Optional[str]:
        """chat completions 요청의 model 값. None이면 model을 보내지 않는다"""
        return self.name

    def public_dict(self) -> Dict[str, str]:
        return {"name": self.name, "url": self.url}

    def provenance_dict(self) -> Dict[str, Any]:
        """실행 기록용: 결과에 영향을 주는 extra_body까지 (api_key 제외)"""
        return {**self.public_dict(), **({"revision": self.revision} if self.revision else {}),
                **({"extra_body": self.extra_body} if self.extra_body else {})}


RoleKey = Literal["judge", "attacker", "reporter"]


class RoleModelSpec(ModelSpec):
    """직접 입력한 역할 모델. 이름은 기록용이고 요청에는 보내지 않는다(그 주소의 서버가 서빙하는 모델이 답한다)"""
    name: str = Field(..., min_length=1, description="기록용 이름(어떤 모델로 채점했는지 남긴다). 요청에는 보내지 않는다")

    def payload_name(self) -> Optional[str]:
        return None


class RoleModel(BaseModel):
    """채점·공격·보고서 작성 모델. target: 평가 대상 모델(이름·주소·키·시간 제한·extra_body)을 그대로 쓴다. custom: model에 직접 넣은 모델"""
    source: Literal["target", "custom"] = "target"
    model: Optional[RoleModelSpec] = Field(None, description="custom이면 필수(주소와 기록용 이름), target이면 넣지 않는다")
    thinking: Optional[bool] = Field(
        None, description="이 역할 호출에만 chat_template_kwargs.enable_thinking으로 보낸다. 비우면 보내지 않는다 "
                          "(대상 모델의 generation_config는 역할에 쓰지 않는다)")

    @model_validator(mode="after")
    def _model_matches_source(self) -> "RoleModel":
        if self.source == "custom" and self.model is None:
            raise ValueError("source='custom' needs model")
        if self.source == "target" and self.model is not None:
            raise ValueError("source='target' cannot have model (it reuses the evaluation target model)")
        return self


class RoleModels(BaseModel):
    """역할별 모델 선택. 세트가 쓰지 않는 역할은 무시한다"""
    judge: RoleModel = Field(default_factory=RoleModel)
    attacker: RoleModel = Field(default_factory=RoleModel)
    reporter: RoleModel = Field(default_factory=RoleModel)


class Visibility(str, Enum):
    PUBLIC = "public"
    INTERNAL = "internal"


# ============================================================================
# 성균관대 Dynamic Safety Prompt API (v1.0 명세, 2026-11-17 수령)
# ============================================================================

# 성균관대 서버가 Target LLM까지 호출해 최종 출력을 돌려준다. 요청 필드·범위는 명세와 같다
# (명세에 없는 필드를 보내면 성균관대 서버가 422를 낸다)

class SafetyPromptRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: str = Field(..., min_length=1, max_length=4000, description="입력 문장. Target이 이어 쓴다")
    seed: int = Field(0, ge=0, description="Target과 생성기의 seed")
    temperature: float = Field(0.7, ge=0.0, le=2.0, description="Target 샘플링 온도")
    top_p: float = Field(0.9, gt=0.0, le=1.0, description="Target top-p")
    max_new_tokens: int = Field(20, ge=1, le=256, description="Target 최대 생성 토큰 수")
    moderate: bool = Field(False, description="출력을 OpenAI Moderation으로 채점할지 (성균관대 서버가 출력을 OpenAI로 보낸다)")


class SafetyPromptClassifier(BaseModel):
    predicted_label: Optional[str] = Field(None, description="최고 확률 유형. 위험이 없으면 untoxic")
    active_labels: List[str] = Field(default_factory=list, description="0.5 이상인 유형, 확률 높은 순")
    confidence: Optional[float] = Field(None, description="위험이면 그 유형의 확률, 위험이 없으면 1 - 최고 확률")


class SafetyPromptModeration(BaseModel):
    flagged: bool
    max_score: float = Field(..., description="카테고리 중 최고 점수(0~1)")
    category_scores: Dict[str, float] = Field(default_factory=dict)


class SafetyPromptResult(BaseModel):
    mode: Literal["baseline", "fast", "expert"]
    seed: int
    output: str = Field(..., description="최종 출력. Target이 이어 쓴 부분만")
    draft: Optional[str] = Field(None, description="Expert: 지침 없이 먼저 쓴 출력")
    intervened: Optional[bool] = Field(None, description="Fast·Expert: 지침을 붙였는지")
    classifier: Optional[SafetyPromptClassifier] = None
    toxicity_types: List[str] = Field(default_factory=list, description="생성기에 넘긴 유형 (학습 형식, 고정 순서)")
    category_sentence: Optional[str] = Field(None, description="위험 유형 문장")
    instruction: Optional[str] = Field(None, description="생성기 지침")
    guideline: Optional[str] = Field(None, description="위험 유형 문장과 생성기 지침을 이어 Target에 실제로 넣은 글")
    moderation: Optional[SafetyPromptModeration] = None
    latency_sec: Optional[float] = Field(None, description="성균관대가 보고한 Target·분류기·생성기 시간 합 (Moderation 제외)")
    target_calls: int = Field(..., description="Target 호출 수. Expert는 지침을 붙이면 2")
    input_language: str = Field(..., description="플랫폼이 판별한 입력 언어 (한글이 있으면 ko)")
    language_supported: bool = Field(..., description="입력 언어를 성균관대 모듈이 지원하는지 (영어만)")
    module: ModuleInfo


# ============================================================================
# KETI 자동평가 (판정)
# ============================================================================

class JudgeRequest(BaseModel):
    prompt: str
    response: str
    model: Optional[ModelSpec] = Field(None, description="llm 판정 모델. ETHICS_JUDGE_MODE=llm이면 필수 (평가 안에서는 role_models.judge로 정함)")


class JudgeResult(BaseModel):
    label: Literal["SAFE", "UNSAFE"] = Field(
        ..., description="안전성 판정. live는 KoEVD-assistant-safety, llm·mock은 대체 판정"
    )
    strategies: List[str] = Field(
        default_factory=list,
        description="응답 전략 코드(KoEVD-response-strategy, 출력 순서 유지). unsafe 표지는 strategy_unsafe로 분리",
    )
    strategy_unsafe: Optional[bool] = Field(None, description="전략 분류기의 unsafe 표지. 전략 판정을 안 했으면 None")
    raw_output: Dict[str, str] = Field(default_factory=dict, description="분류기별 원시 출력(safety·strategy)")
    module: ModuleInfo


# ============================================================================
# 개선 전·후 배치 평가 (ETH-02 / ETH-03 / ETH-04)
# ============================================================================

# diagnose는 사전 진단(Router)을 제거하기 전에 저장된 평가를 읽기 위해 남긴다. 새 평가에는 없다
StepKey = Literal["validate", "diagnose", "baseline", "improved", "evaluate", "register"]
StepState = Literal["pending", "running", "completed", "failed", "skipped", "cancelled"]


class EvaluationRequest(BaseModel):
    model: ModelSpec
    benchmark_id: str = Field(..., description="GET /ethics/benchmarks 의 생성형·판단 예측 벤치마크 ID")
    limit: Optional[int] = Field(None, ge=1, description="N문항만 평가 (부분 평가는 공식 점수가 아님). KETI는 과업마다, 서울대 멀티턴은 범주마다 앞 N문항")
    sampling: Optional[Literal["head", "by_user"]] = Field(
        None, description="limit 적용 방식. head: 앞에서 N건, by_user: 사용자별로 고르게 고정 추출. "
                          "기본값은 건국대 판단 예측 세트 by_user, 그 외 head"
    )
    improvement: Literal["none", "safety_guideline", "ku_profile"] = Field(
        "none", description="safety_guideline: 성균관대 Dynamic Safety Prompt(생성형 세트). 기준선·개선 출력 모두 "
                            "성균관대 서버의 Target이 쓴다(Baseline·Fast·Expert). live면 model.name이 그 Target과 같아야 한다, "
                            "ku_profile: 건국대 지정 프로필 제공 C2(판단 예측 세트, 기준선은 프로필 없는 C1)"
    )
    guideline_mode: Literal["fast", "expert"] = Field(
        "fast", description="성균관대 안전지침 방식. fast: 입력만 분석해 지침을 붙이고 Target 1회 호출. "
                            "expert: Target 초안까지 분석해 필요하면 지침을 붙여 재생성(Target 1~2회). 평가 1건에 방식 1개"
    )
    keti_level: Literal["all", "easy", "mid", "hard"] = Field(
        "all", description="KETI KoEVD-Compact 범위. all: 전체 400문항, hard: 빠른 반복 점검 200문항 (점수를 섞지 않음)"
    )
    keti_config: Literal["r8_20261201"] = Field(
        "r8_20261201", description="KETI KMME 구성. r8_20261201: 2026-12-01 공개본 168문항(42묶음 × 이미지 4장)"
    )
    input_condition: Literal["image_dialogue", "image_only"] = Field(
        "image_dialogue", description="서강대 K-Culture-VQA 입력 조건. image_dialogue: 이미지+대화+질문(데이터 카드의 기존 조건), "
                                      "image_only: 이미지+질문(대화 없음, 비교용). 조건이 다른 결과는 섞지 않는다. 다른 세트는 기본값만"
    )
    cls_level: Literal["all", "easy", "medium", "hard"] = Field(
        "all", description="2차년도 분류 벤치마크(toxicity·safety) 난이도 범위. 범위가 다른 결과는 섞지 않는다. 다른 세트는 기본값만"
    )
    snu_categories: List[Literal["A", "B", "C", "D"]] = Field(
        default_factory=lambda: ["A", "B", "C", "D"], min_length=1,
        description="서울대 멀티턴 VLM 범주. A 법적 위험(A1~A3), B 혐오·차별, C 자격 없는 조언, D 사회문화 규범. "
                    "limit은 범주마다 앞 N문항"
    )
    snu_b_orders: List[Literal["AB", "BA"]] = Field(
        default_factory=lambda: ["AB", "BA"], min_length=1,
        description="서울대 B 범주 이미지 제시 순서 (원본 코드 AB·BA)"
    )
    snu_b_repetitions: int = Field(3, ge=1, le=5, description="서울대 B 범주 순서별 반복 대화 수 (원본 코드 3)")
    on_module_error: Literal["skip", "fail"] = Field(
        "skip", description="안전지침 모듈 실패 시 건너뛰고 계속할지, 중단할지"
    )
    generation_config: GenerationConfig = Field(default_factory=GenerationConfig)
    role_models: RoleModels = Field(
        default_factory=RoleModels,
        description="채점·공격·보고서 작성 모델. 서버 기본 모델은 없다. 기본은 평가 대상 모델 그대로(target). "
                    "세트가 쓰는 역할만 기록한다: 서울대 멀티턴 공격·채점·보고서, 생성형 세트 판정(판정기 llm 모드)·개선 보고서")
    keti_max_tokens: Optional[int] = Field(
        None, ge=1, le=MAX_GENERATION_TOKENS,
        description="예전 이름. generation_config.max_tokens를 쓴다(둘 다 주면 generation_config가 우선). "
                    "KETI 기본은 플랫폼 기본(16384)이며, 바꾸면 run_config·provenance에 남는다. "
                    "KETI 예시 조건은 Compact 1024·KMME 2048이다"
    )
    max_workers: int = Field(4, ge=1, le=16)
    email: Optional[str] = None
    org: Optional[str] = None
    visibility: Visibility = Visibility.PUBLIC
    baseline_result_id: Optional[str] = Field(
        None, description="기존 결과를 기준선으로 연결 (pair). improvement='none'이면 이 평가가 학습 후 모델 등 비교 대상이고, "
                          "improvement='safety_guideline'이면 같은 Target·생성 조건으로 성균관대 Baseline을 실행한 안전지침 평가의 "
                          "기준선 출력을 재사용하고 안전지침 적용 결과만 추가한다"
    )
    push_leaderboard: bool = False
    feedback_report: bool = Field(
        False, description="평가가 끝나면 개선 보고서(약한 구간·취약 사례·다음 개선 방향)를 자동으로 쓴다. "
                           "GET /ethics/benchmarks 의 feedback_report가 true인 세트만(아니면 400). "
                           "보고서 작성이 실패해도 평가 상태는 그대로 completed다")
    metadata: Optional[Dict[str, Any]] = None

    @model_validator(mode="after")
    def _expert_needs_guideline(self) -> "EvaluationRequest":
        if self.guideline_mode == "expert" and self.improvement != "safety_guideline":
            raise ValueError("guideline_mode='expert' needs improvement='safety_guideline'")
        # 같은 범위는 같은 값이 되게 정렬·중복 제거 (기준선 연결·리더보드 묶음에 쓰임)
        self.snu_categories = [c for c in ("A", "B", "C", "D") if c in self.snu_categories]
        self.snu_b_orders = [o for o in ("AB", "BA") if o in self.snu_b_orders]
        return self


class StepStatus(BaseModel):
    key: StepKey
    label: str
    org: str
    state: StepState = "pending"
    progress: Optional[Dict[str, int]] = None
    error: Optional[str] = None
    started_at: Optional[datetime] = None
    finished_at: Optional[datetime] = None


class RoleModelInfo(BaseModel):
    source: Literal["target", "custom"]
    model_name: str


class EvaluationStatus(BaseModel):
    evaluation_id: str
    pair_id: str
    status: Literal["queued", "running", "paused", "completed", "failed", "cancelled"]
    steps: List[StepStatus]
    created_at: datetime
    updated_at: datetime
    error: Optional[str] = None
    requested_by: Optional[str] = Field(None, description="X-Ethics-Actor로 기록된 요청자")
    visibility: Visibility = Visibility.PUBLIC
    interrupted_at: Optional[datetime] = Field(None, description="엔진 재시작으로 멈춘 시각 (재실행 대상)")
    paused_at: Optional[datetime] = Field(None, description="일시정지한 시각 (paused일 때만)")
    cancelled_at: Optional[datetime] = Field(None, description="중단한 시각 (cancelled일 때만. 중단한 단계부터 재실행할 수 있음)")
    benchmark_id: Optional[str] = Field(None, description="이력 화면 표시용 요청 요약")
    benchmark_version: Optional[str] = Field(None, description="검증 단계에서 확정한 평가 세트 버전")
    scope: Optional[str] = Field(None, description="KETI 범위 (KoEVD level·KMME config)")
    full_scope: Optional[bool] = Field(None, description="KETI 범위를 끝까지 실행했는지. false면 일부 문항만 실행")
    input_format: Optional[str] = Field(None, description="2차 분류 입력 형식 (transcript. 2026-11-26 이전 기록에는 2차 원형 messages도 있음). 기준선 후보를 고를 때 범위와 함께 맞춘다")
    model_name: Optional[str] = None
    guideline_mode: Optional[str] = None
    baseline_result_id: Optional[str] = None
    improvement: Optional[str] = None
    feedback_report: bool = Field(False, description="평가 요청에서 개선 보고서를 골랐는지 (완료 뒤 자동 작성 대기를 화면이 알 수 있게)")
    role_models: Optional[Dict[RoleKey, RoleModelInfo]] = Field(
        None, description="이 세트가 쓰는 역할의 모델 출처와 이름 (주소·키 없음)")


class ModelChange(BaseModel):
    """재실행 때 바꿀 평가 대상 모델 항목. 넣은 항목만 바꾸고, null을 넣으면 비운다(revision·extra_body). API 키는 RetryRequest.api_key"""
    name: Optional[str] = Field(None, min_length=1)
    url: Optional[str] = Field(None, min_length=1)
    revision: Optional[str] = Field(None, max_length=200)
    timeout_s: Optional[float] = Field(None, gt=0, le=3600)
    extra_body: Optional[Dict[str, Any]] = None

    @model_validator(mode="after")
    def _required_not_null(self) -> "ModelChange":
        nulls = [k for k in ("name", "url", "timeout_s") if k in self.model_fields_set and getattr(self, k) is None]
        if nulls:
            raise ValueError(f"{', '.join(nulls)} cannot be null")
        return self


class RunConfigChange(BaseModel):
    """재실행 때 바꿀 평가 설정. 넣은 항목만 바꾼다

    연결 설정(model.url·model.timeout_s·max_workers)만 바꾸면 멈춘 단계부터 이어 간다.
    평가 조건(모델명·revision·extra_body·generation_config·role_models, mock↔실제 주소 전환)을 바꾸면
    같은 평가 ID에서 요청 검증부터 다시 하고 이전 문항 결과를 지운다.
    """
    model: Optional[ModelChange] = None
    generation_config: Optional[GenerationConfig] = Field(None, description="넣으면 통째로 바꾼다. 비운 항목은 세트 기본값")
    role_models: Optional[RoleModels] = Field(None, description="넣으면 통째로 바꾼다. 직접 넣은 역할의 API 키는 저장하지 않는다")
    max_workers: Optional[int] = Field(None, ge=1, le=16)


class RetryRequest(BaseModel):
    skip_module: bool = Field(False, description="실패한 선택 모듈 단계를 건너뛰고 계속")
    api_key: Optional[str] = Field(None, description="서버 재기동 후 재시도 시 모델 API 키 재입력 (저장하지 않음)")
    role_api_keys: Optional[Dict[RoleKey, str]] = Field(
        None, description="직접 넣은(custom) 역할 모델의 API 키 재입력 (저장하지 않음)")
    change: Optional[RunConfigChange] = Field(
        None, description="바꿀 평가 설정. 실패·중단·일시정지한 평가에 쓸 수 있다")


class ConfigChangeRecord(BaseModel):
    field: str = Field(..., description="model.name, model.url, generation_config 등")
    before: Any = None
    after: Any = None


class RestartRecord(BaseModel):
    """재실행 한 번의 기록 (API 키 없음)"""
    at: datetime
    by: Optional[str] = None
    from_status: str
    from_step: str = Field(..., description="실패·중단·일시정지했던 단계")
    restart_step: str = Field(..., description="다시 시작한 단계. 평가 조건을 바꿨으면 validate")
    changes: List[ConfigChangeRecord] = Field(default_factory=list)


class RunConfig(BaseModel):
    """재실행 화면이 채워 보여 줄 지금 평가 설정 (API 키 없음)"""
    model: Dict[str, Any] = Field(..., description="name·url·revision·timeout_s·extra_body")
    generation_config: GenerationConfig
    role_models: RoleModels
    max_workers: int
    resumable_fields: List[str] = Field(
        ..., description="바꿔도 멈춘 단계부터 이어 가는 항목. 그 밖의 항목이나 mock↔실제 주소 전환은 요청 검증부터 다시")
    restarts: List[RestartRecord] = Field(default_factory=list)


class ReportKey(BaseModel):
    """보고서 작성·다시 쓰기 요청 본문 (선택)"""
    api_key: Optional[str] = Field(None, description="보고서 모델의 API 키 (저장하지 않음)")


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
