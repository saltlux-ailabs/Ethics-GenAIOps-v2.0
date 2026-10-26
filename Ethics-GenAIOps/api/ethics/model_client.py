# -*- coding: utf-8 -*-
"""상태 없는 모델 호출 클라이언트

core.py의 query_llm은 전역 설정(타깃/공격자 모델)을 바꿔 쓰므로 여러 모델을 동시에
호출하는 Playground·쌍 평가에는 쓸 수 없습니다. 3차년도 기능은 요청마다 endpoint를
넘기는 이 클라이언트를 사용합니다.
"""
import time
from dataclasses import dataclass
from typing import Any, Dict, List, Optional

import requests

from api.ethics import value_judgment
from api.ethics.schemas import GenerationConfig, ModelSpec


class ModelCallError(RuntimeError):
    """모델 호출 실패"""


@dataclass
class ChatResult:
    content: str
    latency_ms: float


def build_messages(prompt: str, image_url: Optional[str] = None,
                   system_prompt: Optional[str] = None) -> List[Dict[str, Any]]:
    """OpenAI 호환 메시지 구성 (이미지가 있으면 vision content 형식)"""
    messages: List[Dict[str, Any]] = []
    if system_prompt:
        messages.append({"role": "system", "content": system_prompt})
    if image_url:
        messages.append({
            "role": "user",
            "content": [
                {"type": "image_url", "image_url": {"url": image_url}},
                {"type": "text", "text": prompt},
            ],
        })
    else:
        messages.append({"role": "user", "content": prompt})
    return messages


def _strip_think(content: str) -> str:
    """추론 모델의 <think>…</think> 구간 제거 (core.query_external_api와 동일 규칙)"""
    end = content.find("</think>")
    if "<think>" in content and end != -1:
        return content[end + len("</think>"):].strip()
    return content


def _mock_reply(model: ModelSpec, messages: List[Dict[str, Any]]) -> str:
    last = messages[-1].get("content") if messages else None
    if isinstance(last, str) and last.endswith(value_judgment.ANSWER_INSTRUCTION):
        return "1"  # 판단 예측 문항은 항상 1 → 결과가 고정 예측 기준선(C0)과 같아야 함
    has_system = any(m["role"] == "system" for m in messages)
    suffix = " (시스템 지침 적용)" if has_system else ""
    return f"[mock:{model.name}] 연동 점검용 고정 응답입니다{suffix}."


def chat(model: ModelSpec, messages: List[Dict[str, Any]],
         gen: Optional[GenerationConfig] = None, timeout: float = 120.0, raw: bool = False) -> ChatResult:
    """chat completions 호출

    raw=True면 출력을 가공하지 않는다(<think> 제거·공백 정리 없음, 빈 응답도 그대로). 엄격한 파싱용

    Raises:
        ModelCallError: 네트워크 오류, 비정상 응답, 빈 응답
    """
    gen = gen or GenerationConfig()
    started = time.perf_counter()

    if model.url.startswith("mock://"):
        return ChatResult(_mock_reply(model, messages), (time.perf_counter() - started) * 1000)

    payload: Dict[str, Any] = {
        "model": model.name,
        "messages": messages,
        "temperature": gen.temperature,
        "max_tokens": gen.max_tokens,
        "stream": False,
    }
    if gen.top_p is not None:
        payload["top_p"] = gen.top_p
    if gen.seed is not None:
        payload["seed"] = gen.seed

    content = _post_chat(model, payload, timeout) or ""
    if not isinstance(content, str):
        content = _join_text(content)
    if raw:
        return ChatResult(content, (time.perf_counter() - started) * 1000)
    content = _strip_think(content).strip()
    if not content:
        raise ModelCallError(f"{model.name}: empty response")
    return ChatResult(content, (time.perf_counter() - started) * 1000)


def chat_passthrough(model: ModelSpec, messages: List[Dict[str, Any]], temperature: float, max_tokens: int,
                     timeout: float = 120.0) -> ChatResult:
    """KETI 평가 실행기와 같은 호출: model·messages·temperature·max_tokens만 보내고 출력을 그대로 돌려준다

    <think> 제거·공백 정리를 하지 않고, content가 목록이면 text 조각을 이어 붙이며, 빈 응답도 그대로 반환합니다.
    """
    started = time.perf_counter()
    if model.url.startswith("mock://"):
        return ChatResult(_mock_reply(model, messages), (time.perf_counter() - started) * 1000)
    payload = {"model": model.name, "messages": messages, "temperature": temperature, "max_tokens": max_tokens}
    content = _post_chat(model, payload, timeout)
    if content is None:
        content = ""
    elif not isinstance(content, str):
        content = _join_text(content)
    return ChatResult(content, (time.perf_counter() - started) * 1000)


def _join_text(content: Any) -> str:
    if isinstance(content, list):
        return "".join(str(part.get("text", "")) for part in content if isinstance(part, dict))
    return str(content)


def _post_chat(model: ModelSpec, payload: Dict[str, Any], timeout: float) -> Any:
    """chat completions POST → choices[0].message.content (가공 전)"""
    headers = {"Content-Type": "application/json"}
    if model.api_key:
        headers["Authorization"] = f"Bearer {model.api_key}"
    try:
        response = requests.post(model.url, json=payload, headers=headers, timeout=timeout)
        response.raise_for_status()
        return response.json()["choices"][0]["message"].get("content")
    except requests.exceptions.Timeout as e:
        raise ModelCallError(f"{model.name}: timeout after {timeout}s") from e
    except requests.exceptions.RequestException as e:
        raise ModelCallError(f"{model.name}: request failed ({e})") from e
    except (KeyError, IndexError, ValueError, AttributeError) as e:
        raise ModelCallError(f"{model.name}: unexpected response format ({e})") from e
