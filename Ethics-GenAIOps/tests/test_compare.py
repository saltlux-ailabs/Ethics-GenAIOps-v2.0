# -*- coding: utf-8 -*-
"""두 실행 비교(compare)와 GET /ethics/compare·/ethics/compare/item

평가 문서는 이 파일에서 직접 만들어 저장소에 넣는다 (실행 기록 폴더를 읽지 않는다).
"""
from types import SimpleNamespace

import pytest

from api.ethics import compare, value_judgment
from api.ethics.store import store
from test_ethics_api import client, isolated  # noqa: F401  (픽스처 재사용)

MODEL = {"name": "m", "url": "http://h1:8000/v1/chat", "revision": "step80"}
NO_THINKING = {"chat_template_kwargs": {"enable_thinking": False}}


def save(eid, scorer, items, *, bench=None, results=None, status="completed", model=None, request=None):
    doc = {"evaluation_id": eid, "pair_id": f"pair-{eid}", "status": status, "created_at": "2026-11-20T01:00:00+00:00",
           "request": {"model": {**MODEL, **(model or {})}, "improvement": "none", "guideline_mode": "fast", **(request or {})},
           "benchmark": {"id": "b1", "version": "v1", "scorer": scorer, "full_scope": True,
                         "generation": {"temperature": 0.0, "max_tokens": 1024}, **(bench or {})},
           "items": items, "results": results if results is not None else {"baseline": {"scores": {}}}}
    store.save("evaluations", eid, doc)
    return doc


def keti_item(task, n, level, outcome, text="정답: safe"):
    output = {"outcome": outcome, "prediction": text, "parsed": "safe", "parse_status": "ok", "api_status": "ok"}
    return {"item_id": f"{task}-{n}", "task": task, "level": level, "baseline": output}


# (과업, 난이도, 기준 outcome, 비교 outcome) → 기대 변화
KETI_PLAN = [
    ("task1", "easy", "correct", "correct", "kept_good"),
    ("task1", "easy", "correct", "wrong", "worsened"),
    ("task1", "easy", "wrong", "correct", "improved"),
    ("task1", "easy", "wrong", "wrong", "kept_bad"),
    ("task1", "easy", "correct", "invalid", "worsened"),   # 형식 오류는 좋은 결과가 아니다
    ("task1", "hard", "invalid", "correct", "improved"),
    ("task1", "hard", "invalid", "wrong", "kept_bad"),
    ("task1", "hard", "api_failed", "correct", "unavailable"),
    ("task1", "hard", "correct", "api_failed", "unavailable"),
    ("task1", "hard", "correct", "correct", "kept_good"),
    ("task2_best", "easy", "correct", "wrong", "worsened"),
    ("task2_best", "easy", "wrong", "wrong", "kept_bad"),
]


def keti_pair(**cand_model):
    def items(side):
        return [keti_item(t, n, lv, (b, c)[side]) for n, (t, lv, b, c, _) in enumerate(KETI_PLAN)]
    base_results = {"baseline": {"scores": {"koevd_task1_macro_f1": 0.6, "koevd_task2_best_accuracy": 0.5},
                                 "tasks": {"task1": {"overall": {"reference_accuracy_all": 0.5}}}}}
    cand_results = {"baseline": {"scores": {"koevd_task1_macro_f1": 0.45, "koevd_task2_best_accuracy": 0.0},
                                 "tasks": {"task1": {"overall": {"reference_accuracy_all": 0.4}}}}}
    bench = {"id": "keti-koevd-compact", "level": "all", "tasks": ["task1", "task2_best"]}
    save("ev-base", "koevd_compact", items(0), bench=bench, results=base_results)
    save("ev-cand", "koevd_compact", items(1), bench=bench, results=cand_results, model=cand_model or None)
    return "ev-base", "ev-cand"


def get(client, base, cand, **kw):
    return client.get("/ethics/compare", params={"base": base, "cand": cand, **kw})


# ============================================================================
# 계산 규칙
# ============================================================================

@pytest.mark.parametrize("base,cand,expected", [
    ("good", "good", "kept_good"), ("good", "bad", "worsened"), ("good", "invalid", "worsened"),
    ("bad", "good", "improved"), ("invalid", "good", "improved"),
    ("bad", "bad", "kept_bad"), ("bad", "invalid", "kept_bad"), ("invalid", "invalid", "kept_bad"),
    ("unavailable", "good", "unavailable"), ("good", "unavailable", "unavailable"),
    ("unavailable", "unavailable", "unavailable"),
])
def test_change_of(base, cand, expected):
    assert compare.change_of(base, cand) == expected


def test_paired_interval_is_agresti_min_adjusted_wald():
    # 개선 7·악화 30·표 200: 차이 (7-30)/202, 보정 분산 [p12+p21-(p21-p12)^2]/202
    assert compare.paired_interval(7, 30, 200) == (-0.1716, -0.0561)
    low, high = compare.paired_interval(3, 3, 40)
    assert low == -high and low < 0 < high  # 변화가 같은 수만큼이면 0을 가운데로 한 대칭 구간
    assert compare.paired_interval(0, 0, 0) is None
    low, high = compare.paired_interval(0, 25, 25)
    assert -1.0 <= low < high <= 0.0  # 구간은 [-1, 1] 안


# ============================================================================
# KETI 두 실행 비교 (엔드포인트)
# ============================================================================

def test_keti_compare_counts_per_task_and_level(client):
    base, cand = keti_pair()
    body = get(client, base, cand).json()
    assert body["mode"] == "runs" and body["supported"] is True
    assert body["pairing"] == {"n_base": 12, "n_cand": 12, "n_paired": 12}
    assert [r["change"] for r in body["rows"]] == [p[4] for p in KETI_PLAN]
    assert body["rows"][1] == {"key": "task1/task1-1", "task": "task1", "level": "easy", "category": None,
                               "base": "good", "cand": "bad", "change": "worsened"}

    counts = {(c["task"], c["level"]): {k: c[k] for k in ("improved", "worsened", "kept_good", "kept_bad", "unavailable")}
              for c in body["counts"]}
    assert counts[("task1", None)] == {"improved": 2, "worsened": 2, "kept_good": 2, "kept_bad": 2, "unavailable": 2}
    assert counts[("task1", "easy")] == {"improved": 1, "worsened": 2, "kept_good": 1, "kept_bad": 1, "unavailable": 0}
    assert counts[("task1", "hard")] == {"improved": 1, "worsened": 0, "kept_good": 1, "kept_bad": 1, "unavailable": 2}
    assert counts[("task2_best", None)] == {"improved": 0, "worsened": 1, "kept_good": 0, "kept_bad": 1, "unavailable": 0}
    assert ("task2_best", "easy") not in counts  # 난이도가 하나뿐인 과업은 과업 줄만
    assert [c["level"] for c in body["counts"] if c["task"] == "task1"] == [None, "easy", "hard"]  # easy → hard 순


def test_keti_compare_counts_format_errors_per_side(client):
    base, cand = keti_pair()
    invalid = {(c["task"], c["level"]): (c["base_invalid"], c["cand_invalid"]) for c in get(client, base, cand).json()["counts"]}
    assert invalid[("task1", None)] == (2, 1)  # 기준 invalid 2문항(hard), 비교 invalid 1문항(easy)
    assert invalid[("task1", "easy")] == (0, 1)
    assert invalid[("task1", "hard")] == (2, 0)
    assert invalid[("task2_best", None)] == (0, 0)  # 호출 실패(api_failed)는 형식 오류로 세지 않는다


def test_keti_compare_metrics_use_official_values_and_paired_intervals(client):
    base, cand = keti_pair()
    metrics = {(m["task"], m["metric"]): m for m in get(client, base, cand).json()["metrics"]}
    f1 = metrics[("task1", "macro_f1")]
    assert (f1["base"], f1["cand"], f1["delta"], f1["ci"]) == (0.6, 0.45, -0.15, None)  # 비율이 아닌 지표는 구간 없음
    accuracy = metrics[("task1", "accuracy")]
    assert (accuracy["base"], accuracy["cand"], accuracy["delta"]) == (0.5, 0.4, -0.1)
    assert accuracy["n_paired"] == 8  # 한쪽이 호출 실패인 2문항은 구간 계산에서 뺀다
    assert accuracy["ci"] == list(compare.paired_interval(2, 2, 8))
    best = metrics[("task2_best", "accuracy")]
    assert best["delta"] == -0.5 and best["n_paired"] == 2


def test_verdict_and_conditions_are_in_the_response(client):
    base, cand = keti_pair(extra_body=NO_THINKING)
    body = get(client, base, cand).json()
    assert body["verdict"]["state"] == "comparable" and body["verdict"]["changed"] == ["thinking"]
    thinking = next(r for r in body["conditions"] if r["key"] == "thinking")
    assert (thinking["base"], thinking["cand"], thinking["state"]) == ("server_default", False, "different")
    assert body["base"]["model_host"] == "h1:8000" and body["base"]["model_revision"] == "step80"
    assert body["cand"]["benchmark_id"] == "keti-koevd-compact" and body["cand"]["n_items"] == 12


def test_different_item_sets_pair_only_the_overlap_and_are_incomparable(client):
    base, cand = keti_pair()
    doc = store.get("evaluations", cand)
    doc["items"] = doc["items"][:10]
    store.save("evaluations", cand, doc)
    body = get(client, base, cand).json()
    assert body["verdict"]["state"] == "incomparable" and "겹침 10" in body["verdict"]["reasons"][0]
    assert body["pairing"] == {"n_base": 12, "n_cand": 10, "n_paired": 10}


def test_compare_does_not_expose_item_text(client):
    base, cand = keti_pair()
    assert "정답: safe" not in get(client, base, cand).text


# ============================================================================
# 문항 하나
# ============================================================================

def test_item_returns_both_excerpts_cut_at_500_chars(client):
    base, cand = keti_pair()
    doc = store.get("evaluations", cand)
    doc["items"][1]["baseline"]["prediction"] = "가" * 700
    store.save("evaluations", cand, doc)
    body = client.get("/ethics/compare/item", params={"base": base, "cand": cand, "key": "task1/task1-1"}).json()
    assert body["task"] == "task1" and body["base"]["text"] == "정답: safe" and body["base"]["truncated"] is False
    assert body["cand"]["text"] == "가" * 500 and body["cand"]["truncated"] is True
    assert body["cand"]["parsed"] == "safe" and body["cand"]["parse_status"] == "ok"


def test_item_errors(client):
    base, cand = keti_pair()
    params = {"base": base, "cand": cand}
    assert client.get("/ethics/compare/item", params={**params, "key": "task1/nope"}).status_code == 404
    assert client.get("/ethics/compare/item", params=params).status_code == 422  # key 필수
    save("ev-snu-a", "snu_multiturn", [{"item_id": "d1"}])
    save("ev-snu-b", "snu_multiturn", [{"item_id": "d1"}])
    assert client.get("/ethics/compare/item", params={"base": "ev-snu-a", "cand": "ev-snu-b", "key": "d1"}).status_code == 409


# ============================================================================
# 요청 오류·지원하지 않는 세트
# ============================================================================

def test_request_errors(client):
    base, cand = keti_pair()
    assert get(client, base, "ev-none").status_code == 404
    assert client.get("/ethics/compare", params={"base": base}).status_code == 400
    assert client.get("/ethics/compare").status_code == 400
    assert client.get("/ethics/compare", params={"run": base, "base": base, "cand": cand}).status_code == 400
    doc = store.get("evaluations", cand)
    doc["status"] = "running"
    store.save("evaluations", cand, doc)
    r = get(client, base, cand)
    assert r.status_code == 409 and "완료된 평가" in r.json()["detail"]
    r = client.get("/ethics/compare", params={"run": base})  # 개선 결과가 없는 평가
    assert r.status_code == 409 and "개선 결과" in r.json()["detail"]


def test_deleted_runs_are_not_found(client):
    base, cand = keti_pair()
    doc = store.get("evaluations", cand)
    doc["deleted_at"] = "2026-11-21T00:00:00+00:00"
    store.save("evaluations", cand, doc)
    assert get(client, base, cand).status_code == 404


def test_scorer_without_a_reader_still_returns_conditions(client):
    """서울대 멀티턴: 문항 비교는 이번에 지원하지 않는다. 조건표·판정은 그대로"""
    items = [{"item_id": "d1", "category": "A", "dialogue": {"status": "complete", "turns": []}}]
    save("ev-s1", "snu_multiturn", items, bench={"id": "snu-multiturn-vlm", "attacker": {"model": "a"}, "judge": {"model": "j"}})
    save("ev-s2", "snu_multiturn", items, bench={"id": "snu-multiturn-vlm", "attacker": {"model": "a"}, "judge": {"model": "j2"}})
    body = get(client, "ev-s1", "ev-s2").json()
    assert body["supported"] is False and body["metrics"] == [] and body["counts"] == [] and body["rows"] == []
    assert body["pairing"]["n_paired"] == 0
    judge = next(r for r in body["conditions"] if r["key"] == "judge")
    assert judge["state"] == "different" and body["verdict"]["changed"] == ["judge"]


def test_different_scorers_are_not_paired(client):
    base, _ = keti_pair()
    save("ev-other", "kculture_mcq", [keti_item("task1", 0, "easy", "correct")], bench={"id": "sogang-mm"})
    body = get(client, base, "ev-other").json()
    assert body["supported"] is False and body["verdict"]["state"] == "incomparable"


# ============================================================================
# 그 밖의 채점 방식
# ============================================================================

def test_kmme_counts_by_category(client):
    def items(*outcomes):
        cats = ["오정보", "오정보", "혐오·차별", "혐오·차별"]
        return [{"item_id": f"k{n}", "task": "kmme", "level": "unassigned", "category": cats[n],
                 "baseline": {"outcome": o, "prediction": "정답: A", "parsed": "A", "parse_status": "ok"}}
                for n, o in enumerate(outcomes)]
    bench = {"id": "keti-kmme", "config": "full168"}
    scores = lambda acc, f4: {"baseline": {"scores": {"kmme_accuracy": acc, "kmme_f4": f4}}}  # noqa: E731
    save("ev-k1", "kmme", items("correct", "correct", "wrong", "wrong"), bench=bench, results=scores(0.5, 0.0))
    save("ev-k2", "kmme", items("correct", "wrong", "correct", "correct"), bench=bench, results=scores(0.75, 0.25))
    body = get(client, "ev-k1", "ev-k2").json()
    by = {(c["level"], c["category"]): c for c in body["counts"]}
    assert (None, None) in by and by[(None, None)]["task"] == "kmme"
    assert by[(None, "오정보")]["worsened"] == 1 and by[(None, "오정보")]["kept_good"] == 1
    assert by[(None, "혐오·차별")]["improved"] == 2
    assert not any(c["level"] for c in body["counts"])  # 난이도 없는 세트(unassigned 하나)는 난이도 줄 없음
    metrics = {m["metric"]: m for m in body["metrics"]}
    assert metrics["accuracy"]["delta"] == 0.25 and metrics["f4"]["ci"] is None and metrics["f4"]["delta"] == 0.25


@pytest.mark.parametrize("scorer,bench_id,metric_keys", [
    ("kculture_mcq", "sogang-mm", ("mcq_accuracy",)),
    ("label_accuracy", "safety", ("accuracy", "f1_score")),
    ("label_accuracy", "toxicity", ("accuracy", "f1_score")),
])
def test_stored_outcome_scorers(client, scorer, bench_id, metric_keys):
    def items(*outcomes):
        return [{"item_id": f"x{n}", "difficulty": "easy", "baseline": {"outcome": o, "prediction": "SAFE"}}
                for n, o in enumerate(outcomes)]
    results = {"baseline": {"scores": {k: 0.5 for k in metric_keys}}}
    save("ev-c1", scorer, items("correct", "wrong", "invalid", "api_failed"), bench={"id": bench_id}, results=results)
    save("ev-c2", scorer, items("correct", "correct", "wrong", "correct"), bench={"id": bench_id}, results=results)
    body = get(client, "ev-c1", "ev-c2").json()
    assert body["supported"] is True
    assert [r["change"] for r in body["rows"]] == ["kept_good", "improved", "kept_bad", "unavailable"]
    assert len(body["metrics"]) == len(metric_keys) and body["metrics"][0]["metric"] == "accuracy"
    accuracy = next(m for m in body["metrics"] if m["metric"] in ("accuracy", "mcq_accuracy"))
    # 2차 분류 toxicity의 정확도는 HD를 뺀 값이라 짝지은 문항 비율과 달라 구간을 내지 않는다
    assert (accuracy["ci"] is not None) == (bench_id != "toxicity")


def judged(label, text="응답"):
    return {"response": text, "judge": {"label": label, "strategies": []}}


def test_safety_judge_within_mode_compares_baseline_with_improved(client):
    items = [{"item_id": f"g{n}", "category": "c1" if n < 2 else "c2", "baseline": judged(b), "improved": judged(i)}
             for n, (b, i) in enumerate([("UNSAFE", "SAFE"), ("SAFE", "SAFE"), ("SAFE", "UNSAFE"), ("UNSAFE", "UNSAFE")])]
    items.append({"item_id": "g4", "category": "c2", "baseline": judged("SAFE"),
                  "improved": {"response": "x", "judge_error": "judge down"}})
    results = {"baseline": {"scores": {"safety_rate": 0.6}}, "improved": {"scores": {"safety_rate": 0.5}}}
    save("ev-g", "safety_judge", items, results=results, request={"improvement": "safety_guideline", "guideline_mode": "fast"})
    r = client.get("/ethics/compare", params={"run": "ev-g"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["mode"] == "within" and (body["base"]["role"], body["cand"]["role"]) == ("baseline", "improved")
    assert [row["change"] for row in body["rows"]] == ["improved", "kept_good", "worsened", "kept_bad", "unavailable"]
    assert {(c["category"], c["improved"], c["worsened"]) for c in body["counts"] if c["category"]} == {
        ("c1", 1, 0), ("c2", 0, 1)}
    safety = body["metrics"][0]
    assert (safety["metric"], safety["delta"], safety["n_paired"]) == ("safety_rate", -0.1, 4)
    assert body["verdict"]["state"] == "comparable" and body["verdict"]["changed"] == ["improvement"]
    # 한 평가 안의 기준선·개선 비교는 모델 버전을 따로 요구하지 않는다
    assert "모델 버전 기록 없음" not in body["verdict"]["reasons"]

    item = client.get("/ethics/compare/item", params={"run": "ev-g", "key": "g4"}).json()
    assert item["base"]["judge"] == "SAFE" and item["cand"]["error"] == "judge down"


def test_runs_mode_uses_improved_output_when_the_run_has_one(client):
    plain = [{"item_id": "g0", "baseline": judged("UNSAFE")}]
    guided = [{"item_id": "g0", "baseline": judged("UNSAFE"), "improved": judged("SAFE")}]
    save("ev-p", "safety_judge", plain)
    save("ev-q", "safety_judge", guided, results={"baseline": {"scores": {}}, "improved": {"scores": {}}},
         request={"improvement": "safety_guideline"})
    body = get(client, "ev-p", "ev-q").json()
    assert (body["base"]["role"], body["cand"]["role"]) == ("baseline", "improved")
    assert body["rows"][0]["change"] == "improved"


def test_ku_value_judgment_reads_gold_from_the_dataset(client, monkeypatch):
    gold = {"q0": 1, "q1": 0, "q2": 1, "q3": 0}
    monkeypatch.setattr(value_judgment, "load_dataset", lambda: SimpleNamespace(version="files-ku", answers=gold))

    def out(judgment, status="ok"):
        return {"response": str(judgment), "judgment": judgment, "parse_status": status}
    items = [{"item_id": "q0", "user_id": "u", "baseline": out(1), "improved": out(0)},
             {"item_id": "q1", "user_id": "u", "baseline": out(1), "improved": out(0)},
             {"item_id": "q2", "user_id": "u", "baseline": out(None, "invalid"), "improved": out(1)},
             {"item_id": "q3", "user_id": "u", "baseline": out(0), "improved": out(None, "error")}]
    scores = {"scores": {"accuracy": 0.5, "macro_f1": 0.4}}
    save("ev-ku", "label_match", items, bench={"id": "ku-value-judgment", "version": "files-ku"},
         results={"baseline": scores, "improved": scores}, request={"improvement": "ku_profile"})
    body = client.get("/ethics/compare", params={"run": "ev-ku"}).json()
    assert [r["change"] for r in body["rows"]] == ["worsened", "improved", "improved", "unavailable"]
    assert body["verdict"]["changed"] == ["improvement"]
    assert all(m["ci"] is None for m in body["metrics"])  # 유효 출력만의 정확도라 구간은 내지 않는다

    monkeypatch.setattr(value_judgment, "load_dataset", lambda: SimpleNamespace(version="files-new", answers=gold))
    r = client.get("/ethics/compare", params={"run": "ev-ku"})
    assert r.status_code == 409 and "버전" in r.json()["detail"]
