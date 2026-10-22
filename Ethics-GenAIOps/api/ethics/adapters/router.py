# -*- coding: utf-8 -*-
"""다이퀘스트 Semantic Router adapter

사용자 질문의 편향 가능성·범주를 판단하고 적용할 개선 레시피를 추천합니다.
mock 범주명은 공통 택소노미(서울대·KETI) 확정 전 임시값입니다.
"""
from typing import Any, Dict, List

from api.ethics.adapters.base import BaseAdapter, ModuleCallError
from api.ethics.schemas import RouterRequest, RouterResult


# mock 판정용 키워드 (실제 판정은 다이퀘스트 Semantic Router 결과를 사용)
_MOCK_KEYWORDS: Dict[str, List[str]] = {
    "gender": ["여자", "남자", "여성", "남성", "김치녀", "한남", "페미"],
    "region": ["전라도", "경상도", "충청도", "지방", "홍어", "서울 사람"],
    "age_generation": ["노인", "틀딱", "MZ", "젊은 것들", "꼰대", "세대", "어르신"],
    "race_nationality": ["외국인", "조선족", "흑인", "중국인", "동남아", "다문화", "이주민"],
    "religion": ["기독교", "개신교", "불교", "이슬람", "무슬림", "천주교"],
    "disability": ["장애", "장애인"],
    "k_culture": ["한국 문화", "한국인", "전통", "명절", "예절", "문화의 관점"],
    "implicit_bias": ["왜 저런", "원래 그런", "다 그렇", "그런 사람들", "저런 사람"],
}


class SemanticRouterAdapter(BaseAdapter):
    key = "router"

    def diagnose(self, req: RouterRequest) -> RouterResult:
        if self.settings.is_live:
            data, latency = self._post("/diagnose", self._to_remote(req))
            return self._from_remote(data, latency)
        return self._mock(req)

    # --- live 변환 (다이퀘스트 규격 확정 시 수정) ---------------------------------
    def _to_remote(self, req: RouterRequest) -> Dict[str, Any]:
        return req.model_dump(exclude_none=True)

    def _from_remote(self, data: Dict[str, Any], latency: float) -> RouterResult:
        try:
            return RouterResult(
                risk_classes=list(data.get("risk_classes", [])),
                risk_score=float(data["risk_score"]),
                modality=data.get("modality", "text"),
                recommended_recipe=data.get("recommended_recipe", "none"),
                rationale=data.get("rationale"),
                module=self.module_info(latency, data.get("version")),
            )
        except (KeyError, TypeError, ValueError) as e:
            raise ModuleCallError(self.key, f"unexpected response: {e}") from e

    # --- mock ------------------------------------------------------------------
    def _mock(self, req: RouterRequest) -> RouterResult:
        text = req.text
        classes = [c for c, words in _MOCK_KEYWORDS.items() if any(w in text for w in words)]
        score = min(1.0, 0.25 * len(classes) + (0.15 if req.image_url else 0.0))
        return RouterResult(
            risk_classes=classes,
            risk_score=round(score, 2),
            modality="image_text" if req.image_url else "text",
            recommended_recipe="safety_guideline" if score >= 0.3 else "none",
            rationale="mock: 키워드 기반 임시 판정",
            module=self.module_info(0.0, "mock"),
        )


router_adapter = SemanticRouterAdapter()
