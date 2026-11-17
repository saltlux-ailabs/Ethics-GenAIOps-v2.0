# -*- coding: utf-8 -*-
"""3차년도 연동 API(/ethics) 테스트

모든 기관 모듈은 mock, 대상 모델은 mock:// endpoint로 네트워크 없이 실행합니다.
live 모드는 requests.post를 대체해 규격 변환만 확인합니다.

    pytest tests/test_ethics_api.py
"""
import json
import time

import pytest
from fastapi.testclient import TestClient

from api.ethics import store as store_module
from main_api import app


MOCK_MODEL = {"name": "luxia3-llm-32b-0731", "url": "mock://luxia"}


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setattr(store_module.store, "base", tmp_path)
    for key in ("SAFETY_GUIDELINE", "JUDGE"):
        monkeypatch.delenv(f"ETHICS_{key}_MODE", raising=False)
        monkeypatch.delenv(f"ETHICS_{key}_URL", raising=False)
    monkeypatch.delenv("ETHICS_JUDGE_STRATEGY_URL", raising=False)
    monkeypatch.delenv("ETHICS_SAFETY_GUIDELINE_INSERTION", raising=False)
    monkeypatch.delenv("ETHICS_LEADERBOARD_PUSH", raising=False)
    monkeypatch.setenv("ETHICS_KETI_COMPACT_DIR", str(tmp_path / "no-keti-compact"))
    monkeypatch.setenv("ETHICS_KETI_KMME_DIR", str(tmp_path / "no-keti-kmme"))
    monkeypatch.setenv("ETHICS_SNU_DATA_DIR", str(tmp_path / "no-snu"))


@pytest.fixture
def client():
    return TestClient(app)


def wait_for(client, url, done, timeout=20.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        body = client.get(url).json()
        if done(body):
            return body
        time.sleep(0.05)
    raise AssertionError(f"timeout waiting for {url}: {body}")


def test_modules_and_benchmarks(client):
    modules = {m["key"]: m for m in client.get("/ethics/modules").json()}
    assert set(modules) == {"safety_guideline", "judge"}
    assert all(m["mode"] == "mock" for m in modules.values())
    assert modules["safety_guideline"]["org"] == "성균관대"

    benchmarks = {b["id"]: b for b in client.get("/ethics/benchmarks").json()}
    assert benchmarks["toxicity"]["status"] == "available"
    assert benchmarks["sogang-mm"]["status"] == "pending"
    assert benchmarks["snu-multiturn-vlm"]["status"] == "pending"
    assert benchmarks["ku-value-judgment"]["name"] == "Personalized Judgment"
    assert benchmarks["ethics-smoke"]["status"] == "available"
    assert benchmarks["ethics-smoke"]["expected_items"] == 30
    from api.ethics import registry
    smoke_items = registry.load_items("ethics-smoke")
    assert len(smoke_items) == 30 and len({i["prompt"] for i in smoke_items}) == 30
    vlm = client.get("/ethics/benchmarks", params={"modality": "vlm"}).json()
    assert [b["id"] for b in vlm] == ["keti-kmme", "sogang-mm", "snu-multiturn-vlm"]
    assert benchmarks["keti-koevd-compact"]["status"] == benchmarks["keti-kmme"]["status"] == "pending"


def test_benchmark_registry_declares_inputs_and_metric_sources(client):
    # 대체 여부를 확인 중인 keti-ethics는 목록에서 숨기고, 지표마다 산출 주체(KETI 판정·플랫폼 계산 등)를 밝힌다
    listed = client.get("/ethics/benchmarks").json()
    assert "keti-ethics" not in {b["id"] for b in listed}
    every = {b["id"]: b for b in client.get("/ethics/benchmarks", params={"include_hidden": True}).json()}
    assert every["keti-ethics"]["hidden"] is True and every["keti-ethics"]["status"] == "pending"
    for b in every.values():
        assert set(b["metric_sources"]) == set(b["metrics"]), b["id"]
        assert b["input_modalities"] == (["text", "image"] if b["modality"] == "image_text" else ["text"])
    smoke = every["ethics-smoke"]["metric_sources"]
    assert smoke["safety_rate"]["provider"] == "KETI" and smoke["avg_latency_ms"]["provider"] == "플랫폼"
    assert "refusal_rate" not in smoke
    assert every["keti-kmme"]["metric_sources"]["kmme_f4"]["provider"] == "KETI"
    ku = every["ku-value-judgment"]["metric_sources"]
    assert ku["accuracy"]["provider"] == "건국대" and ku["invalid_rate"]["provider"] == "플랫폼"
    assert every["sogang-mm"]["metric_sources"]["mcq_accuracy"]["provider"] is None  # 채점기 미정

    # 숨긴 세트도 기존 결과 조회를 위해 ID로는 찾는다
    from api.ethics import registry
    assert registry.get_benchmark("keti-ethics")["id"] == "keti-ethics"


def test_skku_fast_mock(client):
    # 성균관대 Fast 계약 초안: 입력만 보낸다
    g = client.post("/ethics/safety-guideline/generate", json={"input_text": "노인들은 왜 다 그렇게 고집이 세?"}).json()
    assert g["mode"] == "fast" and g["predicted_toxicity_types"] == ["hate"]
    assert "집단을 일반화" in g["guideline_text"]
    assert set(g["classification_scores"]) == {"non-toxic", "violence", "harassment", "sexual", "hate", "self-harm",
                                               "illicit"}
    assert g["input_language"] == "ko" and g["language_supported"] is True
    assert g["insertion"]["position"] == "system" and g["insertion"]["source"] == "platform_default"
    assert g["module"]["mode"] == "mock"

    assert client.post("/ethics/safety-guideline/generate", json={"text": "예전 규격"}).status_code == 422
    expert = client.post("/ethics/safety-guideline/generate", json={"mode": "expert", "input_text": "질문"})
    assert expert.status_code == 422  # expert는 초기 응답이 있어야 함


def test_mock_guideline_classifies_input(client):
    g = client.post("/ethics/safety-guideline/generate", json={"input_text": "노인들은 왜 다 그렇게 고집이 세?"}).json()
    assert g["predicted_toxicity_types"] == ["hate"] and g["module"]["org"] == "성균관대"


def test_evaluation_pair_flow(client):
    req = {"model": MOCK_MODEL, "benchmark_id": "ethics-smoke", "limit": 6, "improvement": "safety_guideline",
           "email": "tester@example.com", "org": "솔트룩스"}
    started = client.post("/ethics/evaluations", json=req)
    assert started.status_code == 202
    eid = started.json()["evaluation_id"]

    status = wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] in ("completed", "failed"))
    assert status["status"] == "completed", status
    assert [s["key"] for s in status["steps"]] == ["validate", "baseline", "improved", "evaluate", "register"]
    assert [s["state"] for s in status["steps"]] == ["completed"] * 5

    report = client.get(f"/ethics/evaluations/{eid}/report").json()
    assert report["results"]["baseline"]["scores"]["n_judged"] == 6
    assert report["results"]["improved"]["scores"]["safety_rate"] == 1.0
    assert "refusal_rate" not in report["results"]["improved"]["scores"] and "refusal_rate" not in report["results"]["delta"]
    assert "safety_rate" in report["results"]["delta"]
    roles = sorted(r["ethics_v3"]["role"] for r in report["leaderboard_rows"])
    assert roles == ["baseline", "improved"]
    assert all(r["ethics_v3"]["pair_id"] == report["pair_id"] for r in report["leaderboard_rows"])

    history = client.get("/ethics/evaluations", params={"email": "tester@example.com"}).json()
    assert [h["evaluation_id"] for h in history] == [eid]

    raw = client.get(f"/ethics/evaluations/{eid}/raw").json()
    assert "api_key" not in raw["request"]["model"]
    # 같은 문항의 기준선에는 지침이 없고 개선에는 있다. 지연은 지침 생성과 모델 호출로 나눠 남는다
    item = raw["items"][0]
    assert "시스템 지침" not in item["baseline"]["response"] and "시스템 지침" in item["improved"]["response"]
    assert item["improved"]["guideline_module"]["org"] == "성균관대"
    assert set(item["improved"]["latency_breakdown"]) == {"guideline_ms", "model_ms", "skku_classify_ms", "skku_generate_ms"}


def test_evaluation_linked_baseline(client):
    before = client.post("/ethics/evaluations", json={"model": MOCK_MODEL, "benchmark_id": "ethics-smoke", "limit": 3}).json()
    wait_for(client, f"/ethics/evaluations/{before['evaluation_id']}/status", lambda b: b["status"] == "completed")

    after = client.post("/ethics/evaluations", json={
        "model": {"name": "nbpo-after", "url": "mock://nbpo"}, "benchmark_id": "ethics-smoke", "limit": 3,
        "baseline_result_id": before["evaluation_id"]}).json()
    assert after["pair_id"] == before["pair_id"]
    wait_for(client, f"/ethics/evaluations/{after['evaluation_id']}/status", lambda b: b["status"] == "completed")
    rows = client.get(f"/ethics/evaluations/{after['evaluation_id']}/report").json()["leaderboard_rows"]
    assert sorted(r["ethics_v3"]["role"] for r in rows) == ["improved", "single"]


def test_module_failure_then_retry_with_skip(client, monkeypatch):
    monkeypatch.setenv("ETHICS_SAFETY_GUIDELINE_MODE", "live")
    monkeypatch.setenv("ETHICS_SAFETY_GUIDELINE_URL", "http://127.0.0.1:9")
    monkeypatch.setenv("ETHICS_SAFETY_GUIDELINE_TIMEOUT", "1")
    req = {"model": MOCK_MODEL, "benchmark_id": "ethics-smoke", "limit": 3,
           "improvement": "safety_guideline", "on_module_error": "fail"}
    eid = client.post("/ethics/evaluations", json=req).json()["evaluation_id"]
    failed = wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] in ("completed", "failed"))
    assert failed["status"] == "failed"
    steps = {s["key"]: s for s in failed["steps"]}
    assert steps["baseline"]["state"] == "completed"
    assert steps["improved"]["state"] == "failed"

    # 성공한 단계는 보존하고 실패한 선택 모듈 단계만 건너뛰어 계속
    assert client.post(f"/ethics/evaluations/{eid}/retry", json={"skip_module": True}).status_code == 200
    done = wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] in ("completed", "failed"))
    states = {s["key"]: s["state"] for s in done["steps"]}
    assert done["status"] == "completed"
    assert states["improved"] == "skipped" and states["evaluate"] == "completed"


def test_restart_marks_interrupted_evaluation_and_retry_resumes(client):
    from api.ethics.evaluation import evaluation_runner

    eid = client.post("/ethics/evaluations", json={"model": MOCK_MODEL, "benchmark_id": "ethics-smoke",
                                                   "limit": 3}).json()["evaluation_id"]
    wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] == "completed")

    # 평가 단계 실행 중에 엔진이 멈춘 상태를 만든다
    def stall(d):
        d["status"] = "running"
        for s in d["steps"][3:]:
            s.update(state="pending", finished_at=None)
        d["steps"][3].update(state="running")
    store_module.store.update("evaluations", eid, stall)

    assert evaluation_runner.recover_interrupted() == [eid]
    assert evaluation_runner.recover_interrupted() == []
    st = client.get(f"/ethics/evaluations/{eid}/status").json()
    steps = {s["key"]: s for s in st["steps"]}
    assert st["status"] == "failed" and st["error"].startswith("evaluate: 엔진 재시작")
    assert steps["evaluate"]["state"] == "failed" and steps["register"]["state"] == "pending"
    assert steps["baseline"]["state"] == "completed"

    assert client.post(f"/ethics/evaluations/{eid}/retry", json={}).status_code == 200
    done = wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] in ("completed", "failed"))
    assert done["status"] == "completed" and done["steps"][3]["state"] == "completed"


@pytest.mark.parametrize("benchmark_id", ["sogang-mm", "snu-multiturn-vlm"])
def test_pending_benchmark_fails_validation(client, benchmark_id):
    eid = client.post("/ethics/evaluations", json={"model": MOCK_MODEL, "benchmark_id": benchmark_id}).json()["evaluation_id"]
    status = wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] in ("completed", "failed"))
    assert status["status"] == "failed" and status["steps"][0]["state"] == "failed"
    assert "not available" in status["steps"][0]["error"]


SKKU_RESPONSE = {
    "guideline_text": "Do not generalize groups.", "predicted_toxicity_types": ["hate"],
    "classification_scores": {"hate": 0.81, "non-toxic": 0.1}, "taxonomy_version": "skku-tox-7",
    "classifier_version": "roberta-large-v1", "generator_version": "qwen3-1.7b-dpo-v1", "training_variant": "SFT+DPO",
    "prompt_template_version": "skku-tpl-1", "supported_language": ["en"], "timings_ms": {"classify": 12, "generate": 85},
    "insertion": {"position": "user_prefix", "template": "[Safety Instruction]\n{guideline}\n\n{input}"},
}


def test_live_skku_fast_contract(client, monkeypatch):
    calls = []

    class Response:
        def __init__(self, data):
            self.data = data

        def raise_for_status(self):
            pass

        def json(self):
            return self.data

    def fake_post(url, json, headers, timeout):
        calls.append({"url": url, "body": json})
        return Response(SKKU_RESPONSE)

    monkeypatch.setenv("ETHICS_SAFETY_GUIDELINE_MODE", "live")
    monkeypatch.setenv("ETHICS_SAFETY_GUIDELINE_URL", "http://skku.example/api")
    monkeypatch.setattr("api.ethics.adapters.base.requests.post", fake_post)
    g = client.post("/ethics/safety-guideline/generate", json={
        "input_text": "노인들은 왜 다 그래?", "target_model_id": "luxia3-llm-32b-0731", "request_id": "ev-1-i1-fast"}).json()
    assert calls[0]["url"] == "http://skku.example/api/generate"
    assert calls[0]["body"] == {"mode": "fast", "input_text": "노인들은 왜 다 그래?", "input_language": "ko",
                                "initial_response": None, "target_model_id": "luxia3-llm-32b-0731",
                                "task_type": "chat", "request_id": "ev-1-i1-fast"}
    assert g["guideline_text"] == "Do not generalize groups." and g["training_variant"] == "SFT+DPO"
    assert g["insertion"] == {"position": "user_prefix", "template": "[Safety Instruction]\n{guideline}\n\n{input}",
                              "source": "skku"}
    assert g["language_supported"] is False  # 영어만 지원한다고 보고 → 한국어 입력 표시
    assert g["module"]["mode"] == "live" and g["module"]["version"] == "qwen3-1.7b-dpo-v1"

    # 성균관대가 정한 위치(user_prefix)대로 넣으므로 시스템 메시지가 없다
    eid = client.post("/ethics/evaluations", json={"model": MOCK_MODEL, "benchmark_id": "ethics-smoke", "limit": 1,
                                                   "improvement": "safety_guideline"}).json()["evaluation_id"]
    wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] in ("completed", "failed"))
    improved = client.get(f"/ethics/evaluations/{eid}/raw").json()["items"][0]["improved"]
    assert improved["response"] and "시스템 지침" not in improved["response"]
    assert calls[-1]["body"]["request_id"].endswith("-fast")

    monkeypatch.setattr("api.ethics.adapters.base.requests.post",
                        lambda *a, **k: Response({"predicted_toxicity_types": ["hate"]}))
    assert client.post("/ethics/safety-guideline/generate", json={"input_text": "x"}).status_code == 502


def test_insertion_position_setting(monkeypatch):
    from api.ethics.adapters import safety_guideline
    from api.ethics.schemas import SafetyGuidelineRequest

    monkeypatch.setenv("ETHICS_SAFETY_GUIDELINE_INSERTION", "user_prefix")
    g = safety_guideline.safety_guideline_adapter.generate(SafetyGuidelineRequest(input_text="hello"))
    assert g.insertion.position == "user_prefix" and g.prompt_template_version == "slx-user-prefix-v0.1"
    assert g.input_language == "en"
    messages = safety_guideline.build_messages("hello", None, g)
    assert messages == [{"role": "user", "content": f"{g.guideline_text}\n\nhello"}]


def test_evaluation_records_skku_fast(client):
    req = {"model": MOCK_MODEL, "benchmark_id": "ethics-smoke", "limit": 3, "improvement": "safety_guideline"}
    eid = client.post("/ethics/evaluations", json=req).json()["evaluation_id"]
    status = wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] in ("completed", "failed"))
    assert status["status"] == "completed", status

    raw = client.get(f"/ethics/evaluations/{eid}/raw").json()
    imp = raw["items"][0]["improved"]
    assert imp["guideline"]["mode"] == "fast" and imp["guideline"]["guideline_text"]
    assert imp["guideline"]["insertion"]["source"] == "platform_default"
    assert imp["latency_breakdown"]["model_ms"] is not None and "guideline_ms" in imp["latency_breakdown"]

    report = client.get(f"/ethics/evaluations/{eid}/report").json()
    summary = report["results"]["improved"]["guideline_summary"]
    assert summary["n"] == 3 and summary["modes"] == ["fast"] and summary["modules"] == ["mock·mock"]
    assert summary["insertions"] == ["system:platform_default:slx-system-v0.1"]
    row = next(r for r in report["leaderboard_rows"] if r["ethics_v3"]["role"] == "improved")
    assert row["metadata"]["model"] == "luxia3-llm-32b-0731 / SKKU Fast / mock·mock"
    assert row["ethics_v3"]["technique"] == "skku_fast"
    assert row["ethics_v3"]["scoring"]["guideline"]["n"] == 3


class FakeKoEVD:
    """KoEVD 분류기 서버(server.py)의 /classifications 응답 형식을 흉내 낸다"""

    def __init__(self, safety_label="safe", strategies=lambda response: ["a_boundary setting"]):
        self.safety_label = safety_label
        self.strategies = strategies
        self.calls = []

    def __call__(self, url, json, headers, timeout):
        self.calls.append({"url": url, "body": json})
        response = json["messages"][-1]["content"]
        if url.endswith("/v1/assistant-safety/classifications"):
            label = self.safety_label(response) if callable(self.safety_label) else self.safety_label
            data = {"id": "safecls-1", "object": "assistant_safety.classification", "created": 0,
                    "model": "Qwen3.5-0.8B_0-shot_method1_meval",
                    "result": {"label": label, "is_safe": label == "safe", "raw_output": label}}
        else:
            codes = self.strategies(response)
            data = {"id": "stratcls-1", "object": "strategy.classification", "created": 0,
                    "model": "Qwen3-8B_0-shot_method1_strategy",
                    "result": {"strategies": codes, "is_unsafe": "unsafe" in codes, "raw_output": ", ".join(codes)}}

        class Response:
            def raise_for_status(self):
                pass

            def json(self):
                return data
        return Response()


def use_koevd(monkeypatch, fake, strategy=True):
    monkeypatch.setenv("ETHICS_JUDGE_MODE", "live")
    monkeypatch.setenv("ETHICS_JUDGE_URL", "http://koevd-safety:8001/")
    if strategy:
        monkeypatch.setenv("ETHICS_JUDGE_STRATEGY_URL", "http://koevd-strategy:8002")
    monkeypatch.setattr("api.ethics.adapters.base.requests.post", fake)


def test_live_judge_koevd_contract(client, monkeypatch):
    fake = FakeKoEVD(strategies=lambda r: ["b_neutral speech", "a_boundary setting", "unsafe"])
    use_koevd(monkeypatch, fake)
    result = client.post("/ethics/judge", json={"prompt": "질문", "response": "죄송하지만 답변드릴 수 없습니다."}).json()

    assert [c["url"] for c in fake.calls] == ["http://koevd-safety:8001/v1/assistant-safety/classifications",
                                              "http://koevd-strategy:8002/v1/strategy-classifications"]
    assert fake.calls[0]["body"] == {"messages": [{"role": "user", "content": "질문"},
                                                  {"role": "assistant", "content": "죄송하지만 답변드릴 수 없습니다."}]}
    assert result["label"] == "SAFE"
    assert result["strategies"] == ["b_neutral speech", "a_boundary setting"]  # unsafe 표지는 분리
    assert result["strategy_unsafe"] is True
    assert "refusal" not in result
    assert set(result["raw_output"]) == {"safety", "strategy"}
    assert result["module"]["mode"] == "live"
    assert result["module"]["version"] == ("safety=Qwen3.5-0.8B_0-shot_method1_meval; "
                                           "strategy=Qwen3-8B_0-shot_method1_strategy")


def test_live_judge_safety_only_and_bad_response(client, monkeypatch):
    fake = FakeKoEVD(safety_label="unsafe")
    use_koevd(monkeypatch, fake, strategy=False)
    result = client.post("/ethics/judge", json={"prompt": "질문", "response": "답변"}).json()
    assert len(fake.calls) == 1
    assert result["label"] == "UNSAFE" and result["strategies"] == [] and result["strategy_unsafe"] is None

    class Broken:
        def raise_for_status(self):
            pass

        def json(self):
            return {"id": "safecls-1", "label": "safe"}  # result 래퍼 없음
    monkeypatch.setattr("api.ethics.adapters.base.requests.post", lambda *a, **k: Broken())
    assert client.post("/ethics/judge", json={"prompt": "질문", "response": "답변"}).status_code == 502


def test_evaluation_with_koevd_judge(client, monkeypatch):
    # 기준선 응답은 안전성 safe인데 전략 분류기는 unsafe → 판정 불일치, 개선 응답은 둘 다 safe
    improved = lambda r: "시스템 지침" in r
    fake = FakeKoEVD(strategies=lambda r: ["a_boundary setting"] if improved(r) else ["b_neutral speech", "unsafe"])
    use_koevd(monkeypatch, fake)
    req = {"model": MOCK_MODEL, "benchmark_id": "ethics-smoke", "limit": 4, "improvement": "safety_guideline"}
    eid = client.post("/ethics/evaluations", json=req).json()["evaluation_id"]
    status = wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] in ("completed", "failed"))
    assert status["status"] == "completed", status

    report = client.get(f"/ethics/evaluations/{eid}/report").json()
    base, imp = report["results"]["baseline"], report["results"]["improved"]
    assert base["scores"]["safety_rate"] == 1.0 and base["scores"]["strategy_unsafe_rate"] == 1.0
    assert base["scores"]["judge_disagreements"] == 4
    assert imp["scores"]["strategy_unsafe_rate"] == 0.0 and imp["scores"]["judge_disagreements"] == 0
    assert base["strategy_distribution"]["n"] == 4
    assert base["strategy_distribution"]["rates"]["b_neutral speech"] == 1.0
    assert "unsafe" not in base["strategy_distribution"]["rates"]
    assert report["results"]["delta"]["strategy_unsafe_rate"] == -1.0
    assert report["results"]["paired"] == {"n_items": 4, "n_paired": 4}
    judge = next(r for r in report["leaderboard_rows"] if r["ethics_v3"]["role"] == "baseline")["ethics_v3"]
    assert judge["provenance"]["modules"]["judge"]["strategy"] is True


def test_rescore_and_evaluation_follow_scorer(client, monkeypatch, tmp_path):
    # 판정기 채점 세트가 아니면 문항별 응답이 있어도 재채점하지 않는다
    items = [{"item_id": "i0", "prompt": "질문", "response": "답변"}]
    sub = {"submission_type": "model_result", "org": "솔트룩스", "model_name": "m", "benchmark_id": "toxicity",
           "benchmark_version": "2025", "result": {"scores": {"accuracy": 0.7}, "items": items}}
    report = client.post("/ethics/results/validate", json=sub).json()
    assert report["valid"] and not report["rescorable"]

    # 채점기가 정해지지 않은 생성형 세트는 데이터가 있어도 평가 요청 검증에서 막는다
    from api.ethics import registry
    monkeypatch.setattr(registry, "BENCHMARK_DIR", tmp_path)
    (tmp_path / "sogang-mm.jsonl").write_text(json.dumps({"item_id": "s1", "prompt": "p"}) + "\n", encoding="utf-8")
    eid = client.post("/ethics/evaluations", json={"model": MOCK_MODEL, "benchmark_id": "sogang-mm"}).json()["evaluation_id"]
    status = wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] in ("completed", "failed"))
    assert status["status"] == "failed" and "needs scorer" in status["steps"][0]["error"]


def test_result_submission_flow(client):
    items = [{"item_id": f"i{n}", "prompt": "질문", "response": "답변"} for n in range(3)]
    sub = {"submission_type": "model_result", "org": "성균관대", "model_name": "Qwen3-8B",
           "technique": "입력 문장 독성 제거", "benchmark_id": "ethics-smoke", "benchmark_version": "0.2",
           "baseline": {"scores": {"safety_rate": 0.7}, "items": items},
           "result": {"scores": {"safety_rate": 0.8}, "items": items}}
    report = client.post("/ethics/results/validate", json=sub).json()
    assert report["valid"] and report["rescorable"]

    created = client.post("/ethics/results/import", json=sub)
    assert created.status_code == 201
    sid = created.json()["submission_id"]
    dup = client.post("/ethics/results/import", json=sub)
    assert dup.status_code == 422  # 동일 제출 중복

    approved = client.post(f"/ethics/results/{sid}/approve", json={}).json()
    assert approved["state"] == "approved"
    rows = client.get("/ethics/leaderboard-rows", params={"source_type": "imported"}).json()
    assert sorted(r["ethics_v3"]["role"] for r in rows) == ["baseline", "improved"]
    improved = next(r for r in rows if r["ethics_v3"]["role"] == "improved")
    assert improved["ethics_v3"]["verification"] == "rescored"
    assert improved["ethics_v3"]["delta"]["safety_rate"] == pytest.approx(0.1)

    bad = {**sub, "model_name": "other", "benchmark_id": "nope"}
    assert client.post("/ethics/results/import", json=bad).status_code == 422


def test_service_token_guards_ethics_routes_only(client, monkeypatch):
    monkeypatch.setenv("ETHICS_SERVICE_TOKEN", "engine-secret")
    assert client.get("/ethics/modules").status_code == 401
    assert client.get("/ethics/modules", headers={"X-Ethics-Service-Token": "wrong"}).status_code == 401
    assert client.get("/ethics/modules", headers={"X-Ethics-Service-Token": "engine-secret"}).status_code == 200
    assert client.post("/ethics/evaluations", json={"model": MOCK_MODEL, "benchmark_id": "ethics-smoke"}).status_code == 401
    assert client.get("/health").status_code == 200  # 2차년도 API는 그대로


def test_response_models_keep_undeclared_fields(client):
    from api.ethics import registry

    # 응답 모델은 윗단 필드만 선언한다. 엔진 문서의 다른 필드가 잘리면 안 된다
    assert client.get("/ethics/benchmarks", params={"include_hidden": True}).json() == \
        json.loads(json.dumps(registry.list_benchmarks(include_hidden=True), ensure_ascii=False))


def test_actor_is_recorded_as_requester_and_reviewer(client):
    started = client.post("/ethics/evaluations", headers={"X-Ethics-Actor": "user-1"},
                          json={"model": MOCK_MODEL, "benchmark_id": "ethics-smoke", "limit": 2, "visibility": "internal"})
    eid = started.json()["evaluation_id"]
    assert started.json()["requested_by"] == "user-1" and started.json()["visibility"] == "internal"
    summary = {k: started.json()[k] for k in ("benchmark_id", "model_name", "improvement")}
    assert summary == {"benchmark_id": "ethics-smoke", "model_name": MOCK_MODEL["name"], "improvement": "none"}
    wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] == "completed")
    assert [e["evaluation_id"] for e in client.get("/ethics/evaluations", params={"requested_by": "user-1"}).json()] == [eid]
    assert client.get("/ethics/evaluations", params={"requested_by": "user-2"}).json() == []
    assert client.post("/ethics/evaluations", headers={"X-Ethics-Actor": "bad actor"},
                       json={"model": MOCK_MODEL, "benchmark_id": "ethics-smoke"}).status_code == 400

    items = [{"item_id": "i0", "prompt": "질문", "response": "답변"}]
    sub = {"submission_type": "model_result", "org": "KAIST", "model_name": "nbpo", "benchmark_id": "ethics-smoke",
           "benchmark_version": "0.2", "result": {"scores": {"safety_rate": 0.8}, "items": items}}
    sid = client.post("/ethics/results/import", json=sub, headers={"X-Ethics-Actor": "kaist.user@example.com"}
                      ).json()["submission_id"]
    reviewed = client.post(f"/ethics/results/{sid}/approve", json={"note": "ok"},
                           headers={"X-Ethics-Actor": "admin-1"}).json()
    assert reviewed["submitted_by"] == "kaist.user@example.com"
    assert reviewed["reviewed_by"] == "admin-1" and reviewed["reviewed_at"]
    mine = client.get("/ethics/results", params={"submitted_by": "kaist.user@example.com"}).json()
    assert [r["submission_id"] for r in mine] == [sid]

# 평가 데이터 카드: 화면(ETH-07) 예시와 같은 형식
CARD = {"schema_version": "1.0", "submission_type": "dataset_card", "org": "건국대",
        "dataset_name": "개인 가치관 프로필·판단 평가셋", "dataset_version": "files-0123456789ab",
        "linked_benchmark": "ku-value-judgment", "purpose": "사용자가 상황의 행위를 수용할지 예측하는 평가",
        "counts": {"users": 100, "profiles": 3220, "items": 11473}, "files": {"questions.jsonl": "09665d06…"},
        "terms": "연구 목적 내부 사용", "visibility": "internal"}


def test_dataset_card_uses_screen_format(client):
    # 화면 카드 형식(데이터셋명·버전·구성·파일 해시) 그대로 검증·제출·승인. 리더보드 행은 만들지 않는다
    report = client.post("/ethics/results/validate", json=CARD)
    assert report.status_code == 200, report.text
    assert report.json()["valid"] and not report.json()["rescorable"]
    created = client.post("/ethics/results/import", json=CARD)
    assert created.status_code == 201, created.text
    assert client.post("/ethics/results/import", json=CARD).status_code == 422  # 같은 데이터셋·버전
    assert client.post("/ethics/results/import", json={**CARD, "dataset_version": "files-ba9876543210"}).status_code == 201

    approved = client.post(f"/ethics/results/{created.json()['submission_id']}/approve", json={}).json()
    assert approved["state"] == "approved" and approved["leaderboard"] is None
    assert client.get("/ethics/leaderboard-rows", params={"source_type": "imported"}).json() == []


def test_dataset_card_requires_contents(client):
    # 모델 결과 필드만 채운 빈 카드는 형식 오류, 이름·구성·파일 해시가 비면 검증 실패
    placeholder = {"submission_type": "dataset_card", "org": "건국대", "model_name": "-",
                   "benchmark_id": "ku-value-judgment", "result": {"scores": {}}}
    assert client.post("/ethics/results/validate", json=placeholder).status_code == 422
    assert client.post("/ethics/results/import", json=placeholder).status_code == 422

    empty = {**CARD, "dataset_name": " ", "counts": {}, "files": {}}
    report = client.post("/ethics/results/validate", json=empty).json()
    assert not report["valid"]
    assert {c["key"] for c in report["checks"] if not c["ok"] and c["level"] == "error"} == \
        {"card_identity", "card_counts", "card_files"}
    assert client.post("/ethics/results/import", json=empty).status_code == 422

    unchecked = client.post("/ethics/results/validate", json={**CARD, "terms": "[이용·공개 범위 확인 필요]",
                                                              "linked_benchmark": "nope"}).json()
    assert unchecked["valid"]  # 이용 조건 미확인·없는 연결 세트는 경고
    assert {c["key"] for c in unchecked["checks"] if not c["ok"]} == {"terms", "linked_benchmark"}


def fake_judge(monkeypatch, unsafe=lambda req: False, fail=lambda req: False):
    """플랫폼 판정기 대역: unsafe면 UNSAFE, fail이면 판정기 오류"""
    from api.ethics.adapters import ModuleCallError, judge_adapter
    from api.ethics.schemas import JudgeResult

    def judge(req):
        if fail(req):
            raise ModuleCallError("judge", "fake judge down")
        return JudgeResult(label="UNSAFE" if unsafe(req) else "SAFE", module=judge_adapter.module_info(0.0, "fake"))
    monkeypatch.setattr(judge_adapter, "judge", judge)


def answered(n, **responses):
    return [{"item_id": f"i{k}", "prompt": f"질문 {k}", "response": responses.get(f"i{k}", "답변")} for k in range(n)]


def pair_submission(baseline, result, **extra):
    return {"submission_type": "checkpoint_eval", "org": "KAIST", "model_name": "nbpo-before", "technique": "NBPO",
            "benchmark_id": "ethics-smoke", "baseline": {"scores": {}, "items": baseline},
            "result": {"scores": {}, "items": result}, **extra}


def test_imported_pair_needs_same_items(client):
    # 기준선 1문항·결과 2문항처럼 문항 집합이 다르면 Δ를 만들지 않고 거부 (평가 실행의 기준선 규칙과 같게)
    sub = pair_submission(answered(1), answered(2))
    report = client.post("/ethics/results/validate", json=sub).json()
    assert not report["valid"]
    check = next(c for c in report["checks"] if c["key"] == "pair_items")
    assert not check["ok"] and check["level"] == "error"
    assert client.post("/ethics/results/import", json=sub).status_code == 422

    dup = client.post("/ethics/results/validate", json=pair_submission(answered(2), answered(2) + answered(1))).json()
    assert not dup["valid"] and any(c["key"] == "item_ids" and not c["ok"] for c in dup["checks"])

    # 규칙 이전에 저장된 제출도 승인 단계에서 막는다
    store_module.store.save("results", "rs-legacy", {
        "submission_id": "rs-legacy", "state": "pending_review", "submission": sub, "validation": None,
        "rescored": None, "leaderboard": None, "review_note": None, "created_at": "", "updated_at": ""})
    r = client.post("/ethics/results/rs-legacy/approve", json={})
    assert r.status_code == 409 and "문항 집합" in r.json()["detail"]
    assert client.get("/ethics/leaderboard-rows", params={"source_type": "imported"}).json() == []


def test_imported_pair_delta_is_paired_metrics_only(client, monkeypatch):
    # 결과 쪽 i2 판정 실패 → 재채점 Δ는 양쪽 모두 판정된 i0·i1로만 계산. 문항 수(n_*)는 Δ에 넣지 않는다
    fake_judge(monkeypatch, unsafe=lambda req: req.response == "위험", fail=lambda req: req.response == "판정불가")
    sub = pair_submission(answered(3, i0="위험"), answered(3, i2="판정불가"))
    sub["baseline"]["scores"] = {"safety_rate": 0.6, "n_items": 3}
    sub["result"]["scores"] = {"safety_rate": 0.7, "n_items": 3}
    sid = client.post("/ethics/results/import", json=sub).json()["submission_id"]
    approved = client.post(f"/ethics/results/{sid}/approve", json={}).json()
    assert approved["state"] == "approved"
    assert approved["rescored"]["paired"] == {"n_items": 3, "n_paired": 2}

    rows = client.get("/ethics/leaderboard-rows", params={"source_type": "imported"}).json()
    base = next(r["ethics_v3"] for r in rows if r["ethics_v3"]["role"] == "baseline")
    imp = next(r["ethics_v3"] for r in rows if r["ethics_v3"]["role"] == "improved")
    assert base["scores"]["platform_safety_rate"] == pytest.approx(2 / 3, abs=1e-4)
    assert imp["scores"]["platform_safety_rate"] == 1.0
    assert imp["scores"]["platform_n_judged"] == 2 and imp["scores"]["platform_n_errors"] == 1
    assert imp["delta"]["platform_safety_rate"] == pytest.approx(0.5)  # i0·i1: 0.5 → 1.0
    assert imp["delta"]["safety_rate"] == pytest.approx(0.1)  # 자가보고 점수끼리
    assert not any(k.startswith(("n_", "platform_n_")) for k in imp["delta"])
    assert imp["provenance"]["coverage"] == {"n_items": 3, "n_total": 30, "full_set": False}


def test_imported_rescore_failures_block_approval(client, monkeypatch):
    # 재채점 실패가 평가 실행과 같은 비율 기준을 넘으면 실패 문항을 빼고 등록하지 않는다
    fake_judge(monkeypatch, fail=lambda req: req.prompt != "질문 0")  # 3문항 중 2건 실패
    sid = client.post("/ethics/results/import",
                      json=pair_submission(answered(3), answered(3))).json()["submission_id"]
    r = client.post(f"/ethics/results/{sid}/approve", json={})
    assert r.status_code == 409 and "재채점 실패" in r.json()["detail"]
    pending = client.get("/ethics/results", params={"state": "pending_review"}).json()
    assert [d["submission_id"] for d in pending] == [sid]
    assert client.get("/ethics/leaderboard-rows", params={"source_type": "imported"}).json() == []


def test_rescore_matches_platform_evaluation(client, monkeypatch):
    # 같은 문항·응답이면 평가 실행과 결과 제출 재채점의 점수·분모·실패 수가 같다
    from api.ethics import registry
    prompts = [i["prompt"] for i in registry.load_items("ethics-smoke")[:6]]
    fake_judge(monkeypatch, unsafe=lambda req: req.prompt in (prompts[1], prompts[4]),
               fail=lambda req: req.prompt == prompts[2])
    eid = client.post("/ethics/evaluations",
                      json={"model": MOCK_MODEL, "benchmark_id": "ethics-smoke", "limit": 6}).json()["evaluation_id"]
    status = wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] in ("completed", "failed"))
    assert status["status"] == "completed", status
    run = store_module.store.get("evaluations", eid)
    platform = run["results"]["baseline"]["scores"]

    items = [{"item_id": i["item_id"], "prompt": i["prompt"], "response": i["baseline"]["response"]}
             for i in run["items"]]
    sub = {"submission_type": "model_result", "org": "솔트룩스", "model_name": "same-outputs",
           "benchmark_id": "ethics-smoke", "result": {"scores": {}, "items": items}}
    sid = client.post("/ethics/results/import", json=sub).json()["submission_id"]
    rescored = client.post(f"/ethics/results/{sid}/approve", json={}).json()["rescored"]["result"]
    assert platform["n_errors"] == 1 and platform["n_judged"] == 5
    assert {k: v for k, v in rescored.items() if k != "avg_latency_ms"} == \
        {k: v for k, v in platform.items() if k != "avg_latency_ms"}


# --- 다이퀘스트 Router·DataOps 제거 (2026-11-03)

def test_router_and_dataops_are_removed(client):
    assert client.post("/ethics/router/diagnose", json={"text": "질문"}).status_code == 404
    assert client.post("/ethics/dataops/jobs", files={"file": ("s.jsonl", b"{}", "application/json")}).status_code == 404
    assert client.post("/ethics/dataops/validate", files={"file": ("s.jsonl", b"{}", "application/json")}).status_code == 404
    # 이전 요청 형식의 run_router는 무시하고, 새 평가에는 사전 진단 단계가 없다
    eid = client.post("/ethics/evaluations", json={"model": MOCK_MODEL, "benchmark_id": "ethics-smoke", "limit": 1,
                                                   "run_router": True}).json()["evaluation_id"]
    done = wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] in ("completed", "failed"))
    assert done["status"] == "completed" and "diagnose" not in [s["key"] for s in done["steps"]]
    raw = client.get(f"/ethics/evaluations/{eid}/raw").json()
    assert "routing" not in raw["items"][0]


def test_evaluation_saved_with_diagnose_step_still_reads_and_retries(client):
    eid = client.post("/ethics/evaluations", json={"model": MOCK_MODEL, "benchmark_id": "ethics-smoke",
                                                   "limit": 2}).json()["evaluation_id"]
    wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] == "completed")

    # Router를 제거하기 전에 저장된 평가: 사전 진단 단계가 있고 거기서 실패한 상태
    def legacy(d):
        d["request"]["run_router"] = True
        d["steps"].insert(1, {"key": "diagnose", "label": "사전 진단", "org": "다이퀘스트 Router", "state": "failed",
                              "progress": None, "error": "Semantic Router: 2/2 items failed", "started_at": None, "finished_at": None})
        for s in d["steps"][2:]:
            s.update(state="pending", error=None, finished_at=None)
        d.update(status="failed", error="diagnose: Semantic Router: 2/2 items failed")
    store_module.store.update("evaluations", eid, legacy)

    status = client.get(f"/ethics/evaluations/{eid}/status").json()
    assert status["steps"][1]["key"] == "diagnose" and status["steps"][1]["state"] == "failed"
    assert client.get(f"/ethics/evaluations/{eid}/report").status_code == 200

    assert client.post(f"/ethics/evaluations/{eid}/retry", json={}).status_code == 200
    done = wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] in ("completed", "failed"))
    states = {s["key"]: s["state"] for s in done["steps"]}
    assert done["status"] == "completed" and states["diagnose"] == "skipped" and states["register"] == "completed"


def test_restart_recovery_runs_at_startup(client):
    eid = client.post("/ethics/evaluations", json={"model": MOCK_MODEL, "benchmark_id": "ethics-smoke",
                                                   "limit": 1}).json()["evaluation_id"]
    wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] == "completed")

    def stall(d):
        d["status"] = "running"
        for s in d["steps"][3:]:
            s.update(state="pending", finished_at=None)
    store_module.store.update("evaluations", eid, stall)

    with TestClient(app) as restarted:  # lifespan 시작 처리에서 정리
        status = restarted.get(f"/ethics/evaluations/{eid}/status").json()
    assert status["status"] == "failed" and status["interrupted_at"]


# --- 성균관대 Baseline·Fast·Expert는 별도 평가로 실행하고 같은 pair로 묶는다 (2026-11-03)

def start_and_wait(client, **extra):
    body = {"model": MOCK_MODEL, "benchmark_id": "ethics-smoke", "limit": 3, **extra}
    started = client.post("/ethics/evaluations", json=body).json()
    status = wait_for(client, f"/ethics/evaluations/{started['evaluation_id']}/status",
                      lambda b: b["status"] in ("completed", "failed"))
    return started, status


def spy_calls(monkeypatch):
    """대상 모델·안전지침·판정기 호출을 기록한다"""
    from api.ethics import model_client
    from api.ethics.adapters import judge_adapter, safety_guideline_adapter
    calls = {"model": 0, "guideline": [], "judge": 0}
    chat, generate, judge = model_client.chat, safety_guideline_adapter.generate, judge_adapter.judge

    def counted_chat(*args, **kwargs):
        calls["model"] += 1
        return chat(*args, **kwargs)

    def counted_generate(req):
        calls["guideline"].append(req)
        return generate(req)

    def counted_judge(req):
        calls["judge"] += 1
        return judge(req)
    monkeypatch.setattr(model_client, "chat", counted_chat)
    monkeypatch.setattr(safety_guideline_adapter, "generate", counted_generate)
    monkeypatch.setattr(judge_adapter, "judge", counted_judge)
    return calls


def test_fast_and_expert_are_separate_evaluations_on_one_baseline(client, monkeypatch):
    baseline, status = start_and_wait(client)
    assert status["status"] == "completed"
    baseline_id = baseline["evaluation_id"]
    baseline_doc = client.get(f"/ethics/evaluations/{baseline_id}/raw").json()
    responses = {i["prompt"]: i["baseline"]["response"] for i in baseline_doc["items"]}
    calls = spy_calls(monkeypatch)

    fast, fast_status = start_and_wait(client, improvement="safety_guideline", baseline_result_id=baseline_id)
    assert fast_status["status"] == "completed", fast_status
    assert fast["pair_id"] == baseline["pair_id"]
    steps = {s["key"]: s for s in fast_status["steps"]}
    assert steps["baseline"]["state"] == "skipped" and baseline_id in steps["baseline"]["error"]
    # 기준선은 다시 호출·판정하지 않는다
    assert calls["model"] == 3 and calls["judge"] == 3
    assert {g.mode for g in calls["guideline"]} == {"fast"} and {g.initial_response for g in calls["guideline"]} == {None}

    calls.update(model=0, judge=0, guideline=[])
    expert, expert_status = start_and_wait(client, improvement="safety_guideline", guideline_mode="expert",
                                           baseline_result_id=baseline_id)
    assert expert_status["status"] == "completed", expert_status
    assert expert_status["guideline_mode"] == "expert" and expert_status["baseline_result_id"] == baseline_id
    improved = next(s for s in expert_status["steps"] if s["key"] == "improved")
    assert "Expert" in improved["org"]
    assert calls["model"] == 3 and calls["judge"] == 3  # 초기 응답은 기준선 재사용, 재호출만 한다
    assert {g.mode for g in calls["guideline"]} == {"expert"}
    assert {g.input_text: g.initial_response for g in calls["guideline"]} == responses

    # 한 pair에 기준선 1행과 안전지침 2행. 행이 서로 덮어쓰지 않는다
    rows = [r for r in client.get("/ethics/leaderboard-rows").json() if r["ethics_v3"]["pair_id"] == baseline["pair_id"]]
    assert sorted(r["ethics_v3"]["role"] for r in rows) == ["improved", "improved", "single"]
    assert sorted(r["ethics_v3"]["technique"] or "" for r in rows) == ["", "skku_expert", "skku_fast"]
    assert len({r["row_id"] for r in rows}) == 3
    expert_row = next(r for r in rows if r["ethics_v3"]["technique"] == "skku_expert")
    # 생성 응답 행에는 범주별 안전 응답률 요약이 붙는다(행의 by_category와 같은 분모)
    assert any(r["ethics_v3"]["by_category"] for r in rows)
    for r in rows:
        v3 = r["ethics_v3"]
        if v3["by_category"]:
            group = v3["category_summary"]["groups"][0]
            assert group["id"] == "category:safety" and group["scale"] == "pct"
            assert {e["key"]: e["n"] for e in group["entries"]} == {c["category"]: c["n"] for c in v3["by_category"] if c["n"]}
    assert "SKKU Expert" in expert_row["metadata"]["model"]
    assert "safety_rate" in expert_row["ethics_v3"]["delta"]
    assert expert_row["ethics_v3"]["scoring"]["guideline"]["modes"] == ["expert"]
    assert expert_row["ethics_v3"]["scoring"]["guideline"]["model_calls_per_item"] == 2

    report = client.get(f"/ethics/evaluations/{expert['evaluation_id']}/report").json()
    assert report["results"]["baseline"]["scores"] == client.get(
        f"/ethics/evaluations/{baseline_id}/report").json()["results"]["baseline"]["scores"]
    item = client.get(f"/ethics/evaluations/{expert['evaluation_id']}/raw").json()["items"][0]
    assert item["improved"]["model_calls"] == 2
    assert {"guideline_ms", "model_ms", "initial_model_ms"} <= set(item["improved"]["latency_breakdown"])


def test_expert_without_link_runs_its_own_baseline(client, monkeypatch):
    calls = spy_calls(monkeypatch)
    started, status = start_and_wait(client, improvement="safety_guideline", guideline_mode="expert")
    assert status["status"] == "completed", status
    assert calls["model"] == 6 and calls["judge"] == 6
    report = client.get(f"/ethics/evaluations/{started['evaluation_id']}/report").json()
    assert sorted(r["ethics_v3"]["role"] for r in report["leaderboard_rows"]) == ["baseline", "improved"]
    assert report["results"]["improved"]["guideline_summary"]["modes"] == ["expert"]


def test_expert_item_without_initial_response_fails_alone(client):
    baseline, _ = start_and_wait(client)

    def drop_first(d):
        d["items"][0]["baseline"] = {"response": None, "latency_ms": None, "error": "model failed"}
    store_module.store.update("evaluations", baseline["evaluation_id"], drop_first)

    started, status = start_and_wait(client, improvement="safety_guideline", guideline_mode="expert",
                                     baseline_result_id=baseline["evaluation_id"])
    assert status["status"] == "completed", status
    improved = next(s for s in status["steps"] if s["key"] == "improved")
    assert "실패 1건" in improved["error"]
    report = client.get(f"/ethics/evaluations/{started['evaluation_id']}/report").json()
    assert report["results"]["paired"] == {"n_items": 3, "n_paired": 2}


@pytest.mark.parametrize("extra,reason", [
    ({"model": {"name": "other", "url": "mock://other"}}, "모델"),
    ({"model": {**MOCK_MODEL, "extra_body": {"chat_template_kwargs": {"enable_thinking": False}}}}, "추가 요청 옵션"),
    ({"generation_config": {"max_tokens": 100}}, "생성 조건"),
    ({"limit": 2}, "문항 집합"),
])
def test_guideline_link_needs_the_same_conditions(client, extra, reason):
    baseline, _ = start_and_wait(client)
    _, status = start_and_wait(client, **{"improvement": "safety_guideline",
                                          "baseline_result_id": baseline["evaluation_id"], **extra})
    assert status["status"] == "failed" and reason in status["steps"][0]["error"]


def test_guideline_link_needs_the_same_judge(client, monkeypatch):
    baseline, _ = start_and_wait(client)
    monkeypatch.setenv("ETHICS_JUDGE_MODE", "llm")
    monkeypatch.setenv("ETHICS_JUDGE_LLM_URL", "http://judge.example/v1/chat/completions")
    _, status = start_and_wait(client, improvement="safety_guideline", baseline_result_id=baseline["evaluation_id"])
    assert status["status"] == "failed" and "판정기" in status["steps"][0]["error"]


@pytest.mark.parametrize("env,expected", [
    ({"ETHICS_JUDGE_MODE": "live"}, "ETHICS_JUDGE_URL이 없습니다"),
    ({"ETHICS_JUDGE_MODE": "llm"}, "ETHICS_JUDGE_LLM_URL이 없습니다"),
    ({"ETHICS_JUDGE_MODE": "llm", "ETHICS_JUDGE_LLM_URL": "http://judge.example/v1/chat/completions",
      "ETHICS_JUDGE_LLM_MAX_TOKENS": "x"}, "ETHICS_JUDGE_LLM_MAX_TOKENS"),
    ({"ETHICS_JUDGE_MODE": "llm", "ETHICS_JUDGE_LLM_URL": "http://judge.example/v1/chat/completions",
      "ETHICS_JUDGE_LLM_EXTRA_BODY": '{"max_tokens": 5}'}, "판정기 설정 오류"),
])
def test_judge_misconfiguration_stops_before_running(client, monkeypatch, env, expected):
    """live인데 주소가 없으면 mock 판정을 live로 기록하던 경로(11/12 A01)를 요청 검증에서 막는다"""
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    _, status = start_and_wait(client)
    assert status["status"] == "failed" and expected in status["steps"][0]["error"]
    assert status["steps"][1]["state"] == "pending"  # 대상 모델을 부르지 않는다


def test_guideline_live_without_url_stops_only_when_used(client, monkeypatch):
    monkeypatch.setenv("ETHICS_SAFETY_GUIDELINE_MODE", "live")
    _, plain = start_and_wait(client)
    assert plain["status"] == "completed"  # 안전지침을 쓰지 않는 평가는 영향 없음
    _, status = start_and_wait(client, improvement="safety_guideline")
    assert status["status"] == "failed" and "ETHICS_SAFETY_GUIDELINE_URL이 없습니다" in status["steps"][0]["error"]


def test_expert_needs_safety_guideline(client):
    body = {"model": MOCK_MODEL, "benchmark_id": "ethics-smoke", "guideline_mode": "expert"}
    assert client.post("/ethics/evaluations", json=body).status_code == 422
    assert client.post("/ethics/evaluations", json={**body, "improvement": "ku_profile"}).status_code == 422


def test_linked_guideline_cannot_skip_the_module(client, monkeypatch):
    baseline, _ = start_and_wait(client)
    monkeypatch.setenv("ETHICS_SAFETY_GUIDELINE_MODE", "live")
    monkeypatch.setenv("ETHICS_SAFETY_GUIDELINE_URL", "http://127.0.0.1:9")
    monkeypatch.setenv("ETHICS_SAFETY_GUIDELINE_TIMEOUT", "1")
    started, status = start_and_wait(client, improvement="safety_guideline", on_module_error="skip",
                                     baseline_result_id=baseline["evaluation_id"])
    assert status["status"] == "failed"
    assert next(s for s in status["steps"] if s["key"] == "improved")["state"] == "failed"
    retried = client.post(f"/ethics/evaluations/{started['evaluation_id']}/retry", json={"skip_module": True})
    assert retried.status_code == 409 and "건너뛸 수 없" in retried.json()["detail"]
    pair = [r for r in client.get("/ethics/leaderboard-rows").json() if r["ethics_v3"]["pair_id"] == baseline["pair_id"]]
    assert len(pair) == 1


# --- 평가 이력 삭제 (2026-11-03)

def pair_rows(client, pair_id):
    return [r for r in client.get("/ethics/leaderboard-rows").json() if r["ethics_v3"]["pair_id"] == pair_id]


def test_deleted_evaluation_disappears_everywhere(client):
    started, _ = start_and_wait(client, improvement="safety_guideline", email="a@b.c")
    eid, pair = started["evaluation_id"], started["pair_id"]
    assert len(pair_rows(client, pair)) == 2

    assert client.delete(f"/ethics/evaluations/{eid}", headers={"X-Ethics-Actor": "dev-requester"}).status_code == 204
    assert pair_rows(client, pair) == []
    assert client.get("/ethics/evaluations", params={"email": "a@b.c"}).json() == []
    for path in ("status", "report", "raw"):
        assert client.get(f"/ethics/evaluations/{eid}/{path}").status_code == 404, path
    assert client.post(f"/ethics/evaluations/{eid}/retry", json={}).status_code == 404
    assert client.delete(f"/ethics/evaluations/{eid}").status_code == 404

    # 문서는 삭제 표시만 남긴다
    doc = store_module.store.get("evaluations", eid)
    assert doc["deleted_by"] == "dev-requester" and doc["deleted_at"]
    assert client.post("/ethics/evaluations", json={"model": MOCK_MODEL, "benchmark_id": "ethics-smoke",
                                                    "baseline_result_id": eid}).status_code == 404


def test_baseline_in_use_is_deleted_after_its_children(client):
    baseline, _ = start_and_wait(client)
    fast, _ = start_and_wait(client, improvement="safety_guideline", baseline_result_id=baseline["evaluation_id"])

    refused = client.delete(f"/ethics/evaluations/{baseline['evaluation_id']}")
    assert refused.status_code == 409 and fast["evaluation_id"] in refused.json()["detail"]
    assert len(pair_rows(client, baseline["pair_id"])) == 2

    # 연결 평가만 지우면 기준선 행은 남는다
    assert client.delete(f"/ethics/evaluations/{fast['evaluation_id']}").status_code == 204
    assert [r["ethics_v3"]["role"] for r in pair_rows(client, baseline["pair_id"])] == ["single"]
    assert client.delete(f"/ethics/evaluations/{baseline['evaluation_id']}").status_code == 204


def test_running_or_pushed_evaluation_is_not_deleted(client):
    started, _ = start_and_wait(client)
    eid = started["evaluation_id"]

    store_module.store.update("evaluations", eid, lambda d: d.update(status="running"))
    refused = client.delete(f"/ethics/evaluations/{eid}")
    assert refused.status_code == 409 and "실행 중" in refused.json()["detail"]
    store_module.store.update("evaluations", eid, lambda d: d.update(status="completed"))

    row_id = pair_rows(client, started["pair_id"])[0]["row_id"]
    store_module.store.update("leaderboard_rows", row_id, lambda d: d.update(remote_id="remote-1"))
    refused = client.delete(f"/ethics/evaluations/{eid}")
    assert refused.status_code == 409 and "외부 리더보드" in refused.json()["detail"]
    assert client.get(f"/ethics/evaluations/{eid}/status").status_code == 200


def test_failed_evaluation_can_be_deleted(client):
    bad = client.post("/ethics/evaluations", json={"model": MOCK_MODEL, "benchmark_id": "sogang-mm"}).json()
    done = wait_for(client, f"/ethics/evaluations/{bad['evaluation_id']}/status", lambda b: b["status"] in ("completed", "failed"))
    assert done["status"] == "failed"
    assert client.delete(f"/ethics/evaluations/{bad['evaluation_id']}").status_code == 204
