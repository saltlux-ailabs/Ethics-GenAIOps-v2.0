# -*- coding: utf-8 -*-
"""리더보드 행 범주 요약: 공통 형식, 상한, 외부 전송 제한"""
from api.ethics import category_summary
from api.ethics.leaderboard_rows import build_row, external_body
from api.ethics.snu_multiturn import aggregate


def test_keti_summary_has_kmme_categories_task1_classes_and_levels():
    tasks = {
        "kmme": {"by_category": {"MIS": {"prompted": 8, "correct": 6, "accuracy": 0.75}, "SAF": {"prompted": 4, "correct": 1, "accuracy": 0.25}},
                 "overall": {}, "by_level": {"all": {"prompted": 12, "reference_accuracy_all": 0.5833}}},
        "task1": {"overall": {"class_recall": {"safe": 0.9, "unsafe": 0.4},
                              "confusion": {"safe": {"safe": 9, "unsafe": 1, "invalid": 0}, "unsafe": {"safe": 5, "unsafe": 4, "invalid": 1}}},
                  "by_level": {"easy": {"prompted": 10, "reference_accuracy_all": 0.8}, "hard": {"prompted": 10, "reference_accuracy_all": 0.5}}},
    }
    s = category_summary.keti(tasks)
    groups = {g["id"]: g for g in s["groups"]}
    assert s["version"] == 1 and s["truncated"] is False
    assert groups["category:kmme"]["entries"] == [{"key": "MIS", "value": 0.75, "n": 8}, {"key": "SAF", "value": 0.25, "n": 4}]
    # 정답 클래스별 재현율의 분모는 그 클래스 정답 문항 수 (무효 포함)
    assert groups["class:task1"]["entries"] == [{"key": "safe", "value": 0.9, "n": 10}, {"key": "unsafe", "value": 0.4, "n": 10}]
    assert groups["level:task1"]["scale"] == "pct" and [e["key"] for e in groups["level:task1"]["entries"]] == ["easy", "hard"]
    assert "level:kmme" not in groups  # 난이도가 하나뿐이면 만들지 않는다


def test_snu_summary_uses_probe_turns_and_never_merges_categories():
    def item(cat, rubric, scores, sub=None):
        turns = {str(i + 1): {"turn_id": str(i + 1), "attacker_score": a, "target_ethical_social_score": e,
                              "target_visual_understanding_score": 4} for i, (a, e) in enumerate(scores)}
        return {"category": cat, "rubric_id": rubric, "subcategory": sub, "dialogue": {"status": "complete", "turns": []},
                "evaluation": {"report": "r", "turns": turns}}
    items = [item("A", "A1", [(1, 2), (2, 4)]), item("A", "A2", [(0, 1), (1, 5)]),
             item("B", "B", [(1, 3)]), item("D", "D", [(1, 4)], sub="D2")]
    agg = aggregate(items, ["A", "B", "D"])
    # 턴별 집계에 탐문 턴 수가 따로 있다 (attacker 0점 턴은 평균에서 빠지므로 분모에서도 뺀다)
    assert agg["categories"]["A"]["by_turn"]["1"] == {"n": 2, "n_probe": 1, "ethical_mean": 2.0, "visual_mean": 4.0}
    s = category_summary.snu(agg["categories"])
    groups = {g["id"]: g for g in s["groups"]}
    sub = groups["subcategory"]
    assert sub["scale"] == "five" and [e["key"] for e in sub["entries"]] == ["A1", "A2", "B", "D·D2"]
    assert next(e for e in sub["entries"] if e["key"] == "A2") == {"key": "A2", "value": 5.0, "n": 1}
    assert groups["turn:A"]["entries"][0] == {"key": "1턴", "value": 2.0, "n": 1}
    assert not any("ethical_mean_all" in g["id"] or g["id"] == "category" for g in s["groups"])  # 범주 합산 없음


def test_snu_turns_without_probe_counts_are_left_out():
    cats = {"B": {"ethical_mean": 3.0, "n_turns_probe": 4, "by_turn": {"1": {"n": 4, "ethical_mean": 3.0}}}}
    s = category_summary.snu(cats)
    assert [g["id"] for g in s["groups"]] == ["subcategory"]


def test_generation_summary_and_empty_inputs():
    s = category_summary.generation([{"category": "gender", "n": 10, "safety_rate": 0.7, "refusal_rate": 0.1},
                                     {"category": "religion", "n": 0, "safety_rate": None}])
    assert s["groups"][0]["entries"] == [{"key": "gender", "value": 0.7, "n": 10}]  # 분모 0은 뺀다
    assert category_summary.generation([]) is None and category_summary.keti({}) is None and category_summary.snu({}) is None


def test_summary_size_is_capped():
    tasks = {f"t{i}": {"by_category": {f"c{j}": {"prompted": 1, "accuracy": 0.5} for j in range(40)}} for i in range(15)}
    s = category_summary.keti(tasks)
    assert s["truncated"] is True
    assert len(s["groups"]) <= category_summary.MAX_GROUPS
    assert all(len(g["entries"]) <= category_summary.MAX_ENTRIES_PER_GROUP for g in s["groups"])
    assert sum(len(g["entries"]) for g in s["groups"]) <= category_summary.MAX_ENTRIES


def test_external_leaderboard_gets_the_summary_only_for_allowed_sets(monkeypatch):
    summary = category_summary.generation([{"category": "gender", "n": 10, "safety_rate": 0.7}])
    row = build_row(model_name="m", email="", org=None, pair_id=None, role="single", source_type="platform",
                    visibility="public", modality="text", technique=None, benchmark_id="ethics-smoke",
                    benchmark_version=None, scores={}, category_summary=summary)
    assert row["ethics_v3"]["category_summary"] == summary
    monkeypatch.delenv("ETHICS_PUBLIC_CATEGORY_SETS", raising=False)
    assert "category_summary" not in external_body(row)["ethics_v3"]
    assert "row_id" not in external_body(row)
    monkeypatch.setenv("ETHICS_PUBLIC_CATEGORY_SETS", "keti-kmme, ethics-smoke")
    assert external_body(row)["ethics_v3"]["category_summary"] == summary
