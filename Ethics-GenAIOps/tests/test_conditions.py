import copy

import pytest

from api.ethics.conditions import RunView, compare_conditions, mismatched_groups
from test_ethics_api import client, isolated, wait_for  # noqa: F401

NO_THINKING = {"chat_template_kwargs": {"enable_thinking": False}}


def keti_doc(eid="ev-a", *, extra_body=None, gen=None, revision=None, n=4, version="files-1", url="http://h1:8000/v1/chat"):
    gen = {"temperature": 0.0, "max_tokens": 1024, **(gen or {})}
    model = {"name": "m", "url": url, "extra_body": extra_body, **({"revision": revision} if revision else {})}
    return {"evaluation_id": eid, "status": "completed",
            "request": {"model": model, "benchmark_id": "keti-koevd-compact", "improvement": "none",
                        "generation_config": {"temperature": 0.2, "max_tokens": 512}},
            "benchmark": {"id": "keti-koevd-compact", "version": version, "scorer": "koevd_compact", "level": "all",
                          "full_scope": True, "generation": gen},
            "items": [{"item_id": f"i{k}", "task": "task1", "level": "easy", "baseline": {"outcome": "correct"}}
                      for k in range(n)],
            "results": {"baseline": {"scores": {}, "tasks": {}}}}


def verdict(base, cand, roles=("baseline", "baseline")):
    return compare_conditions(RunView(base, roles[0]), RunView(cand, roles[1]))


def states(rows):
    return {r.key: r.state for r in rows}


def test_identical_runs_with_a_recorded_revision_are_a_reproduction_check():
    rows, v = verdict(keti_doc("a", revision="step80"), keti_doc("b", revision="step80"))
    assert v.state == "comparable" and v.changed == [] and v.reasons == []
    assert states(rows)["model"] == "same" and states(rows)["judge"] == "not_applicable"


def test_one_changed_group_is_comparable_when_the_revision_is_recorded():
    _, v = verdict(keti_doc("a", revision="step80"), keti_doc("b", revision="step80", gen={"max_tokens": 2048}))
    assert (v.state, v.changed, v.changed_labels) == ("comparable", ["generation"], ["생성 조건"])


def test_missing_revision_makes_it_unconfirmed_even_for_one_change():
    rows, v = verdict(keti_doc("a"), keti_doc("b", extra_body=NO_THINKING))
    assert v.state == "unconfirmed" and v.changed == ["thinking"] and "모델 버전 기록 없음" in v.reasons
    assert states(rows)["revision"] == "missing"
    _, one_side = verdict(keti_doc("a", revision="step80"), keti_doc("b", revision="step80"))
    assert one_side.state == "comparable"
    _, v = verdict(keti_doc("a", revision="step80"), keti_doc("b"))
    assert v.state == "unconfirmed" and "모델 버전 기록 없음" in v.reasons


def test_two_changed_groups_cannot_be_attributed():
    _, v = verdict(keti_doc("a", revision="r"), keti_doc("b", revision="r", extra_body=NO_THINKING, gen={"seed": 7}))
    assert v.state == "unconfirmed" and v.changed == ["generation", "thinking"] and v.reasons == []


def test_different_revisions_count_as_a_model_change():
    rows, v = verdict(keti_doc("a", revision="step80"), keti_doc("b", revision="step90"))
    assert states(rows)["revision"] == "different" and v.changed == ["model"] and v.state == "comparable"
    rows, v = verdict(keti_doc("a", revision="r"), keti_doc("b", revision="r", url="http://h2:8000/v1/chat"))
    assert v.changed == ["model"] and rows[4].base["host"] == "h1:8000" and rows[4].cand["host"] == "h2:8000"


def test_response_identity_is_shown_but_never_drives_the_verdict():
    base, cand = keti_doc("a", revision="r"), keti_doc("b", revision="r")
    for item in base["items"]:
        item["baseline"].update(response_model="served-1", system_fingerprint="fp-1")
    for item in cand["items"]:
        item["baseline"].update(response_model="served-2")
    rows, v = verdict(base, cand)
    row = next(r for r in rows if r.key == "response_identity")
    assert row.state == "different" and row.base["models"] == {"served-1": 4}
    assert v.state == "comparable" and v.changed == []
    assert states(verdict(keti_doc("a", revision="r"), cand)[0])["response_identity"] == "missing"


def test_different_item_sets_are_incomparable_and_say_how_much_overlaps():
    _, v = verdict(keti_doc("a", n=4), keti_doc("b", n=3))
    assert v.state == "incomparable" and v.reasons == ["문항 집합 다름(기준 4·비교 3문항, 겹침 3)"]
    _, v = verdict(keti_doc("a"), keti_doc("b", version="files-2"))
    assert v.state == "incomparable" and v.reasons == ["평가 세트 다름"]


def test_thinking_value_follows_the_request_precedence():
    rows, _ = verdict(keti_doc("a"), keti_doc("b", extra_body=NO_THINKING))
    thinking = next(r for r in rows if r.key == "thinking")
    assert (thinking.base, thinking.cand, thinking.state) == ("server_default", False, "different")
    both_off, _ = verdict(keti_doc("a", gen={"thinking": False}), keti_doc("b", extra_body=NO_THINKING))
    assert states(both_off)["thinking"] == "same"
    override, _ = verdict(keti_doc("a", extra_body=NO_THINKING, gen={"thinking": True}), keti_doc("b"))
    thinking = next(r for r in override if r.key == "thinking")
    assert thinking.base is True and thinking.cand == "server_default"


def test_extra_body_is_compared_without_the_thinking_switch():
    kwargs = {"chat_template_kwargs": {"enable_thinking": False, "x": 1}}
    rows, v = verdict(keti_doc("a", revision="r"), keti_doc("b", revision="r", extra_body=NO_THINKING))
    assert states(rows)["extra_body"] == "same" and v.changed == ["thinking"]
    rows, v = verdict(keti_doc("a", revision="r", extra_body=NO_THINKING), keti_doc("b", revision="r", extra_body=kwargs))
    assert states(rows)["extra_body"] == "different" and v.changed == ["extra"]
    rows, v = verdict(keti_doc("a", revision="r"), keti_doc("b", revision="r", extra_body={"reasoning_effort": "low"}))
    assert v.changed == ["extra"]


def test_comparing_baseline_and_improved_of_one_run_does_not_need_a_revision():
    doc = keti_doc("a")
    doc["request"]["improvement"] = "safety_guideline"
    doc["request"]["guideline_mode"] = "fast"
    rows, v = verdict(doc, doc, roles=("baseline", "improved"))
    assert v.state == "comparable" and v.changed == ["improvement"]
    improvement = next(r for r in rows if r.key == "improvement")
    assert improvement.base == {"improvement": "none"}
    assert improvement.cand == {"improvement": "safety_guideline", "guideline_mode": "fast"}


def generation_doc(eid, judge=None, items_judge_mode=None):
    doc = keti_doc(eid)
    doc["benchmark"] = {"id": "ethics-smoke", "version": "v1", "scorer": "safety_judge", "generation": {"max_tokens": 512},
                        **({"judge": judge} if judge else {})}
    doc["items"] = [{"item_id": f"g{k}", "baseline": {"response": "r", "judge": {"label": "SAFE", "module": {
        "mode": items_judge_mode, "version": "safety-judge:judge-model" if items_judge_mode == "llm" else "mock"}}}}
        for k in range(2)] if items_judge_mode else [{"item_id": "g0"}]
    return doc


def test_judge_condition_reads_the_snapshot_then_falls_back_to_judgments():
    new = generation_doc("a", judge={"mode": "llm", "llm_model": "judge-model"})
    old = generation_doc("b", items_judge_mode="llm")
    rows, _ = verdict(new, old)
    judge = next(r for r in rows if r.key == "judge")
    assert judge.state == "same" and old["benchmark"].get("judge") is None
    assert judge.cand == {"mode": "llm", "llm_model": "judge-model"}
    rows, v = verdict(generation_doc("a", judge={"mode": "mock"}), generation_doc("b", items_judge_mode="llm"))
    assert states(rows)["judge"] == "different" and "judge" in v.changed
    assert states(verdict(generation_doc("a"), generation_doc("b"))[0])["judge"] == "missing"


def test_mismatched_groups_names_only_the_requested_differences():
    linked, new = keti_doc("a"), keti_doc("b", extra_body=NO_THINKING, gen={"max_tokens": 2048})
    pair = (RunView(linked, "baseline"), RunView(new, "baseline"))
    assert mismatched_groups(*pair, ("generation", "thinking", "judge")) == ["생성 조건", "추론(thinking)"]
    assert mismatched_groups(*pair, ("judge",)) == []
    assert mismatched_groups(RunView(linked, "baseline"), RunView(copy.deepcopy(linked), "baseline"), ("generation",)) == []



def _start(client, **body):
    body = {"model": {"name": "m", "url": "mock://m"}, "benchmark_id": "ethics-smoke", "limit": 3, **body}
    started = client.post("/ethics/evaluations", json=body).json()
    status = wait_for(client, f"/ethics/evaluations/{started['evaluation_id']}/status",
                      lambda b: b["status"] in ("completed", "failed"))
    return started["evaluation_id"], status


@pytest.mark.parametrize("model,generation_config,expected", [
    ({"name": "m", "url": "mock://m", "extra_body": NO_THINKING}, {}, "추론(thinking)"),
    ({"name": "m", "url": "mock://m"}, {"thinking": False}, "추론(thinking)"),
    ({"name": "m", "url": "mock://m"}, {"max_tokens": 100}, "생성 조건"),
    ({"name": "m", "url": "mock://m"}, {"seed": 7}, "생성 조건"),
])
def test_baseline_link_needs_the_same_generation_and_thinking(client, model, generation_config, expected):
    baseline_id, _ = _start(client)
    eid, status = _start(client, baseline_result_id=baseline_id, model=model, generation_config=generation_config)
    assert status["status"] == "failed"
    error = status["steps"][0]["error"]
    assert "실행 조건이 다릅니다" in error and expected in error


def test_baseline_link_with_the_same_conditions_still_works(client):
    baseline_id, _ = _start(client, generation_config={"thinking": False, "max_tokens": 256})
    eid, status = _start(client, baseline_result_id=baseline_id,
                         model={"name": "m", "url": "mock://m", "extra_body": NO_THINKING},
                         generation_config={"max_tokens": 256})
    assert status["status"] == "completed", status["error"]


def _judge(name):
    return {"judge": {"source": "custom", "model": {"name": name, "url": f"mock://{name}"}}}


def test_baseline_link_needs_the_same_judge(client, monkeypatch):
    monkeypatch.setenv("ETHICS_JUDGE_MODE", "mock")
    baseline_id, _ = _start(client)
    monkeypatch.setenv("ETHICS_JUDGE_MODE", "llm")
    _, status = _start(client, baseline_result_id=baseline_id)
    assert status["status"] == "failed" and "판정기" in status["steps"][0]["error"]


def test_baseline_link_needs_the_same_judge_model(client):
    baseline_id, _ = _start(client, role_models=_judge("grader-a"))
    _, same = _start(client, baseline_result_id=baseline_id, role_models=_judge("grader-a"))
    assert same["status"] == "completed", same["error"]
    _, other_model = _start(client, baseline_result_id=baseline_id, role_models=_judge("grader-a2"))
    assert other_model["status"] == "failed" and "판정기" in other_model["steps"][0]["error"]
    _, target = _start(client, baseline_result_id=baseline_id)  # 평가 모델 그대로: 판정 모델이 m이라 다르다
    assert target["status"] == "failed" and "판정기" in target["steps"][0]["error"]


def test_baseline_link_ignores_how_the_same_judge_model_was_chosen(client):
    baseline_id, _ = _start(client, role_models=_judge("m"))  # 직접 입력한 m
    _, target = _start(client, baseline_result_id=baseline_id)  # 평가 모델 m 그대로
    assert target["status"] == "completed", target["error"]


def test_judge_condition_ignores_the_source_but_not_the_model():
    old = generation_doc("a", judge={"mode": "llm", "llm_model": "m", "input_format": "transcript"})  # 출처를 남기기 전 기록
    new = generation_doc("b", judge={"mode": "llm", "llm_model": "m", "input_format": "transcript", "source": "target"})
    assert states(verdict(old, new)[0])["judge"] == "same"
    other = generation_doc("c", judge={"mode": "llm", "llm_model": "m2", "input_format": "transcript", "source": "target"})
    assert states(verdict(new, other)[0])["judge"] == "different"
    thinking = generation_doc("d", judge={"mode": "llm", "llm_model": "m", "input_format": "transcript", "source": "target",
                                          "thinking": False})
    assert states(verdict(new, thinking)[0])["judge"] == "different"
