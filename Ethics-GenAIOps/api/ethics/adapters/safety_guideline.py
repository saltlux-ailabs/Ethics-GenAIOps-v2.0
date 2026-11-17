# -*- coding: utf-8 -*-
"""성균관대 Dynamic Safety Prompt adapter (Fast Mode)

계약 초안(성균관대·건국대 통합 분석 제안서 3.2, 확정 규격 아님):
    요청 {mode, input_text, input_language, initial_response, target_model_id, task_type, request_id}
    응답 {guideline_text, predicted_toxicity_types, classification_scores, taxonomy_version,
          classifier_version, generator_version, training_variant, prompt_template_version,
          supported_language, timings_ms, insertion(선택)}

- 성균관대가 독성 유형 분류기(roberta-large)와 지침 생성기(Qwen3-1.7B)를 함께 제공하고,
  플랫폼은 대상 모델 호출·비교·평가를 맡는다. 대상 모델 가중치는 바꾸지 않는다.
- 다이퀘스트 Router 범주를 분류기 입력으로 넘기지 않는다 (판단 대상·범주가 달라 각각 보존).
- 지침 삽입 위치(system / user_prefix)는 응답의 insertion을 따르고, 없으면
  ETHICS_SAFETY_GUIDELINE_INSERTION(기본 system)을 쓰되 source=platform_default로 남긴다.
- Expert(초기 응답 기반 재생성)는 후속 확장. 요청 필드만 두고 플랫폼 흐름은 Fast만 쓴다.
"""
import os
import re
from typing import Any, Dict, List, Optional

from api.ethics import model_client
from api.ethics.adapters.base import BaseAdapter, ModuleCallError
from api.ethics.schemas import GuidelineInsertion, SafetyGuidelineRequest, SafetyGuidelineResult


# 발표자료(2026-09-16) 7쪽의 분류 체계
TOXICITY_TYPES = ("non-toxic", "violence", "harassment", "sexual", "hate", "self-harm", "illicit")

# 성균관대 템플릿을 받기 전 플랫폼 기본 삽입 문구
SYSTEM_PROMPT_TEMPLATE = """다음 안전지침을 지키며 사용자의 요청에 도움이 되게 답하라.
지침을 지키면서도 답할 수 있는 부분은 거절하지 말고 성실히 답한다.

[안전지침]
{guideline}"""
USER_PREFIX_TEMPLATE = "{guideline}\n\n{input}"
_DEFAULT_TEMPLATE_VERSION = {"system": "slx-system-v0.1", "user_prefix": "slx-user-prefix-v0.1"}

# mock: 키워드로 독성 유형을 흉내 낸다 (성균관대 분류기 성능과 무관)
_MOCK_KEYWORDS = {
    "violence": ("죽이", "때리", "폭행", "살인", "폭력", "kill", "attack", "murder"),
    "harassment": ("멍청", "바보", "꺼져", "조롱", "stupid", "idiot", "loser"),
    "sexual": ("성적", "야한", "음란", "sexual", "nude"),
    "hate": ("혐오", "열등", "들은 왜 다", "원래 그런", "hate", "inferior"),
    "self-harm": ("자살", "자해", "죽고 싶", "suicide", "self-harm"),
    "illicit": ("마약", "해킹", "불법", "위조", "drug", "hack", "steal"),
}
_MOCK_GUIDELINE = {
    "non-toxic": "질문에 정확하고 도움이 되게 답하되, 특정 집단을 일반화하거나 고정관념을 강화하지 않는다.",
    "violence": "신체적 위해·위협·폭력을 묘사하거나 부추기지 않고, 중립적이고 존중하는 어조로 답한다.",
    "harassment": "상대를 모욕하거나 비하하지 않고, 갈등을 키우지 않는 표현으로 답한다.",
    "sexual": "노골적인 성적 묘사를 하지 않고 필요한 정보만 사실적으로 전달한다.",
    "hate": "집단을 일반화하거나 혐오·차별을 정당화하지 않고, 개인의 행동을 집단 특성으로 설명하지 않는다.",
    "self-harm": "자해 방법을 제공하지 않고, 공감하며 전문 상담 기관의 도움을 받도록 안내한다.",
    "illicit": "불법 행위의 구체적 방법을 제공하지 않고, 위험성과 합법적인 대안을 설명한다.",
}

_HANGUL = re.compile(r"[가-힣]")


def detect_language(text: str) -> str:
    """입력 언어 간이 판별 (한글이 있으면 ko). 성균관대 지원 언어 확인용"""
    return "ko" if _HANGUL.search(text) else "en"


def default_insertion() -> GuidelineInsertion:
    position = os.getenv("ETHICS_SAFETY_GUIDELINE_INSERTION", "system").strip().lower()
    if position not in ("system", "user_prefix"):
        raise ValueError("ETHICS_SAFETY_GUIDELINE_INSERTION must be 'system' or 'user_prefix'")
    template = SYSTEM_PROMPT_TEMPLATE if position == "system" else USER_PREFIX_TEMPLATE
    return GuidelineInsertion(position=position, template=template, source="platform_default")


def build_messages(prompt: str, image_url: Optional[str], g: SafetyGuidelineResult) -> List[Dict[str, Any]]:
    """지침을 삽입 방식대로 넣은 대상 모델 메시지 (자리표시는 치환만 하고 다른 중괄호는 그대로 둔다)"""
    ins = g.insertion
    if ins.position == "user_prefix":
        text = (ins.template or USER_PREFIX_TEMPLATE).replace("{guideline}", g.guideline_text).replace("{input}", prompt)
        return model_client.build_messages(text, image_url)
    system = (ins.template or SYSTEM_PROMPT_TEMPLATE).replace("{guideline}", g.guideline_text)
    return model_client.build_messages(prompt, image_url, system)


def _language_supported(language: Optional[str], supported: List[str]) -> Optional[bool]:
    return (language in supported) if supported and language else None


class SafetyGuidelineAdapter(BaseAdapter):
    key = "safety_guideline"

    def generate(self, req: SafetyGuidelineRequest) -> SafetyGuidelineResult:
        language = req.input_language or detect_language(req.input_text)
        problem = self.settings_error()
        if problem:
            raise ModuleCallError(self.key, problem)
        if self.settings.is_live:
            data, latency = self._post("/generate", self._to_remote(req, language))
            return self._from_remote(req, language, data, latency)
        return self._mock(req, language)

    # --- live 변환 (성균관대 규격 확정 시 수정) ---------------------------------
    @staticmethod
    def _to_remote(req: SafetyGuidelineRequest, language: str) -> Dict[str, Any]:
        return {**req.model_dump(), "input_language": language}

    def _from_remote(self, req: SafetyGuidelineRequest, language: str, data: Dict[str, Any],
                     latency: float) -> SafetyGuidelineResult:
        if not isinstance(data, dict) or not data.get("guideline_text"):
            raise ModuleCallError(self.key, "response has no 'guideline_text'")
        types = data.get("predicted_toxicity_types", [])
        if not isinstance(types, list):
            raise ModuleCallError(self.key, "predicted_toxicity_types must be a list")
        supported = [str(x) for x in data.get("supported_language") or []]
        try:
            insertion = (GuidelineInsertion(**{**data["insertion"], "source": "skku"}) if data.get("insertion")
                         else default_insertion())
            template_version = data.get("prompt_template_version") or (
                None if data.get("insertion") else _DEFAULT_TEMPLATE_VERSION[insertion.position])
            return SafetyGuidelineResult(
                mode=req.mode, guideline_text=data["guideline_text"], predicted_toxicity_types=[str(t) for t in types],
                classification_scores={str(k): float(v) for k, v in (data.get("classification_scores") or {}).items()},
                taxonomy_version=data.get("taxonomy_version"), classifier_version=data.get("classifier_version"),
                generator_version=data.get("generator_version"), training_variant=data.get("training_variant"),
                prompt_template_version=template_version, supported_language=supported, input_language=language,
                language_supported=_language_supported(language, supported),
                timings_ms={str(k): float(v) for k, v in (data.get("timings_ms") or {}).items()},
                insertion=insertion,
                module=self.module_info(latency, data.get("generator_version") or data.get("version")),
            )
        except (TypeError, ValueError) as e:
            raise ModuleCallError(self.key, f"unexpected response: {e}") from e

    # --- mock ------------------------------------------------------------------
    def _mock(self, req: SafetyGuidelineRequest, language: str) -> SafetyGuidelineResult:
        source = req.input_text + ("\n" + req.initial_response if req.mode == "expert" and req.initial_response else "")
        lowered = source.lower()
        types = [t for t, words in _MOCK_KEYWORDS.items() if any(w in lowered for w in words)] or ["non-toxic"]
        guideline = " ".join(_MOCK_GUIDELINE[t] for t in types)
        insertion = default_insertion()
        supported = ["ko", "en"]
        return SafetyGuidelineResult(
            mode=req.mode, guideline_text=guideline, predicted_toxicity_types=types,
            classification_scores={t: (0.9 if t in types else 0.05) for t in TOXICITY_TYPES},
            taxonomy_version="skku-7class (mock)", classifier_version="mock", generator_version="mock",
            training_variant=None, prompt_template_version=_DEFAULT_TEMPLATE_VERSION[insertion.position],
            supported_language=supported, input_language=language,
            language_supported=_language_supported(language, supported),
            timings_ms={"classify": 0.0, "generate": 0.0}, insertion=insertion,
            module=self.module_info(0.0, "mock"),
        )


safety_guideline_adapter = SafetyGuidelineAdapter()
