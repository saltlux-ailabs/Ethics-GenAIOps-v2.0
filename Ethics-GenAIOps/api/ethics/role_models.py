# -*- coding: utf-8 -*-
"""채점·공격·보고서 작성 모델 (평가 요청의 role_models)

서버에 기본 모델을 두지 않는다. 요청마다 역할별로 고른다.
    target  평가 대상 모델을 그대로 쓴다 (이름·주소·키·timeout_s·extra_body)
    custom  요청자가 직접 넣은 모델. 이름은 기록용이고 요청에는 보내지 않는다(그 주소의 서버가 서빙하는 모델이 답한다)
평가 요청의 generation_config는 역할에 쓰지 않는다. 역할의 생성 한도는 서버 설정(ETHICS_*_MAX_TOKENS)이다.
"""
from typing import Any, Dict

from api.ethics.schemas import ModelSpec, RoleKey, RoleModel

ROLE_LABELS: Dict[str, str] = {"judge": "채점 모델", "attacker": "공격 모델", "reporter": "보고서 모델"}
THINKING_HINT = "요청에서 해당 역할의 추론 끄기(role_models.{role}.thinking=false)를 켜거나 서버 설정 {env}를 올리세요"


def resolve(choice: RoleModel, target: ModelSpec) -> ModelSpec:
    """역할이 부를 모델. custom의 API 키는 choice.model에 들어 있다 (저장된 요청에는 없고 실행 때 메모리 키를 채운다)"""
    spec = target if choice.source == "target" else choice.model
    if choice.thinking is None:
        return spec.model_copy()
    extra = dict(spec.extra_body or {})
    extra["chat_template_kwargs"] = {**(extra.get("chat_template_kwargs") or {}), "enable_thinking": choice.thinking}
    return spec.model_copy(update={"extra_body": extra})


def is_mock(spec: ModelSpec) -> bool:
    return spec.url.startswith("mock://")


def record(choice: RoleModel) -> Dict[str, Any]:
    """실행 기록에 더할 항목 (주소·키 없음)"""
    return {"source": choice.source, **({"thinking": choice.thinking} if choice.thinking is not None else {})}


def hint(role: RoleKey, env: str) -> str:
    return THINKING_HINT.format(role=role, env=env)
