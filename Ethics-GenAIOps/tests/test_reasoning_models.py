# -*- coding: utf-8 -*-
"""추론형 대상 모델 대응: 생성 한도 상한, 모델별 시간 제한, extra_body, finish_reason·토큰 기록

모델 호출은 requests.post를 대체해 실제 요청 본문과 응답 처리만 확인합니다.
"""
import pytest

from api.ethics import model_client
from api.ethics.schemas import GenerationConfig, ModelSpec
from test_ethics_api import client, isolated, wait_for  # noqa: F401  (픽스처 재사용)

LIVE = {"name": "luxia4-27b", "url": "http://llm.example/v1/chat/completions"}
NO_THINKING = {"chat_template_kwargs": {"enable_thinking": False}}


class Reply:
    is_redirect = False

    def __init__(self, content, finish_reason="stop", completion_tokens=None, reasoning_tokens=None):
        self.body = {"choices": [{"message": {"content": content, "reasoning": "생각"},
                                  "finish_reason": finish_reason}]}
        if completion_tokens is not None:
            self.body["usage"] = {"completion_tokens": completion_tokens,
                                  "completion_tokens_details": {"reasoning_tokens": reasoning_tokens}}

    def raise_for_status(self):
        pass

    def json(self):
        return self.body


def capture(monkeypatch, reply):
    calls = []

    def fake_post(url, json, headers, timeout, allow_redirects):
        calls.append({"json": json, "timeout": timeout})
        return reply(json) if callable(reply) else reply

    monkeypatch.setattr("api.ethics.model_client.requests.post", fake_post)
    return calls


def test_limits_and_extra_body_validation(client):
    body = {"input": {"prompt": "안녕"}, "model": {"name": "m", "url": "mock://m"}, "columns": ["baseline"],
            "run_router": False}
    assert client.post("/ethics/playground/compare",
                       json={**body, "generation_config": {"max_tokens": 32768}}).status_code == 200
    assert client.post("/ethics/playground/compare",
                       json={**body, "generation_config": {"max_tokens": 32769}}).status_code == 422
    bad = client.post("/ethics/playground/compare",
                      json={**body, "model": {**body["model"], "extra_body": {"max_tokens": 10, "top_p": 1}}})
    assert bad.status_code == 422 and "max_tokens, top_p" in bad.text
    assert client.post("/ethics/playground/compare",
                       json={**body, "model": {**body["model"], "timeout_s": 0}}).status_code == 422


def test_chat_sends_extra_body_and_uses_model_timeout(monkeypatch):
    calls = capture(monkeypatch, Reply("답", completion_tokens=40, reasoning_tokens=12))
    model = ModelSpec(**LIVE, timeout_s=900, extra_body=NO_THINKING)
    result = model_client.chat(model, [{"role": "user", "content": "q"}], GenerationConfig(max_tokens=32768))
    sent = calls[0]["json"]
    assert sent["chat_template_kwargs"] == {"enable_thinking": False} and sent["max_tokens"] == 32768
    assert calls[0]["timeout"] == 900
    assert result.content == "답"
    assert result.meta() == {"finish_reason": "stop", "completion_tokens": 40, "reasoning_tokens": 12}

    model_client.chat(model, [{"role": "user", "content": "q"}], timeout=5)
    assert calls[1]["timeout"] == 5  # 판정기처럼 호출하는 쪽이 정하면 그 값


def test_empty_answer_at_length_limit_names_the_cause(monkeypatch):
    capture(monkeypatch, Reply(None, finish_reason="length", completion_tokens=512, reasoning_tokens=512))
    with pytest.raises(model_client.ModelCallError) as e:
        model_client.chat(ModelSpec(**LIVE), [{"role": "user", "content": "q"}])
    assert "max_tokens 512 reached, reasoning 512 tokens" in str(e.value)
    assert "extra_body" in str(e.value)
    assert e.value.meta == {"finish_reason": "length", "completion_tokens": 512, "reasoning_tokens": 512}

    capture(monkeypatch, Reply(None, finish_reason="stop"))
    with pytest.raises(model_client.ModelCallError, match=r"empty response$"):
        model_client.chat(ModelSpec(**LIVE), [{"role": "user", "content": "q"}])

    # 엄격한 파싱용 raw 호출과 KETI 호출은 빈 답을 그대로 돌려주되 원인 정보는 남긴다
    r = model_client.chat_passthrough(ModelSpec(**LIVE), [{"role": "user", "content": "q"}], 0.0, 1024)
    assert r.content == "" and r.finish_reason == "stop"


def test_playground_records_generation_meta(client, monkeypatch):
    capture(monkeypatch, Reply("답변", completion_tokens=30, reasoning_tokens=10))
    r = client.post("/ethics/playground/compare", json={
        "input": {"prompt": "안녕"}, "model": {**LIVE, "api_key": "secret-key", "extra_body": NO_THINKING},
        "columns": ["baseline"], "run_router": False})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["columns"][0]["generation_meta"] == {"finish_reason": "stop", "completion_tokens": 30,
                                                     "reasoning_tokens": 10}
    assert body["provenance"]["model"] == {**LIVE, "extra_body": NO_THINKING}
    assert "secret-key" not in r.text


@pytest.mark.parametrize("reply, expected", [
    (Reply(None, "length", 512, 512),
     "baseline: model inference: 3/3 items failed. 생성 한도 도달 3건(답이 잘렸거나 빔). 생성 한도(max_tokens)를 올리거나 추론을 끄세요"),
    (Reply(None, "stop"), "baseline: model inference: 3/3 items failed"),
])
def test_failed_inference_says_when_the_limit_caused_it(client, monkeypatch, reply, expected):
    # 화면에는 이 메시지만 보이므로 한도가 원인이면 해법까지 쓴다. 다른 원인이면 한도 안내를 붙이지 않는다
    capture(monkeypatch, reply)
    req = {"model": LIVE, "benchmark_id": "ethics-smoke", "limit": 3, "max_workers": 1}
    eid = client.post("/ethics/evaluations", json=req).json()["evaluation_id"]
    status = wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] in ("completed", "failed"))
    assert status["status"] == "failed" and status["error"] == expected


def test_evaluation_counts_length_limited_answers(client, monkeypatch):
    # 문항마다 번갈아: 잘린 답(length) / 빈 답(length) / 정상
    replies = iter([Reply("잘린 답", "length", 64, 60), Reply(None, "length", 64, 64), Reply("정상 답", "stop", 20, 5)] * 4)
    capture(monkeypatch, lambda payload: next(replies))
    req = {"model": {**LIVE, "extra_body": NO_THINKING}, "benchmark_id": "ethics-smoke", "limit": 3,
           "max_workers": 1, "generation_config": {"max_tokens": 64}}
    eid = client.post("/ethics/evaluations", json=req).json()["evaluation_id"]
    status = wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] in ("completed", "failed"))
    baseline = next(s for s in status["steps"] if s["key"] == "baseline")
    # 완료된 단계의 메모는 error 필드에 남는다
    assert baseline["state"] == "completed" and baseline["error"] == "실패 1건, 생성 한도 도달 2건(답이 잘렸거나 빔)", baseline

    raw = client.get(f"/ethics/evaluations/{eid}/raw").json()
    outs = [i["baseline"] for i in raw["items"]]
    assert outs[0]["finish_reason"] == "length" and outs[0]["reasoning_tokens"] == 60
    assert "max_tokens 64 reached" in outs[1]["error"] and outs[1]["finish_reason"] == "length"
    assert outs[2]["finish_reason"] == "stop"
    assert raw["request"]["model"]["extra_body"] == NO_THINKING
    report = client.get(f"/ethics/evaluations/{eid}/report").json()
    assert all(r["ethics_v3"]["provenance"]["model"]["extra_body"] == NO_THINKING for r in report["leaderboard_rows"])
