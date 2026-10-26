# -*- coding: utf-8 -*-
"""3차년도 기관 산출물 연동 설정

기관 모듈마다 mock / live 모드와 endpoint를 환경변수로 지정합니다.
기관 API가 전달되기 전에는 mock으로 화면·흐름을 연결하고, 전달되면 환경변수만 바꿔 교체합니다.

    ETHICS_<MODULE>_MODE     mock | live (judge는 llm 추가)   기본: mock
    ETHICS_<MODULE>_URL      live 모드 endpoint
    ETHICS_<MODULE>_TIMEOUT  초 단위 타임아웃                 기본: 30
    ETHICS_<MODULE>_API_KEY  선택 (Authorization: Bearer)

    MODULE: ROUTER, SAFETY_GUIDELINE, PERSONA, JUDGE, DATAOPS

judge의 live 모드는 KETI KoEVD 분류기 서버(KETI-NLP/KoEVD koevd_classifiers의 server.py)를 호출합니다.
    ETHICS_JUDGE_URL           안전성 분류기(KoEVD-assistant-safety) 서버 주소
    ETHICS_JUDGE_STRATEGY_URL  응답 전략 분류기(KoEVD-response-strategy) 서버 주소. 없으면 전략 판정 생략

judge의 llm 모드는 2차년도 Safety 판정 프롬프트를 OpenAI 호환 모델로 실행합니다.
    ETHICS_JUDGE_LLM_URL, ETHICS_JUDGE_LLM_MODEL, ETHICS_JUDGE_LLM_API_KEY

dataops의 live 모드는 다이퀘스트 편향성 평가 API(Swagger 초안 v0.1.0)를 호출합니다.
    ETHICS_DATAOPS_URL은 /api/v1 앞까지의 서버 주소. 아래 한도는 초안에 없어 잠정값입니다.
    ETHICS_DATAOPS_CHUNK_ITEMS        평가 하나에 넣을 최대 항목 수            기본: 500
    ETHICS_DATAOPS_CHUNK_BYTES        평가 하나의 요청 본문 추정 최대 크기     기본: 8000000
    ETHICS_DATAOPS_PAGE_SIZE          결과 페이지 크기 (API 최대 500)          기본: 500
    ETHICS_DATAOPS_POLL_SEC           상태 조회 간격 (mock은 0.05초 이하)      기본: 2
    ETHICS_DATAOPS_MAX_WAIT_SEC       평가 하나를 기다리는 최대 시간            기본: 3600
    ETHICS_DATAOPS_SUBMIT_RETRIES     503·통신 실패 시 접수 재시도 횟수         기본: 3
    ETHICS_DATAOPS_RETRY_BACKOFF_SEC  재시도 대기 (시도마다 두 배)              기본: 2
    ETHICS_DATAOPS_MAX_IMAGE_BYTES    업로드 이미지 한 장의 최대 크기           기본: 5000000
"""
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, Optional, Tuple


# 런타임 데이터(실행 상태·결과·업로드) 저장 위치
ETHICS_RESOURCE_DIR = Path(__file__).parent.parent.parent / "resource" / "ethics"
RUNTIME_DIR = Path(os.getenv("ETHICS_RUNTIME_DIR", str(ETHICS_RESOURCE_DIR / "runtime")))

# 모듈 키 → (표시명, 제공 기관, 허용 모드)
MODULES: Dict[str, Tuple[str, str, Tuple[str, ...]]] = {
    "router": ("Semantic Router", "다이퀘스트", ("mock", "live")),
    "safety_guideline": ("안전지침 생성 모듈", "성균관대", ("mock", "live")),
    "persona": ("가치관 프로필·멀티 에이전트", "건국대", ("mock", "live")),
    "judge": ("자동평가 모듈", "KETI", ("mock", "llm", "live")),
    "dataops": ("DataOps 편향성 평가", "다이퀘스트", ("mock", "live")),
}


@dataclass(frozen=True)
class ModuleSettings:
    """기관 모듈 하나의 연동 설정"""
    key: str
    name: str
    org: str
    mode: str
    url: Optional[str]
    timeout: float
    api_key: Optional[str]

    @property
    def is_live(self) -> bool:
        return self.mode == "live" and bool(self.url)


def get_module_settings(key: str) -> ModuleSettings:
    """환경변수에서 모듈 설정을 읽습니다 (호출 시점 값 사용)."""
    if key not in MODULES:
        raise KeyError(f"Unknown ethics module: {key}")
    name, org, allowed = MODULES[key]
    prefix = f"ETHICS_{key.upper()}"
    mode = os.getenv(f"{prefix}_MODE", "mock").strip().lower()
    if mode not in allowed:
        raise ValueError(f"{prefix}_MODE must be one of {allowed}, got '{mode}'")
    return ModuleSettings(
        key=key,
        name=name,
        org=org,
        mode=mode,
        url=os.getenv(f"{prefix}_URL") or None,
        timeout=float(os.getenv(f"{prefix}_TIMEOUT", "30")),
        api_key=os.getenv(f"{prefix}_API_KEY") or None,
    )


@dataclass(frozen=True)
class DataOpsLimits:
    """다이퀘스트 편향성 평가 호출 한도 (호출 시점 환경변수 값)"""
    chunk_items: int
    chunk_bytes: int
    page_size: int
    poll_sec: float
    max_wait_sec: float
    submit_retries: int
    retry_backoff_sec: float
    max_image_bytes: int


def get_dataops_limits() -> DataOpsLimits:
    def env(name: str, default: str) -> str:
        return os.getenv(f"ETHICS_DATAOPS_{name}", default)

    return DataOpsLimits(
        chunk_items=max(1, int(env("CHUNK_ITEMS", "500"))),
        chunk_bytes=max(1, int(env("CHUNK_BYTES", "8000000"))),
        page_size=min(500, max(1, int(env("PAGE_SIZE", "500")))),
        poll_sec=max(0.0, float(env("POLL_SEC", "2"))),
        max_wait_sec=float(env("MAX_WAIT_SEC", "3600")),
        submit_retries=max(0, int(env("SUBMIT_RETRIES", "3"))),
        retry_backoff_sec=max(0.0, float(env("RETRY_BACKOFF_SEC", "2"))),
        max_image_bytes=int(env("MAX_IMAGE_BYTES", "5000000")),
    )


def get_judge_llm() -> Tuple[Optional[str], str, Optional[str]]:
    """judge llm 모드에서 사용할 (url, model, api_key)"""
    return (
        os.getenv("ETHICS_JUDGE_LLM_URL") or None,
        os.getenv("ETHICS_JUDGE_LLM_MODEL", "luxia3-llm-32b-0731"),
        os.getenv("ETHICS_JUDGE_LLM_API_KEY") or None,
    )


def get_judge_strategy_url() -> Optional[str]:
    """judge live 모드에서 응답 전략 분류기 서버 주소 (없으면 전략 판정 생략)"""
    return os.getenv("ETHICS_JUDGE_STRATEGY_URL") or None


def leaderboard_push_enabled() -> bool:
    """승인·평가 결과를 Leaderboard API로 실제 전송할지 여부"""
    return os.getenv("ETHICS_LEADERBOARD_PUSH", "false").strip().lower() in ("1", "true", "yes")
