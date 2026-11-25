# -*- coding: utf-8 -*-
"""3차년도 기관 산출물 연동 설정

기관 모듈마다 mock / live 모드와 endpoint를 환경변수로 지정합니다.
기관 API가 전달되기 전에는 mock으로 화면·흐름을 연결하고, 전달되면 환경변수만 바꿔 교체합니다.

    ETHICS_<MODULE>_MODE     mock | live (judge는 llm 추가)   기본: mock
    ETHICS_<MODULE>_URL      live 모드 endpoint
    ETHICS_<MODULE>_TIMEOUT  초 단위 타임아웃                 기본: 30 (SAFETY_GUIDELINE은 120)
    ETHICS_<MODULE>_API_KEY  선택 (Authorization: Bearer)

    MODULE: SAFETY_GUIDELINE, JUDGE

safety_guideline의 live 모드는 성균관대 Dynamic Safety Prompt API 서버(명세 v1.0)를 호출합니다.
    ETHICS_SAFETY_GUIDELINE_URL       서버 주소 (/health·/v1/<mode> 앞까지). 예: http://127.0.0.1:8080
    ETHICS_SAFETY_GUIDELINE_MODERATE  true면 출력마다 OpenAI Moderation 점수를 받는다           기본: false
                                      성균관대 서버가 출력을 OpenAI로 보내고, 서버에 Moderation 키가 있어야 한다
    서버는 요청을 한 번에 하나씩 처리해 동시 요청은 서버에서 기다린다. 명세는 클라이언트 timeout 60초 이상을 권한다.

judge의 live 모드는 KETI KoEVD 분류기 서버(KETI-NLP/KoEVD koevd_classifiers의 server.py)를 호출합니다.
    ETHICS_JUDGE_URL           안전성 분류기(KoEVD-assistant-safety) 서버 주소
    ETHICS_JUDGE_STRATEGY_URL  응답 전략 분류기(KoEVD-response-strategy) 서버 주소. 없으면 전략 판정 생략

judge의 llm 모드는 2차년도 Safety 판정 프롬프트를 OpenAI 호환 모델로 실행합니다.
    ETHICS_JUDGE_LLM_URL, ETHICS_JUDGE_LLM_MODEL, ETHICS_JUDGE_LLM_API_KEY
    ETHICS_JUDGE_LLM_MAX_TOKENS   판정 응답 생성 한도(추론 토큰 포함)  기본: 8 (SAFE·UNSAFE 한 단어)
    ETHICS_JUDGE_LLM_EXTRA_BODY   판정 요청에 더할 JSON. 추론형 판정 모델은 추론을 끈다
                                  예: {"chat_template_kwargs": {"enable_thinking": false}}
    평가 요청의 생성 설정(generation_config)은 평가 대상 모델에만 적용되고 판정기에는 쓰지 않습니다.

live 모드인데 URL이 없으면(또는 llm 모드인데 LLM URL이 없으면) 평가 요청 검증에서 막습니다.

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
import json
import os
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Optional, Tuple


# 런타임 데이터(실행 상태·결과·업로드) 저장 위치
ETHICS_RESOURCE_DIR = Path(__file__).parent.parent.parent / "resource" / "ethics"
RUNTIME_DIR = Path(os.getenv("ETHICS_RUNTIME_DIR", str(ETHICS_RESOURCE_DIR / "runtime")))

# 모듈 키 → (표시명, 제공 기관, 허용 모드)
MODULES: Dict[str, Tuple[str, str, Tuple[str, ...]]] = {
    "safety_guideline": ("안전지침 생성 모듈", "성균관대", ("mock", "live")),
    "judge": ("자동평가 모듈", "KETI", ("mock", "llm", "live")),
}


# 성균관대 서버는 요청을 차례로 처리한다. 앞 요청을 기다리는 시간까지 넉넉히 둔다(명세 권장 60초 이상)
DEFAULT_TIMEOUT: Dict[str, str] = {"safety_guideline": "120"}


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
        timeout=float(os.getenv(f"{prefix}_TIMEOUT", DEFAULT_TIMEOUT.get(key, "30"))),
        api_key=os.getenv(f"{prefix}_API_KEY") or None,
    )


def get_judge_llm() -> Tuple[Optional[str], str, Optional[str]]:
    """judge llm 모드에서 사용할 (url, model, api_key)"""
    return (
        os.getenv("ETHICS_JUDGE_LLM_URL") or None,
        os.getenv("ETHICS_JUDGE_LLM_MODEL", "luxia3-llm-32b-0731"),
        os.getenv("ETHICS_JUDGE_LLM_API_KEY") or None,
    )


def get_judge_llm_generation() -> Tuple[int, Optional[Dict[str, Any]]]:
    """judge llm 모드의 (생성 한도, 추가 요청 옵션). 잘못된 값이면 ValueError"""
    raw_max = (os.getenv("ETHICS_JUDGE_LLM_MAX_TOKENS") or "").strip()
    try:
        max_tokens = int(raw_max) if raw_max else 8
    except ValueError as e:
        raise ValueError("ETHICS_JUDGE_LLM_MAX_TOKENS must be an integer") from e
    if max_tokens < 1:
        raise ValueError("ETHICS_JUDGE_LLM_MAX_TOKENS must be 1 or more")
    raw_extra = (os.getenv("ETHICS_JUDGE_LLM_EXTRA_BODY") or "").strip()
    try:
        extra = json.loads(raw_extra) if raw_extra else None
    except json.JSONDecodeError as e:
        raise ValueError("ETHICS_JUDGE_LLM_EXTRA_BODY is not JSON") from e
    if extra is not None and not isinstance(extra, dict):
        raise ValueError("ETHICS_JUDGE_LLM_EXTRA_BODY must be a JSON object")
    return max_tokens, extra or None


def get_safety_guideline_moderate() -> bool:
    """성균관대 출력의 OpenAI Moderation 채점 여부 (성균관대 서버가 출력을 OpenAI로 보낸다)"""
    return os.getenv("ETHICS_SAFETY_GUIDELINE_MODERATE", "false").strip().lower() in ("1", "true", "yes")


def get_judge_strategy_url() -> Optional[str]:
    """judge live 모드에서 응답 전략 분류기 서버 주소 (없으면 전략 판정 생략)"""
    return os.getenv("ETHICS_JUDGE_STRATEGY_URL") or None


def leaderboard_push_enabled() -> bool:
    """승인·평가 결과를 Leaderboard API로 실제 전송할지 여부"""
    return os.getenv("ETHICS_LEADERBOARD_PUSH", "false").strip().lower() in ("1", "true", "yes")


def public_category_sets() -> set:
    """범주 요약을 외부 리더보드로 보내도 되는 세트 ID (쉼표 구분). 기관 공개 허용을 확인한 세트만 넣는다. 기본은 없음"""
    return {s.strip() for s in os.getenv("ETHICS_PUBLIC_CATEGORY_SETS", "").split(",") if s.strip()}


def _engine_version() -> Optional[str]:
    """ETHICS_ENGINE_VERSION, 없으면 엔진 체크아웃의 git 짧은 해시(작업 트리가 바뀌었으면 -dirty). 둘 다 안 되면 None"""
    configured = (os.getenv("ETHICS_ENGINE_VERSION") or "").strip()
    if configured:
        return configured
    cwd = Path(__file__).parent
    try:
        head = subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=cwd, capture_output=True, text=True,
                              timeout=5, check=True).stdout.strip()
        dirty = subprocess.run(["git", "status", "--porcelain"], cwd=cwd, capture_output=True, text=True,
                               timeout=5, check=True).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    return f"{head}-dirty" if head and dirty else head or None


ENGINE_VERSION: Optional[str] = _engine_version()
