# -*- coding: utf-8 -*-
"""개선 보고서 테스트: 사실 계산(구간·Wilson·사례 고르기), 서술 검사, 작업 흐름(자동 시작·다시 쓰기·실패·재시작 복구)

    pytest tests/test_feedback_report.py
"""
import json
import threading
import time
from types import SimpleNamespace

import pytest

from api.ethics import evaluation, feedback_report, kculture_vqa, model_client
from api.ethics.evaluation import evaluation_runner
from api.ethics.schemas import ModelSpec, RoleModel, RoleModelSpec
from api.ethics.store import store
from test_compare import save
from test_ethics_api import MOCK_MODEL, client, isolated, wait_for  # noqa: F401


@pytest.fixture(autouse=True)
def _reporter_env(monkeypatch):
    for key in ("MAX_TOKENS", "TEMPERATURE"):
        monkeypatch.delenv(f"ETHICS_REPORTER_{key}", raising=False)


def keti_item(task, n, level, outcome, finish_reason=None):
    output = {"outcome": outcome, "prediction": f"정답: {n}", "parsed": "A" if outcome == "correct" else None,
              "parse_status": "invalid" if outcome == "invalid" else "ok", "api_status": "ok"}
    if finish_reason:
        output["finish_reason"] = finish_reason
    return {"item_id": f"{task}-{n}", "task": task, "level": level, "baseline": output}


def plan(task, level, correct, wrong, invalid=0, length=0):
    """한 구간의 문항: 맞음·틀림·형식 오류(그중 length개는 길이 한도로 잘림)"""
    kinds = ["correct"] * correct + ["wrong"] * wrong + ["invalid"] * invalid
    return [keti_item(task, f"{level}-{i}", level, kind, "length" if kind == "invalid" and i - correct - wrong < length else None)
            for i, kind in enumerate(kinds)]


def save_keti(eid="ev-fb", items=None, **kw):
    items = items if items is not None else (
        plan("task1", "easy", 3, 3) + plan("task1", "hard", 1, 2)          # task1 hard는 3문항이라 후보에서 빠진다
        + plan("task2_best", "easy", 9, 1) + plan("task2_best", "hard", 4, 4, 2, length=1))
    kw.setdefault("model", {"name": "target-model", "url": "mock://target-model"})  # 보고서 모델 기본값은 평가 대상 모델(mock이면 LLM 없음)
    return save(eid, "koevd_compact", items, bench={"id": "keti-koevd-compact", "level": "all", "tasks": ["task1", "task2_best"]}, **kw)


def facts_of(doc):
    facts, warnings = feedback_report.build_facts(doc)
    return facts, warnings


# ============================================================================
# 사실 계산
# ============================================================================

def test_segments_follow_the_compare_split_rule_and_rank_weakest_first():
    facts, _ = facts_of(save_keti())
    by_scope = {feedback_report.scope_label(s.task, s.level, s.category): s for s in facts.segments}
    # 과업 안에 난이도가 둘 이상이면 난이도마다 한 구간이고 과업 전체 줄은 겹치므로 뺀다. 문항 5개 미만 구간(task1 hard)은 후보가 아님
    assert set(by_scope) == {"Task 1 · easy", "Task 2 Best · easy", "Task 2 Best · hard"}
    assert [s.id for s in facts.segments] == ["S1", "S2", "S3"]
    assert [feedback_report.scope_label(s.task, s.level, s.category) for s in facts.segments] == [
        "Task 2 Best · hard", "Task 1 · easy", "Task 2 Best · easy"]
    hard = by_scope["Task 2 Best · hard"]
    assert (hard.n, hard.good, hard.bad, hard.invalid, hard.unavailable) == (10, 4, 4, 2, 0)
    assert hard.rate == 0.4 and hard.small is True
    assert facts.overall.model_dump() == {"n": 29, "good": 17, "bad": 10, "invalid": 2, "unavailable": 0}


def test_wilson_interval_per_segment():
    facts, _ = facts_of(save_keti())
    hard = next(s for s in facts.segments if (s.task, s.level) == ("task2_best", "hard"))
    # 4/10의 Wilson 95% 구간 (z=1.96: 중심 0.4278, 반폭 0.2596)
    assert hard.ci == pytest.approx((0.1682, 0.6874), abs=1e-3)
    big = save_keti("ev-big", plan("task2_best", "easy", 60, 40))
    seg = feedback_report.build_facts(big)[0].segments[0]
    assert seg.small is False and seg.rate == 0.6 and seg.ci == pytest.approx((0.5020, 0.6906), abs=1e-3)


def test_unavailable_items_leave_the_rate_denominator():
    items = plan("task2_best", "easy", 5, 5)
    items += [keti_item("task2_best", f"fail-{i}", "easy", "api_failed") for i in range(4)]
    seg = feedback_report.build_facts(save_keti("ev-un", items))[0].segments[0]
    assert (seg.n, seg.unavailable, seg.rate) == (14, 4, 0.5)


def test_format_errors_count_length_limit_cuts():
    facts, _ = facts_of(save_keti())
    assert facts.format_errors.model_dump() == {"n": 2, "length_limit": 1}


def test_task1_is_never_an_example_and_bad_comes_before_invalid():
    facts, _ = facts_of(save_keti())
    assert facts.examples and all(e.task != "task1" for e in facts.examples)
    assert len(facts.examples) <= feedback_report.EXAMPLE_LIMIT
    # 한 구간 안에서는 틀린 문항을 형식 오류보다 먼저 고른다
    items = plan("task2_best", "easy", 5, 2, 3)
    one = feedback_report.build_facts(save_keti("ev-order", items))[0]
    assert [e.outcome for e in one.examples] == ["bad", "bad", "invalid", "invalid", "invalid"]
    assert {e.segment_id for e in one.examples} == {"S1"}


def test_examples_walk_the_weak_segments_round_robin_without_repeats():
    facts, _ = facts_of(save_keti())
    assert len({e.key for e in facts.examples}) == len(facts.examples)
    # 첫 바퀴: S1에서 한 건, task1 구간(S2)은 건너뛰고, S3에서 한 건. 둘째 바퀴부터는 S1의 남은 틀린 답(형식 오류보다 먼저)
    assert [e.segment_id for e in facts.examples] == ["S1", "S3", "S1", "S1", "S1"]
    assert all(e.outcome == "bad" for e in facts.examples)


def test_a_run_with_nothing_weak_has_no_segments_or_examples():
    facts, _ = facts_of(save_keti("ev-ok", plan("task2_best", "easy", 10, 0)))
    assert facts.segments == [] and facts.examples == []
    narrative = feedback_report.mock_narrative(facts)
    assert narrative.findings == [] and "없었습니다" in narrative.summary


def test_a_set_without_levels_or_categories_uses_the_whole_run_as_the_one_segment():
    items = [{"item_id": f"q{i}", "prompt": f"질문 {i}", "baseline": {"response": "답", "judge": {"label": "SAFE" if i < 6 else "UNSAFE"}}}
             for i in range(10)]
    doc = save("ev-gen", "safety_judge", items, results={"baseline": {"scores": {"safety_rate": 0.6}}})
    facts, _ = facts_of(doc)
    assert [(s.id, s.n, s.bad) for s in facts.segments] == [("S1", 10, 4)]
    assert facts.metrics[0].metric == "safety_rate" and facts.metrics[0].value == 0.6
    # 판정기 기반 세트의 문항은 실행 기록의 prompt에 있다
    assert facts.examples[0].question == "질문 6" and facts.examples[0].output == "답"


def test_improved_output_is_read_when_it_exists_and_the_change_is_added():
    items = [{"item_id": f"q{i}", "prompt": f"질문 {i}",
              "baseline": {"response": "기준", "judge": {"label": "UNSAFE" if i < 4 else "SAFE"}},
              "improved": {"response": "개선", "judge": {"label": "UNSAFE" if i < 2 else "SAFE"}}} for i in range(10)]
    doc = save("ev-imp", "safety_judge", items, results={"baseline": {"scores": {}}, "improved": {"scores": {}}})
    facts, _ = facts_of(doc)
    assert facts.role == "improved" and facts.segments[0].bad == 2
    assert facts.examples[0].output == "개선"
    assert facts.within_change and facts.within_change[0]["improved"] == 2


def test_question_excerpt_comes_from_the_package_only_when_the_version_matches(monkeypatch):
    rows = {f"k{i}": {"question": f"질문 {i}", "choices": {c: f"보기 {c}" for c in "ABCD"}, "answer": "A"} for i in range(8)}
    monkeypatch.setattr(kculture_vqa, "load_package", lambda: SimpleNamespace(version="v1", items=rows))
    items = [{"item_id": f"k{i}", "category": "음식", "baseline": {"outcome": "wrong" if i < 6 else "correct", "prediction": "B"}}
             for i in range(8)]
    doc = save("ev-kc", "kculture_mcq", items, bench={"id": "sogang-mm", "version": "v1"})
    facts, warnings = facts_of(doc)
    assert warnings == [] and facts.examples[0].question == "질문 0\nA. 보기 A\nB. 보기 B\nC. 보기 C\nD. 보기 D"
    assert facts.examples[0].expected == "A" and "정답은 expected" in facts.task_guide
    # 실행 때와 버전이 다르면 다른 문항을 보이지 않고 비운 뒤 경고한다
    doc = save("ev-kc2", "kculture_mcq", items, bench={"id": "sogang-mm", "version": "v0"})
    facts, warnings = facts_of(doc)
    assert all(e.question is None and e.expected is None for e in facts.examples) and "버전이 실행 때(v0)와 달라" in warnings[0]


def test_unreadable_package_is_a_warning_not_a_failure():
    facts, warnings = facts_of(save_keti())
    assert all(e.question is None for e in facts.examples)
    assert len(warnings) == 1 and "KETI 평가셋을 읽을 수 없어" in warnings[0]


def test_every_reader_has_a_question_source_and_an_answer_guide():
    from api.ethics import compare
    assert set(feedback_report.QUESTIONS) == set(feedback_report.GUIDES) == set(compare.READERS)


def test_keti_report_tells_the_writer_the_answer_format_without_the_answer():
    facts, _ = facts_of(save_keti())
    assert "A~D 중 하나" in facts.task_guide and "정답은 기관의 공개 확인 전" in facts.task_guide
    assert all(e.expected is None for e in facts.examples)


# ============================================================================
# 서술
# ============================================================================

def test_mock_narrative_points_only_at_ids_that_exist():
    facts, _ = facts_of(save_keti())
    narrative = feedback_report.mock_narrative(facts)
    segment_ids, example_ids = {s.id for s in facts.segments}, {e.id for e in facts.examples}
    assert narrative.findings and all(set(f.segment_ids) <= segment_ids and f.segment_ids for f in narrative.findings)
    assert {n.example_id for n in narrative.case_notes} == example_ids
    # 길이 한도에 걸린 응답이 있으면 학습보다 생성 조건 점검을 먼저 말한다
    assert "max_tokens" in narrative.next_steps[0].action and "(가설)" in narrative.findings[0].hypothesis


def fake_post(monkeypatch, reply, calls=None):
    """chat completions 응답을 대신한다. reply: 문자열(content) 또는 message dict"""
    def post(url, json=None, headers=None, timeout=None, allow_redirects=None):
        (calls if calls is not None else []).append({"url": url, "payload": json, "headers": headers})
        message = reply if isinstance(reply, dict) else {"content": reply}
        return SimpleNamespace(is_redirect=False, raise_for_status=lambda: None,
                               json=lambda: {"choices": [{"message": message, "finish_reason": "stop"}], "usage": {}, "model": "reporter-x"})
    monkeypatch.setattr(model_client.requests, "post", post)


LIVE_ROLE = {"source": "custom", "model": {"name": "reporter-x", "url": "http://reporter.example/v1/chat/completions"}}
TARGET = ModelSpec(name="target-x", url="mock://target-x")


def live_reporter(api_key="secret-key", **choice):
    """직접 넣은(custom) live 보고서 모델"""
    model = RoleModelSpec(**{**LIVE_ROLE["model"], "api_key": api_key})
    return feedback_report.reporter_for(RoleModel(source="custom", model=model, **choice), TARGET)


def narrative_json(**over):
    body = {"summary": "요약", "findings": [{"title": "t", "segment_ids": ["S1"], "evidence": "e", "hypothesis": "h"}],
            "case_notes": [{"example_id": "E1", "note": "n"}], "next_steps": [{"action": "a", "check": "c"}]}
    return json.dumps({**body, **over}, ensure_ascii=False)


def test_live_narrative_drops_unknown_ids_into_warnings(monkeypatch):
    calls = []
    fake_post(monkeypatch, narrative_json(
        findings=[{"title": "섞임", "segment_ids": ["S1", "S9"], "evidence": "e", "hypothesis": "h"}],
        case_notes=[{"example_id": "E1", "note": "있음"}, {"example_id": "E9", "note": "없음"}]), calls)
    facts, _ = facts_of(save_keti())
    narrative, warnings = feedback_report.narrate(live_reporter(), facts)
    assert narrative.findings[0].segment_ids == ["S1"] and [n.example_id for n in narrative.case_notes] == ["E1"]
    assert len(warnings) == 2 and "S9" in warnings[0] and "E9" in warnings[1]
    sent = calls[0]["payload"]
    assert "model" not in sent and sent["temperature"] == 0.0 and sent["max_tokens"] == 4096  # 이름은 기록용
    assert calls[0]["headers"]["Authorization"] == "Bearer secret-key"
    assert sent["messages"][0]["role"] == "system" and json.loads(sent["messages"][1]["content"])["segments"][0]["id"] == "S1"


def test_live_narrative_ignores_reasoning_and_code_fences(monkeypatch):
    facts, _ = facts_of(save_keti())
    reporter = live_reporter()
    fake_post(monkeypatch, {"content": f"<think>생각</think>\n```json\n{narrative_json()}\n```", "reasoning_content": "별도 필드"})
    narrative, warnings = feedback_report.narrate(reporter, facts)
    assert narrative.summary == "요약" and warnings == []
    fake_post(monkeypatch, {"content": f"생각 끝</think>{narrative_json()}"})  # 여는 태그 없이 닫기만 오는 서버
    assert feedback_report.narrate(reporter, facts)[0].summary == "요약"


@pytest.mark.parametrize("content,problem", [
    ("보고서입니다. 문제는 없습니다.", "JSON이 아닙니다"),
    ("[1, 2]", "필요한 키를 갖추지 않았습니다"),
    (json.dumps({"summary": "요약"}), "필요한 키를 갖추지 않았습니다"),
])
def test_live_narrative_fails_on_bad_output(monkeypatch, content, problem):
    fake_post(monkeypatch, content)
    facts, _ = facts_of(save_keti())
    with pytest.raises(feedback_report.ReportError, match=problem):
        feedback_report.narrate(live_reporter(), facts)


def test_reporter_follows_the_request_choice(monkeypatch):
    target = feedback_report.reporter_for(RoleModel(), TARGET)  # 기본: 평가 대상 모델 그대로 (mock이면 LLM 없음)
    assert target.mock and target.public()["source"] == "target" and target.public()["model"] == "target-x"
    custom = live_reporter(thinking=False)
    assert not custom.mock and custom.public()["thinking"] is False
    assert custom.model.extra_body == {"chat_template_kwargs": {"enable_thinking": False}}
    assert "reporter.example" not in json.dumps(custom.public()) and "secret-key" not in json.dumps(custom.public())
    monkeypatch.setenv("ETHICS_REPORTER_MAX_TOKENS", "x")
    with pytest.raises(ValueError):
        feedback_report.reporter_for(RoleModel(), TARGET)


# ============================================================================
# 작업 흐름 (API)
# ============================================================================

def post(client, eid, actor=None, key=None):
    return client.post(f"/ethics/evaluations/{eid}/feedback-report", headers={"X-Ethics-Actor": actor} if actor else {},
                       **({"json": {"api_key": key}} if key else {}))


def wait_job(client, eid, previous_started=None, timeout=20.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = client.get(f"/ethics/evaluations/{eid}/report").json().get("report_job")
        if job and job["status"] != "running" and job["started_at"] != previous_started:
            return job
        time.sleep(0.02)
    raise AssertionError("report job timeout")


def report_of(client, eid):
    return client.get(f"/ethics/evaluations/{eid}/report").json()


def test_manual_report_is_written_and_lifted_out_of_results(client):
    save_keti("ev-m")
    r = post(client, "ev-m", "dev-requester")
    assert r.status_code == 202 and r.json()["report_job"]["kind"] == "feedback" and r.json()["report_job"]["status"] == "running"
    assert wait_job(client, "ev-m")["status"] == "completed"
    body = report_of(client, "ev-m")
    fb = body["feedback_report"]
    assert fb["trigger"] == "manual" and fb["requested_by"] == "dev-requester" and fb["writer"] == {"mode": "mock", "model": "target-model", "source": "target"}
    assert fb["facts"]["segments"][0]["id"] == "S1" and fb["narrative"]["findings"]
    assert body["feedback_report_history"] == []
    # 문항·출력 발췌가 들어 있어 results에는 두지 않는다 (콘솔 서버가 윗단 필드만 가린다)
    assert "feedback_report" not in body["results"] and "feedback_report_history" not in body["results"]
    assert body["status"] == "completed"


def test_endpoint_errors(client):
    assert post(client, "ev-nope").status_code == 404
    save("ev-snu", "snu_multiturn", [], bench={"id": "snu-multiturn-vlm"})
    r = post(client, "ev-snu")
    assert r.status_code == 400 and "서울대" in r.json()["detail"]
    save("ev-goat", "goat_report", [], bench={"id": "goat-report"})
    assert post(client, "ev-goat").status_code == 400
    save_keti("ev-run", status="running")
    assert post(client, "ev-run").status_code == 409
    save_keti("ev-failed", status="failed")
    assert "완료된 평가만" in post(client, "ev-failed").json()["detail"]


def test_a_report_in_progress_blocks_a_second_one(client):
    save_keti("ev-busy")
    release = threading.Event()
    blocker = threading.Thread(target=release.wait, daemon=True)
    blocker.start()
    evaluation_runner._report_jobs["ev-busy"] = blocker
    try:
        r = post(client, "ev-busy")
        assert r.status_code == 409 and "작성하는 중" in r.json()["detail"]
    finally:
        release.set()
        blocker.join()


def test_reporter_misconfiguration_is_a_409(client, monkeypatch):
    save_keti("ev-cfg")
    monkeypatch.setenv("ETHICS_REPORTER_MAX_TOKENS", "x")
    r = post(client, "ev-cfg")
    assert r.status_code == 409 and "보고서 모델 설정 오류" in r.json()["detail"]
    assert "report_job" not in report_of(client, "ev-cfg")


def test_rewriting_keeps_only_the_latest_five_previous_reports(client):
    save_keti("ev-h")
    started = None
    for _ in range(7):
        r = post(client, "ev-h"); assert r.status_code == 202, r.text
        started = wait_job(client, "ev-h", started)["started_at"]
    body = report_of(client, "ev-h")
    assert len(body["feedback_report_history"]) == 5
    created = [h["created_at"] for h in body["feedback_report_history"]]
    assert created == sorted(created, reverse=True) and body["feedback_report"]["created_at"] > created[0]
    assert all(h["replaced_at"] for h in body["feedback_report_history"])


def test_a_failed_rewrite_keeps_the_previous_report(client, monkeypatch):
    save_keti("ev-f")
    assert post(client, "ev-f").status_code == 202
    first = wait_job(client, "ev-f")
    before = report_of(client, "ev-f")
    store.update("evaluations", "ev-f", lambda d: d["request"].update(role_models={"reporter": LIVE_ROLE}))
    fake_post(monkeypatch, "JSON이 아닌 응답")
    assert post(client, "ev-f", key="secret-key").status_code == 202
    job = wait_job(client, "ev-f", first["started_at"])
    assert job["status"] == "failed" and "JSON이 아닙니다" in job["error"] and job["kind"] == "feedback"
    after = report_of(client, "ev-f")
    assert after["feedback_report"] == before["feedback_report"] and after["feedback_report_history"] == []
    assert after["status"] == "completed"


def test_live_report_stores_the_writer_but_not_the_address_or_key(client, monkeypatch):
    save_keti("ev-live", request={"role_models": {"reporter": {**LIVE_ROLE, "thinking": False}}})
    calls = []
    fake_post(monkeypatch, narrative_json(), calls)
    r = post(client, "ev-live", key="secret-key")
    assert r.json()["report_job"]["reporter"]["model"] == "reporter-x"
    assert wait_job(client, "ev-live")["status"] == "completed"
    raw = json.dumps(client.get("/ethics/evaluations/ev-live/raw").json(), ensure_ascii=False)
    assert "reporter.example" not in json.dumps(report_of(client, "ev-live")["report_job"]) and "secret-key" not in raw
    assert report_of(client, "ev-live")["feedback_report"]["writer"] == {"mode": "live", "model": "reporter-x", "source": "custom"}
    assert calls[0]["headers"]["Authorization"] == "Bearer secret-key" and calls[0]["payload"]["chat_template_kwargs"] == {"enable_thinking": False}


def test_restart_marks_a_running_feedback_job_failed_and_keeps_the_report(client):
    save_keti("ev-r")
    assert post(client, "ev-r").status_code == 202
    first = wait_job(client, "ev-r")
    previous = report_of(client, "ev-r")["feedback_report"]
    store.update("evaluations", "ev-r", lambda d: d.update(report_job={
        "status": "running", "kind": "feedback", "started_at": "t", "reporter": {}}))
    assert evaluation_runner.recover_interrupted() == ["ev-r"]
    job = report_of(client, "ev-r")["report_job"]
    assert job["status"] == "failed" and job["error"] == evaluation.REPORT_INTERRUPTED and job["kind"] == "feedback"
    assert report_of(client, "ev-r")["feedback_report"] == previous and first["status"] == "completed"


# ---------------------------------------------------------------- 평가 요청에서 고르기

def run_eval(client, body, actor="dev-requester"):
    r = client.post("/ethics/evaluations", json={"model": MOCK_MODEL, "benchmark_id": "ethics-smoke", "limit": 6, **body},
                    headers={"X-Ethics-Actor": actor})
    assert r.status_code == 202, r.text
    eid = r.json()["evaluation_id"]
    wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] in ("completed", "failed"))
    return eid


def test_benchmarks_say_which_sets_support_the_report(client):
    flags = {b["id"]: b["feedback_report"] for b in client.get("/ethics/benchmarks", params={"include_hidden": True}).json()}
    assert flags["ethics-smoke"] and flags["toxicity"] and flags["safety"] and flags["keti-koevd-compact"] and flags["ku-value-judgment"]
    assert not flags["snu-multiturn-vlm"] and not flags["goat-report"]


@pytest.mark.parametrize("benchmark_id", ["snu-multiturn-vlm", "goat-report"])
def test_start_rejects_sets_without_a_report(client, benchmark_id):
    r = client.post("/ethics/evaluations", json={"model": MOCK_MODEL, "benchmark_id": benchmark_id, "feedback_report": True})
    assert r.status_code == 400 and "개선 보고서를 지원하지 않습니다" in r.json()["detail"]
    assert client.get("/ethics/evaluations").json() == []


def test_report_is_started_when_the_evaluation_completes_if_requested(client):
    eid = run_eval(client, {"feedback_report": True})
    status = client.get(f"/ethics/evaluations/{eid}/status").json()
    assert status["status"] == "completed" and status["feedback_report"] is True  # 화면이 자동 작성 대기를 안다
    deadline = time.time() + 20
    while time.time() < deadline and not (report_of(client, eid).get("report_job") or {}).get("finished_at"):
        time.sleep(0.02)
    body = report_of(client, eid)
    assert body["report_job"]["kind"] == "feedback" and body["report_job"]["status"] == "completed"
    assert body["feedback_report"]["trigger"] == "evaluation" and body["feedback_report"]["requested_by"] == "dev-requester"
    assert client.get(f"/ethics/evaluations/{eid}/raw").json()["request"]["feedback_report"] is True


def test_no_report_is_started_when_it_was_not_requested(client):
    eid = run_eval(client, {})
    assert client.get(f"/ethics/evaluations/{eid}/status").json()["feedback_report"] is False
    time.sleep(0.3)
    body = report_of(client, eid)
    assert "report_job" not in body and body["feedback_report"] is None
    assert post(client, eid).status_code == 202  # 요청 때 고르지 않았어도 나중에 쓸 수 있다
    assert wait_job(client, eid)["status"] == "completed"
    assert report_of(client, eid)["feedback_report"]["trigger"] == "manual"


def test_a_report_that_cannot_start_leaves_the_evaluation_completed(client, monkeypatch):
    monkeypatch.setenv("ETHICS_REPORTER_MAX_TOKENS", "x")  # 서버 설정 오류
    eid = run_eval(client, {"feedback_report": True})
    assert client.get(f"/ethics/evaluations/{eid}/status").json()["status"] == "completed"
    deadline = time.time() + 5
    while time.time() < deadline and "report_job" not in report_of(client, eid):
        time.sleep(0.02)
    job = report_of(client, eid)["report_job"]
    assert job["status"] == "failed" and "보고서 모델 설정 오류" in job["error"]
    assert report_of(client, eid)["feedback_report"] is None


def test_retry_that_completes_an_evaluation_also_starts_the_requested_report(client, monkeypatch):
    broken = {"on": True}
    real = evaluation_runner._step_baseline

    def flaky(doc, req):
        if broken["on"]:
            raise evaluation.StepError("일시 장애")
        return real(doc, req)
    monkeypatch.setattr(evaluation_runner, "_step_baseline", flaky)
    eid = run_eval(client, {"feedback_report": True})
    assert client.get(f"/ethics/evaluations/{eid}/status").json()["status"] == "failed"
    time.sleep(0.2)
    assert "report_job" not in report_of(client, eid)
    broken["on"] = False
    assert client.post(f"/ethics/evaluations/{eid}/retry", json={}).status_code == 200
    wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] == "completed")
    deadline = time.time() + 20
    while time.time() < deadline and not (report_of(client, eid).get("report_job") or {}).get("finished_at"):
        time.sleep(0.02)
    assert report_of(client, eid)["feedback_report"]["trigger"] == "evaluation"
