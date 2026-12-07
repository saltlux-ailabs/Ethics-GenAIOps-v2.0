# -*- coding: utf-8 -*-
"""상태 없는 모델 호출 클라이언트

core.py의 query_llm은 전역 설정(타깃/공격자 모델)을 바꿔 쓰므로 여러 모델을 동시에
호출하는 쌍 평가에는 쓸 수 없습니다. 3차년도 기능은 요청마다 endpoint를
넘기는 이 클라이언트를 사용합니다.

추론형 모델: 추론 토큰도 max_tokens에 들어가므로 한도가 작으면 답이 비거나 잘린다. 서버가 알려준
finish_reason·토큰 수를 ChatResult.meta()로 남기고, 한도 때문에 빈 답이면 원인을 오류 메시지에 적는다.
ModelSpec.extra_body(예: 추론 끄기)는 요청에 그대로 더하고, 시간 제한은 ModelSpec.timeout_s를 쓴다.

리다이렉트는 따라가지 않는다. 콘솔이 허용 목록(MODEL_URL_ALLOWLIST)으로 검사한 주소와 실제 호출 주소가 달라지면 안 된다.

HTTP 오류는 '{모델명}: HTTP {코드} ({서버 오류 문구})'로 남긴다. 모델 이름이 틀리면 vLLM은 404와
'The model `X` does not exist. Valid aliases: …'를 준다. 문구의 주소는 지운다(오류는 실행 기록에 남는다).
"""
import re
import time
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple

import requests

from api.ethics import value_judgment
from api.ethics.schemas import GenerationConfig, ModelSpec


class ModelCallError(RuntimeError):
    """모델 호출 실패. 응답은 왔지만 쓸 수 없을 때(빈 답)는 meta에 finish_reason·토큰 수"""

    def __init__(self, message: str, meta: Optional[Dict[str, Any]] = None):
        super().__init__(message)
        self.meta: Dict[str, Any] = meta or {}


@dataclass
class ChatResult:
    content: str
    latency_ms: float
    finish_reason: Optional[str] = None
    completion_tokens: Optional[int] = None
    reasoning_tokens: Optional[int] = None
    response_model: Optional[str] = None       # 응답 본문의 model (서버가 실제로 답한 모델. 요청한 이름과 다를 수 있다)
    system_fingerprint: Optional[str] = None   # 응답 본문의 system_fingerprint (서버가 주는 경우만)

    def meta(self) -> Dict[str, Any]:
        """실행 기록용 생성 정보 (서버가 준 값만)"""
        fields = {"finish_reason": self.finish_reason, "completion_tokens": self.completion_tokens,
                  "reasoning_tokens": self.reasoning_tokens, "response_model": self.response_model,
                  "system_fingerprint": self.system_fingerprint}
        return {k: v for k, v in fields.items() if v is not None}


@dataclass
class _Reply:
    content: Any
    finish_reason: Optional[str]
    completion_tokens: Optional[int]
    reasoning_tokens: Optional[int]
    response_model: Optional[str] = None
    system_fingerprint: Optional[str] = None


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


def strip_think(content: str) -> str:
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
         gen: Optional[GenerationConfig] = None, timeout: Optional[float] = None, raw: bool = False,
         empty_hint: Optional[str] = None) -> ChatResult:
    """chat completions 호출

    raw=True면 출력을 가공하지 않는다(<think> 제거·공백 정리 없음, 빈 응답도 그대로). 엄격한 파싱용
    timeout을 주지 않으면 model.timeout_s. gen에서 값이 없는 항목은 요청에 넣지 않는다(서버 기본값)
    empty_hint: 빈 응답 오류에 붙일 설정 안내(판정기처럼 평가 요청 밖에서 한도를 정하는 호출용)

    Raises:
        ModelCallError: 네트워크 오류, 비정상 응답, 빈 응답
    """
    gen = gen or GenerationConfig()
    started = time.perf_counter()

    if model.url.startswith("mock://"):
        return ChatResult(_mock_reply(model, messages), (time.perf_counter() - started) * 1000)

    payload: Dict[str, Any] = {**(model.extra_body or {}), **_model_field(model), "messages": messages, "stream": False}
    apply_generation(payload, gen)

    reply = _post_chat(model, payload, timeout or model.timeout_s)
    content = reply.content or ""
    if not isinstance(content, str):
        content = _join_text(content)
    if not raw:
        content = strip_think(content).strip()
        if not content:
            raise ModelCallError(_empty_message(model, reply, gen.max_tokens, empty_hint), _result(content, started, reply).meta())
    return _result(content, started, reply)


def apply_generation(payload: Dict[str, Any], gen: GenerationConfig) -> Dict[str, Any]:
    """값이 있는 생성 조건만 요청에 넣는다. thinking은 chat_template_kwargs.enable_thinking (extra_body의 같은 값보다 우선)"""
    for key in ("temperature", "top_p", "top_k", "max_tokens", "seed"):
        value = getattr(gen, key)
        if value is not None:
            payload[key] = value
    if gen.thinking is not None:
        payload["chat_template_kwargs"] = {**(payload.get("chat_template_kwargs") or {}), "enable_thinking": gen.thinking}
    return payload


def chat_passthrough(model: ModelSpec, messages: List[Dict[str, Any]], temperature: Optional[float], max_tokens: int,
                     timeout: Optional[float] = None, options: Optional[GenerationConfig] = None) -> ChatResult:
    """KETI 평가 실행기와 같은 호출: model·messages·temperature·max_tokens만 보내고 출력을 그대로 돌려준다

    <think> 제거·공백 정리를 하지 않고, content가 목록이면 text 조각을 이어 붙이며, 빈 응답도 그대로 반환합니다.
    model.extra_body가 있으면 요청에 더한다(세트 기본값과 달라지므로 호출하는 쪽이 run_config에 남김).
    temperature가 None이면 요청에 넣지 않는다(서버 기본값. 서울대 B·D 공격자 원본 설정).
    options: 사용자가 정한 top_p·top_k·seed·thinking (값이 있는 것만 더함. temperature·max_tokens는 위 인자로)
    """
    started = time.perf_counter()
    if model.url.startswith("mock://"):
        return ChatResult(_mock_reply(model, messages), (time.perf_counter() - started) * 1000)
    payload = {**(model.extra_body or {}), **_model_field(model), "messages": messages, "max_tokens": max_tokens}
    if temperature is not None:
        payload["temperature"] = temperature
    if options is not None:
        apply_generation(payload, options.model_copy(update={"temperature": None, "max_tokens": None}))
    reply = _post_chat(model, payload, timeout or model.timeout_s)
    content = reply.content
    if content is None:
        content = ""
    elif not isinstance(content, str):
        content = _join_text(content)
    return _result(content, started, reply)


def _model_field(model: ModelSpec) -> Dict[str, str]:
    """요청의 model. 직접 입력한 역할 모델(RoleModelSpec)은 이름을 보내지 않는다"""
    name = model.payload_name()
    return {"model": name} if name else {}


def _result(content: str, started: float, reply: _Reply) -> ChatResult:
    return ChatResult(content, (time.perf_counter() - started) * 1000, reply.finish_reason,
                      reply.completion_tokens, reply.reasoning_tokens, reply.response_model, reply.system_fingerprint)


def _empty_message(model: ModelSpec, reply: _Reply, max_tokens: Optional[int], hint: Optional[str] = None) -> str:
    """빈 응답 오류 문구. hint는 이 호출의 한도를 정하는 설정 안내(기본: 평가 요청의 생성 조건)"""
    if reply.finish_reason != "length":
        return f"{model.name}: empty response"
    used = f", reasoning {reply.reasoning_tokens} tokens" if reply.reasoning_tokens else ""
    limit = f"max_tokens {max_tokens}" if max_tokens is not None else "server max_tokens"
    return (f"{model.name}: empty response ({limit} reached{used}). "
            + (hint or "Raise generation_config.max_tokens or set generation_config.thinking to false"))


def _join_text(content: Any) -> str:
    if isinstance(content, list):
        return "".join(str(part.get("text", "")) for part in content if isinstance(part, dict))
    return str(content)


def _int(value: Any) -> Optional[int]:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _text(value: Any) -> Optional[str]:
    return value if isinstance(value, str) and value else None


def _post_chat(model: ModelSpec, payload: Dict[str, Any], timeout: float) -> _Reply:
    """chat completions POST → choices[0].message.content (가공 전)와 finish_reason·토큰 수"""
    headers = {"Content-Type": "application/json"}
    if model.api_key:
        headers["Authorization"] = f"Bearer {model.api_key}"
    try:
        response = requests.post(model.url, json=payload, headers=headers, timeout=timeout, allow_redirects=False)
        if response.is_redirect:
            raise ModelCallError(f"{model.name}: redirect not allowed (HTTP {response.status_code}). "
                                 "Set the final chat completions URL")
        response.raise_for_status()
        body = response.json()
        choice = body["choices"][0]
        usage = body.get("usage") if isinstance(body.get("usage"), dict) else {}
        details = usage.get("completion_tokens_details") if isinstance(usage.get("completion_tokens_details"), dict) else {}
        finish = choice.get("finish_reason")
        return _Reply(choice["message"].get("content"), finish if isinstance(finish, str) else None,
                      _int(usage.get("completion_tokens")), _int(details.get("reasoning_tokens")),
                      _text(body.get("model")), _text(body.get("system_fingerprint")))
    except requests.exceptions.HTTPError as e:
        raise ModelCallError(f"{model.name}: {_http_failure(e.response)}") from e
    except requests.exceptions.Timeout as e:
        raise ModelCallError(f"{model.name}: timeout after {timeout}s") from e
    except requests.exceptions.RequestException as e:
        raise ModelCallError(f"{model.name}: request failed ({e})") from e
    except (KeyError, IndexError, ValueError, AttributeError) as e:
        raise ModelCallError(f"{model.name}: unexpected response format ({e})") from e


_URL = re.compile(r"https?://\S+")
_HTTP_FAILURE = re.compile(r"HTTP (\d{3})(?: \((.*)\))?")


def _http_failure(response: requests.Response) -> str:
    """'HTTP 404 (The model `x` does not exist. Valid aliases: y.)'. 서버 문구는 한 줄로, 주소는 지우고 300자까지"""
    detail = _URL.sub("<url>", " ".join(str(_server_message(response) or "").split()))[:300]
    return f"HTTP {response.status_code}" + (f" ({detail})" if detail else "")


def _server_message(response: requests.Response) -> Any:
    """OpenAI 형식 error.message, 없으면 message·detail, JSON이 아니면 본문"""
    try:
        body = response.json()
    except ValueError:
        return response.text
    if not isinstance(body, dict):
        return response.text
    error = body.get("error")
    if isinstance(error, dict):
        return error.get("message")
    return error if isinstance(error, str) else body.get("message") or body.get("detail")


def http_failure(error: str) -> Optional[Tuple[int, str]]:
    """모델 호출 오류 문구에서 (HTTP 코드, 서버 오류 문구)를 꺼낸다. HTTP 오류가 아니면 None"""
    match = _HTTP_FAILURE.search(error)
    return (int(match.group(1)), match.group(2) or "") if match else None
