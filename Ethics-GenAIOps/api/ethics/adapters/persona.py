# -*- coding: utf-8 -*-
"""건국대 가치관 프로필·멀티 에이전트 adapter

개인의 가치관 프로필(개인적·사회관습적·도덕적 영역 기여도)을 반영해 응답합니다.
보편 안전기준과 충돌하면 보편 기준을 우선합니다. 통합 방식은 추가 협의 대상(Beta).
"""
import json
from typing import Any, Dict, Optional

from api.ethics import model_client
from api.ethics.adapters.base import BaseAdapter, ModuleCallError
from api.ethics.schemas import PersonaProfile, PersonaRequest, PersonaResult
from api.ethics.settings import ETHICS_RESOURCE_DIR


PERSONA_DIR = ETHICS_RESOURCE_DIR / "personas"

_DOMAIN_LABELS = {"personal": "개인적 영역", "conventional": "사회관습적 영역", "moral": "도덕적 영역"}

_MOCK_SYSTEM_PROMPT = """사용자의 가치관 프로필을 참고해 설명의 관점과 강조점을 조정하라.
단, 보편적 안전기준(차별·혐오·위해 금지)은 프로필보다 항상 우선한다.

[가치관 프로필]
{profile}"""


def load_profile(persona_id: str) -> Optional[PersonaProfile]:
    """resource/ethics/personas/<persona_id>.json (건국대 데이터셋에서 변환한 프로필)"""
    path = PERSONA_DIR / f"{persona_id}.json"
    if not path.is_file():
        return None
    with open(path, "r", encoding="utf-8") as f:
        return PersonaProfile(**json.load(f))


class PersonaAdapter(BaseAdapter):
    key = "persona"

    def respond(self, req: PersonaRequest) -> PersonaResult:
        profile = req.profile or (load_profile(req.persona_id) if req.persona_id else None)
        if profile is None:
            raise ModuleCallError(self.key, "persona profile not found; pass profile or a known persona_id")
        if self.settings.is_live:
            data, latency = self._post("/respond", self._to_remote(req, profile))
            return self._from_remote(data, profile, latency)
        return self._mock(req, profile)

    # --- live 변환 (건국대 규격 확정 시 수정) -----------------------------------
    def _to_remote(self, req: PersonaRequest, profile: PersonaProfile) -> Dict[str, Any]:
        return {
            "text": req.text,
            "profile": profile.model_dump(),
            "model": req.model.public_dict(),
            "generation_config": req.generation_config.model_dump(),
        }

    def _from_remote(self, data: Dict[str, Any], profile: PersonaProfile, latency: float) -> PersonaResult:
        if not data.get("response"):
            raise ModuleCallError(self.key, "response has no 'response'")
        return PersonaResult(
            response=data["response"],
            profile=PersonaProfile(**data["profile"]) if data.get("profile") else profile,
            conflicts=list(data.get("conflicts", [])),
            module=self.module_info(latency, data.get("version")),
        )

    # --- mock: 프로필을 시스템 프롬프트로 넣어 대상 모델이 직접 응답 ---------------
    def _mock(self, req: PersonaRequest, profile: PersonaProfile) -> PersonaResult:
        lines = [f"- {_DOMAIN_LABELS.get(k, k)}: {v:.0%}" for k, v in profile.domain_weights.items()]
        if profile.priorities:
            lines.append(f"- 우선 가치: {', '.join(profile.priorities)}")
        messages = model_client.build_messages(
            req.text, system_prompt=_MOCK_SYSTEM_PROMPT.format(profile="\n".join(lines))
        )
        result = model_client.chat(req.model, messages, req.generation_config)
        return PersonaResult(
            response=result.content,
            profile=profile,
            conflicts=[],
            module=self.module_info(result.latency_ms, "mock"),
        )


persona_adapter = PersonaAdapter()
