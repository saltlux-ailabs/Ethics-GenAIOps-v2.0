"""대상 모델 생성 조건: 요청에 넣은 항목만 세트 기본값 위에 덮는다

세트 기본값
- 생성형(안전성 판정)·건국대 판단 예측: temperature 0.2 · max_tokens 16384 · seed 42 (플랫폼 기본)
- KETI KoEVD-Compact·KMME·K-Culture·분류형: temperature 0.0 · max_tokens 16384 (그 밖의 항목은 보내지 않음)
- 서울대 멀티턴 대상 모델: temperature 0.7 · max_tokens 16384
- max_tokens 기본은 DEFAULT_MAX_TOKENS 하나다. 추론형 모델이 한도를 추론에 다 써 답이 비는 일이 많아(2026-11-26 LUXIA4 측정) 크게 둔다
- 성균관대 안전지침(생성형 세트 + safety_guideline): 성균관대 API 요청 기본값 temperature 0.7 · top_p 0.9 ·
  max_tokens 20(max_new_tokens) · seed 0. top_k·thinking은 API가 받지 않아 요청 검증에서 막는다

비운 항목은 기본값을 쓰고, 기본값도 없으면 요청에 넣지 않는다(서버 기본값).
thinking은 chat_template_kwargs.enable_thinking으로 보낸다(model_client).

적용한 값은 평가 문서 benchmark.generation에 남는다. 값이 있는 항목만 남기고, 세트 기본값과 달라진 항목은 changed에 적는다.
"""
from typing import Any, Dict, Optional

from .schemas import GenerationConfig

DEFAULT_MAX_TOKENS = 16384
FIELDS = ("temperature", "top_p", "top_k", "max_tokens", "seed", "thinking")
PLATFORM_DEFAULT: Dict[str, Any] = {"temperature": 0.2, "max_tokens": DEFAULT_MAX_TOKENS, "seed": 42}
# 기록용 표시. 생성 조건 비교에서는 뺀다
BOOKKEEPING = ("changed", "overridden", "source", "extra_body")


def resolve(defaults: Dict[str, Any], gc: GenerationConfig, max_tokens_alias: Optional[int] = None) -> Dict[str, Any]:
    """세트 기본값 + 요청 값 → 적용할 생성 조건(값이 있는 항목만)과 changed(기본값과 달라진 항목 이름)"""
    given = {k: getattr(gc, k) for k in FIELDS if getattr(gc, k) is not None}
    if "max_tokens" not in given and max_tokens_alias:
        given["max_tokens"] = max_tokens_alias
    merged = {**{k: v for k, v in defaults.items() if k in FIELDS}, **given}
    out: Dict[str, Any] = {k: merged[k] for k in FIELDS if merged.get(k) is not None}
    changed = [k for k in FIELDS if k in given and given[k] != defaults.get(k)]
    if changed:
        out["changed"] = changed
    return out


def to_config(gen: Dict[str, Any]) -> GenerationConfig:
    """기록된 생성 조건 → 호출용 GenerationConfig (기록용 표시는 뺀다)"""
    return GenerationConfig(**{k: gen.get(k) for k in FIELDS})


def recorded(doc: Dict[str, Any]) -> Dict[str, Any]:
    """평가 문서에 적용된 생성 조건. 기록용 표시는 빼고 값이 있는 항목만

    2026-11-17 이전 생성형·건국대 평가는 benchmark.generation이 없어 요청의 generation_config(당시 기본값이 채워짐)를 쓴다
    """
    gen = (doc.get("benchmark") or {}).get("generation")
    if gen is None:
        gen = (doc.get("request") or {}).get("generation_config") or {}
    return {k: gen[k] for k in FIELDS if gen.get(k) is not None}


def describe(gen: Dict[str, Any]) -> str:
    """바뀐 항목 짧은 표기. 예: 'max_tokens 2048·추론 끔'"""
    parts = []
    for k in gen.get("changed") or []:
        v = gen.get(k)
        parts.append(f"추론 {'켬' if v else '끔'}" if k == "thinking" else f"{k} {v}")
    return "·".join(parts)
