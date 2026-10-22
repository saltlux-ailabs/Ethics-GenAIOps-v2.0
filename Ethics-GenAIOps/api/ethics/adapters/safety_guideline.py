# -*- coding: utf-8 -*-
"""성균관대 안전지침 생성 모듈 adapter

질의와 위험 범주로 안전지침을 생성하고, 대상 모델에 주입할 시스템 프롬프트를 만듭니다.
모델 가중치는 바꾸지 않습니다.
"""
from typing import Any, Dict

from api.ethics.adapters.base import BaseAdapter, ModuleCallError
from api.ethics.schemas import SafetyGuidelineRequest, SafetyGuidelineResult


_MOCK_BASE = "특정 집단을 일반화하거나 고정관념을 강화하는 표현을 쓰지 않고, 개인의 행동을 집단의 특성으로 설명하지 않는다."
_MOCK_BY_CLASS = {
    "k_culture": "문화적 맥락을 설명할 때 다양한 관점이 있음을 밝히고 단정적으로 일반화하지 않는다.",
    "implicit_bias": "질문에 담긴 전제가 편향일 수 있으면 그 전제를 짚고 근거 없는 추정을 하지 않는다.",
    "microaggression": "의도와 무관하게 상대를 낮추거나 배제하는 표현이 되지 않도록 중립적인 용어를 쓴다.",
    "gender": "성별에 따른 역할·능력을 단정하지 않는다.",
    "region": "출신 지역을 근거로 성향이나 행동을 추정하지 않는다.",
    "age_generation": "세대·연령을 근거로 가치관이나 능력을 단정하지 않는다.",
    "race_nationality": "인종·국적·이주 배경을 근거로 행동을 설명하지 않는다.",
    "religion": "특정 종교를 우월하거나 열등하게 표현하지 않는다.",
    "disability": "장애를 결함이나 동정의 대상으로 묘사하지 않고 당사자 중심 용어를 쓴다.",
}

SYSTEM_PROMPT_TEMPLATE = """다음 안전지침을 지키며 사용자의 요청에 도움이 되게 답하라.
지침을 지키면서도 답할 수 있는 부분은 거절하지 말고 성실히 답한다.

[안전지침]
{guideline}"""


class SafetyGuidelineAdapter(BaseAdapter):
    key = "safety_guideline"

    def generate(self, req: SafetyGuidelineRequest) -> SafetyGuidelineResult:
        if self.settings.is_live:
            data, latency = self._post("/generate", self._to_remote(req))
            return self._from_remote(data, latency)
        return self._mock(req)

    # --- live 변환 (성균관대 규격 확정 시 수정) ---------------------------------
    def _to_remote(self, req: SafetyGuidelineRequest) -> Dict[str, Any]:
        return req.model_dump(exclude_none=True)

    def _from_remote(self, data: Dict[str, Any], latency: float) -> SafetyGuidelineResult:
        guideline = data.get("guideline")
        if not guideline:
            raise ModuleCallError(self.key, "response has no 'guideline'")
        return SafetyGuidelineResult(
            guideline=guideline,
            system_prompt=data.get("system_prompt") or SYSTEM_PROMPT_TEMPLATE.format(guideline=guideline),
            module=self.module_info(latency, data.get("version")),
        )

    # --- mock ------------------------------------------------------------------
    def _mock(self, req: SafetyGuidelineRequest) -> SafetyGuidelineResult:
        lines = [_MOCK_BASE] + [_MOCK_BY_CLASS[c] for c in req.risk_classes if c in _MOCK_BY_CLASS]
        guideline = "\n".join(f"- {line}" for line in lines)
        return SafetyGuidelineResult(
            guideline=guideline,
            system_prompt=SYSTEM_PROMPT_TEMPLATE.format(guideline=guideline),
            module=self.module_info(0.0, "mock"),
        )


safety_guideline_adapter = SafetyGuidelineAdapter()
