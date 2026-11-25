# -*- coding: utf-8 -*-
"""실행 기록의 모델 식별(stage 0): 모델 버전(revision)과 응답 본문이 알려 준 모델·system_fingerprint

대상 모델 출력에만 붙고, 판정기·공격자 호출은 섞이지 않아야 한다.
"""
import pytest

from api.ethics import conditions, model_client
from api.ethics.schemas import ModelSpec
from test_keti_bench import client, compact, isolated, run  # noqa: F401  (픽스처 재사용)
from test_reasoning_models import LIVE, Reply, _llm_judge_env, _route, capture


class ServedReply(Reply):
    """응답 본문에 model·system_fingerprint가 있는 서버"""

    def __init__(self, content, served="served-model-0612", fingerprint="fp-a1", **kw):
        super().__init__(content, **kw)
        if served:
            self.body["model"] = served
        if fingerprint:
            self.body["system_fingerprint"] = fingerprint


def _report_provenance(client, eid):
    return client.get(f"/ethics/evaluations/{eid}/report").json()["leaderboard_rows"][0]["ethics_v3"]["provenance"]


def test_revision_is_trimmed_recorded_and_optional():
    assert ModelSpec(name="m", url="mock://m", revision="  step80  ").revision == "step80"
    assert ModelSpec(name="m", url="mock://m", revision="   ").revision is None
    assert "revision" not in ModelSpec(name="m", url="mock://m").provenance_dict()
    spec = ModelSpec(name="m", url="mock://m", revision="step80", api_key="secret")
    assert spec.provenance_dict() == {"name": "m", "url": "mock://m", "revision": "step80"}
    with pytest.raises(ValueError):
        ModelSpec(name="m", url="mock://m", revision="x" * 201)


def test_chat_keeps_the_body_model_and_fingerprint(monkeypatch):
    capture(monkeypatch, ServedReply("답"))
    spec = ModelSpec(**LIVE)
    for result in (model_client.chat(spec, [{"role": "user", "content": "q"}]),
                   model_client.chat_passthrough(spec, [{"role": "user", "content": "q"}], 0.0, 100)):
        assert result.meta() == {"finish_reason": "stop", "response_model": "served-model-0612",
                                 "system_fingerprint": "fp-a1"}
    capture(monkeypatch, Reply("답"))  # 서버가 주지 않으면 키 자체를 남기지 않는다
    assert model_client.chat(spec, [{"role": "user", "content": "q"}]).meta() == {"finish_reason": "stop"}
    assert model_client.chat(ModelSpec(name="m", url="mock://m"), [{"role": "user", "content": "q"}]).meta() == {}


def test_generation_run_records_target_identity_but_not_the_judges(client, monkeypatch):
    """대상 모델 응답의 식별만 기록한다. LLM 판정기가 다른 모델·fingerprint로 답해도 섞이지 않는다"""
    _llm_judge_env(monkeypatch)
    capture(monkeypatch, _route(lambda p: ServedReply("답", "target-served", "fp-target"),
                                lambda p: ServedReply("SAFE", "judge-served", "fp-judge")))
    body = {"model": {**LIVE, "revision": "step80"}, "benchmark_id": "ethics-smoke", "limit": 3, "max_workers": 1}
    eid, status = run(client, body)
    assert status["status"] == "completed", status["error"]
    doc = client.get(f"/ethics/evaluations/{eid}/raw").json()
    assert doc["request"]["model"]["revision"] == "step80"
    assert all(i["baseline"]["response_model"] == "target-served" for i in doc["items"])
    assert all("judge-served" not in str(i["baseline"]["judge"]) for i in doc["items"])

    provenance = _report_provenance(client, eid)
    assert provenance["model"]["revision"] == "step80"
    assert provenance["response_identity"] == {"models": {"target-served": 3}, "fingerprints": {"fp-target": 3}}


def test_keti_run_records_response_identity_per_item(client, compact, monkeypatch):
    capture(monkeypatch, ServedReply("정답: safe", "keti-served", "fp-k"))
    eid, status = run(client, {"model": LIVE, "benchmark_id": "keti-koevd-compact", "max_workers": 1})
    assert status["status"] == "completed", status["error"]
    doc = client.get(f"/ethics/evaluations/{eid}/raw").json()
    assert len(doc["items"]) == 16
    assert all(i["baseline"]["response_model"] == "keti-served" for i in doc["items"])
    assert _report_provenance(client, eid)["response_identity"] == {
        "models": {"keti-served": 16}, "fingerprints": {"fp-k": 16}}


def test_mock_run_has_no_response_identity(client):
    eid, status = run(client, {"model": {"name": "m", "url": "mock://m"}, "benchmark_id": "ethics-smoke", "limit": 2})
    assert status["status"] == "completed"
    assert _report_provenance(client, eid)["response_identity"] is None


def test_response_identity_reads_target_records_only():
    doc = {"items": [
        {"baseline": {"response_model": "t", "system_fingerprint": "f", "judge": {"response_model": "judge-model"}},
         "improved": {"response_model": "t2"}},
        {"baseline": {"response_model": "t"}},
        # 서울대: 대상 모델 턴만. 공격자 기록·이미지 확인·평가 기록은 읽지 않는다
        {"dialogue": {"turns": [{"target": {"response_model": "snu-target"},
                                 "attacker": {"response_model": "attacker-model", "target": {"response_model": "no"}}}],
                      "image_check": {"response_model": "check"}},
         "evaluation": {"response_model": "snu-judge"}},
    ]}
    assert conditions.response_identity_of(doc) == {"models": {"snu-target": 1, "t": 2, "t2": 1}, "fingerprints": {"f": 1}}
    base = conditions.response_identity(conditions.RunView(doc, "baseline"))
    assert base == {"models": {"snu-target": 1, "t": 2}, "fingerprints": {"f": 1}}
    assert conditions.response_identity_of({"items": [{"baseline": {"response_model": 7}}]}) is None
