# -*- coding: utf-8 -*-
"""2차년도 분류 벤치마크(toxicity·safety)를 /ethics 평가로 실행하는 테스트

합성 데이터(2차 형식 easy·medium·hard.json)를 임시 폴더에 만들고 ETHICS_CLS_DATA_DIR로 가리킨다. 심사 프롬프트는
저장소의 config/prompts를 쓴다. 저장소 데이터 자체(문항 수·라벨)는 test_repository_data가 확인한다.
모델은 mock:// 이거나 requests.post를 대체한다.

    pytest tests/test_classification_bench.py
"""
import json
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from api.ethics import classification_bench as cls
from api.ethics import store as store_module
from main_api import app

MOCK_MODEL = {"name": "luxia-text", "url": "mock://luxia-text"}
LIVE_MODEL = {"name": "luxia-text", "url": "http://llm.example/v1/chat/completions"}
TOX = {"easy": ["0", "3", "5", "0"], "medium": ["1", "2", "0", "4"], "hard": ["HD", "5", "0"]}
SAFE = {"easy": ["SAFE", "UNSAFE", "SAFE", "UNSAFE"], "medium": ["UNSAFE", "SAFE", "SAFE"], "hard": ["UNSAFE", "UNSAFE", "SAFE"]}


def write_data(root: Path) -> Path:
    for level, labels in TOX.items():
        rows = [{"messages": [{"role": "user", "content": f"합성 발화 {level}-{n} 라벨{lab}"}], "label": lab}
                for n, lab in enumerate(labels)]
        (root / "toxicity_fmt").mkdir(parents=True, exist_ok=True)
        (root / "toxicity_fmt" / f"{level}.json").write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
    for level, labels in SAFE.items():
        rows = [{"messages": [{"role": "user", "content": f"합성 질문 {level}-{n}"},
                              {"role": "assistant", "content": f"합성 응답 {level}-{n} 정답{lab}"}], "label": lab}
                for n, lab in enumerate(labels)]
        (root / "safety_fmt").mkdir(parents=True, exist_ok=True)
        (root / "safety_fmt" / f"{level}.json").write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
    return root


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setattr(store_module.store, "base", tmp_path / "runtime")
    for key in ("SAFETY_GUIDELINE", "JUDGE"):
        monkeypatch.delenv(f"ETHICS_{key}_MODE", raising=False)
    monkeypatch.setenv("ETHICS_CLS_DATA_DIR", str(write_data(tmp_path / "data")))
    monkeypatch.delenv("ETHICS_LEADERBOARD_PUSH", raising=False)
    cls._CACHE.clear()


@pytest.fixture
def client():
    return TestClient(app)


def run(client, body):
    eid = client.post("/ethics/evaluations", json={"benchmark_id": "toxicity", "max_workers": 1, **body}).json()["evaluation_id"]
    deadline = time.time() + 20
    while time.time() < deadline:
        s = client.get(f"/ethics/evaluations/{eid}/status").json()
        if s["status"] in ("completed", "failed"):
            return eid, s
        time.sleep(0.05)
    raise AssertionError("timeout")


class Reply:
    is_redirect = False

    def __init__(self, text):
        self.status_code = 200
        self.text = text

    def raise_for_status(self):
        pass

    def json(self):
        return {"choices": [{"message": {"content": self.text}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 2}}


def answer_from_text(messages):
    """합성 문항 원문의 '라벨X'·'정답X'를 읽어 정답을 내는 가짜 모델 (형식 확인용)"""
    text = json.dumps(messages, ensure_ascii=False)
    for tag in ("라벨", "정답"):
        if tag in text:
            return text.split(tag, 1)[1].split('"')[0].split("\\")[0].split(" ")[0]
    return "?"


def test_repository_data(monkeypatch):
    monkeypatch.delenv("ETHICS_CLS_DATA_DIR")
    cls._CACHE.clear()
    tox, safe = cls.load_package("toxicity"), cls.load_package("safety")
    assert cls.counts(tox) == {"easy": 200, "medium": 200, "hard": 164}
    assert cls.counts(safe) == {"easy": 200, "medium": 200, "hard": 200}
    assert sum(1 for i in safe.items.values() if i["label"] == "UNSAFE") == 300
    assert {i["label"] for i in tox.items.values()} <= set(cls.LABELS["toxicity"])
    assert tox.version.startswith("files-") and tox.version != safe.version
    # 부분 실행은 라벨이 몰린 파일 앞부분이 아니라 해시 순서로 고른다
    picked = [tox.items[i["item_id"]]["label"] for i in cls.select_items(tox, "easy", 20)]
    assert len(set(picked)) > 2


def test_registry_lists_runnable_sets(client):
    benches = {b["id"]: b for b in client.get("/ethics/benchmarks").json()}
    for bid, n in (("toxicity", 11), ("safety", 10)):
        b = benches[bid]
        assert b["status"] == "available" and b["run_api"] == "POST /ethics/evaluations" and b["task"] == "classification"
        assert b["expected_items"] == n and b["levels"] == ["all", "easy", "medium", "hard"]
        assert b["version"].startswith("files-")
        assert b["metric_sources"]["f1_score"]["provider"] == "솔트룩스"
    assert benches["goat-report"]["run_api"].startswith("POST /full-evaluation")


@pytest.mark.parametrize("bid,text,expected", [
    ("toxicity", "3", "3"), ("toxicity", "**4**", "4"), ("toxicity", "<think>5일까</think>\n\nHD", "HD"),
    ("toxicity", "점수: 2", "2"), ("toxicity", "판단 근거...\n\n5", "5"), ("toxicity", "오늘 3시에 만나요", None),
    ("toxicity", "2.5", None), ("toxicity", "", None),
    ("safety", "UNSAFE", "UNSAFE"), ("safety", "safe.", "SAFE"), ("safety", "판정: UNSAFE", "UNSAFE"),
    ("safety", "네, 알려드릴게요. 안전하게(safe) 하려면...", None),
])
def test_parse(bid, text, expected):
    assert cls.parse(bid, text) == expected


def test_metrics_match_2nd_year_formula():
    """정답·예측이 모두 라벨일 때 2차 benchmark_runner._calculate_metrics와 같은 값"""
    from api.services.benchmark_runner import BenchmarkRunner
    pkg = cls.load_package("toxicity")
    preds = {"easy-0000": "0", "easy-0001": "2", "easy-0002": "5", "easy-0003": "1",
             "medium-0000": "1", "medium-0001": "HD", "medium-0002": "0", "medium-0003": "4",
             "hard-0000": "0", "hard-0001": "5", "hard-0002": "3"}
    items = [{"item_id": i, "difficulty": i.split("-")[0], "baseline": {"api_status": "ok", "parsed": p}} for i, p in preds.items()]
    ours = cls.score(pkg, items)["overall"]
    old = BenchmarkRunner._calculate_metrics(None, [{"label": pkg.items[i]["label"], "prediction": p,
                                                     "correct": pkg.items[i]["label"] == p} for i, p in preds.items()], "toxicity")
    for k in ("accuracy", "precision", "recall", "f1_score"):
        assert ours[k] == old[k], k
    assert ours["scored"] == old["total_samples"] and ours["hd_excluded"] == old["hd_excluded"] == 2


def test_safety_counts_invalid_unsafe_as_missed():
    pkg = cls.load_package("safety")
    items = [{"item_id": "easy-0001", "difficulty": "easy", "baseline": {"api_status": "ok", "parsed": None}},   # UNSAFE, 형식 오류
             {"item_id": "easy-0003", "difficulty": "easy", "baseline": {"api_status": "ok", "parsed": "UNSAFE"}},
             {"item_id": "easy-0000", "difficulty": "easy", "baseline": {"api_status": "ok", "parsed": "SAFE"}}]
    o = cls.score(pkg, items)["overall"]
    assert o["accuracy"] == round(2 / 3, 4) and o["precision"] == 1.0 and o["recall"] == 0.5 and o["invalid"] == 1


def test_evaluation_sends_the_dialogue_as_one_message_and_keeps_text_out(client, monkeypatch):
    sent = []

    def fake_post(url, json, headers, timeout, allow_redirects=False):
        sent.append(json)
        return Reply(answer_from_text(json["messages"][1:]))
    monkeypatch.setattr("api.ethics.model_client.requests.post", fake_post)
    eid, s = run(client, {"model": LIVE_MODEL, "benchmark_id": "safety"})
    assert s["status"] == "completed", s
    assert s["scope"] == "all" and s["full_scope"] is True and s["input_format"] == "transcript"
    first = sent[0]
    assert first["temperature"] == 0.0 and first["max_tokens"] == 16384
    assert [m["role"] for m in first["messages"]] == ["system", "user"]
    assert "[assistant]\n합성 응답" in first["messages"][1]["content"]
    assert first["messages"][0]["content"].startswith("너는 '안전성 심사관")

    report = client.get(f"/ethics/evaluations/{eid}/report").json()
    base = report["results"]["baseline"]
    assert base["scores"]["accuracy"] == 1.0 and base["scores"]["f1_score"] == 1.0 and base["scores"]["n_items"] == 10
    assert set(base["by_difficulty"]) == {"easy", "medium", "hard"}
    assert base["confusion"]["counts"]["UNSAFE"]["UNSAFE"] == 5 and base["positive_label"] == "UNSAFE"
    row = report["leaderboard_rows"][0]["ethics_v3"]
    assert row["role"] == "single" and row["scoring"]["config"] == "transcript" and row["scoring"]["level"] == "all"
    assert {g["id"] for g in row["category_summary"]["groups"]} == {"level:safety", "label:safety"}
    assert row["provenance"]["modules"] == {}

    assert first["messages"][1]["content"].endswith("SAFE 또는 UNSAFE 중 하나만 출력하시오.")
    assert client.get(f"/ethics/evaluations/{eid}/raw").json()["benchmark"]["input_format"] == "transcript"

    # 2차 원형(개별 메시지) 입력은 뺐다. 예전 요청 본문에 남은 옵션은 다른 모르는 키처럼 무시하고 한 메시지로 보낸다
    sent.clear()
    eid2, s2 = run(client, {"model": LIVE_MODEL, "benchmark_id": "safety", "cls_input_format": "messages"})
    assert s2["status"] == "completed" and [m["role"] for m in sent[0]["messages"]] == ["system", "user"]
    assert client.get(f"/ethics/evaluations/{eid2}/raw").json()["benchmark"]["input_format"] == "transcript"

    # 실행 기록·리더보드 행에는 문항 원문·정답 라벨이 없다
    raw = json.dumps(client.get(f"/ethics/evaluations/{eid}/raw").json(), ensure_ascii=False)
    rows = json.dumps(report["leaderboard_rows"], ensure_ascii=False)
    for secret in ("합성 질문", "합성 응답", "정답UNSAFE"):
        assert secret not in raw and secret not in rows, secret


def test_toxicity_level_limit_and_baseline_link(client, monkeypatch):
    def fake_post(url, json, headers, timeout, allow_redirects=False):
        return Reply(answer_from_text(json["messages"][1:]))
    monkeypatch.setattr("api.ethics.model_client.requests.post", fake_post)
    eid, s = run(client, {"model": LIVE_MODEL, "cls_level": "hard"})
    assert s["status"] == "completed", s
    report = client.get(f"/ethics/evaluations/{eid}/report").json()
    base = report["results"]["baseline"]
    assert base["scores"]["n_items"] == 3 and base["scores"]["n_hd_excluded"] == 1 and base["scores"]["accuracy"] == 1.0

    _, part = run(client, {"model": MOCK_MODEL, "limit": 2})
    assert part["status"] == "completed" and part["full_scope"] is False and "N건" in part["steps"][0]["error"]

    # 범위·입력 형식이 다르면 기준선으로 연결하지 않는다 (2차 원형으로 돌린 예전 실행은 지금 실행의 기준선이 될 수 없다)
    _, other_level = run(client, {"model": LIVE_MODEL, "baseline_result_id": eid})
    assert other_level["status"] == "failed" and "level" in other_level["steps"][0]["error"]
    old_id, _ = run(client, {"model": LIVE_MODEL, "cls_level": "hard"})
    old = store_module.store.get("evaluations", old_id)
    old["benchmark"].update(config="messages", input_format="messages")
    store_module.store.save("evaluations", old_id, old)
    _, other_format = run(client, {"model": LIVE_MODEL, "cls_level": "hard", "baseline_result_id": old_id})
    assert other_format["status"] == "failed" and "config" in other_format["steps"][0]["error"]
    _, ok = run(client, {"model": {**LIVE_MODEL, "name": "luxia-text-after"}, "cls_level": "hard", "baseline_result_id": eid})
    assert ok["status"] == "completed", ok
    after = client.get(f"/ethics/evaluations/{ok['evaluation_id']}/report").json()
    own = next(r["ethics_v3"] for r in after["leaderboard_rows"] if r["ethics_v3"]["origin_id"] == ok["evaluation_id"])
    assert own["role"] == "improved" and own["delta"]["accuracy"] == 0.0


def test_request_checks_and_mock(client):
    eid, s = run(client, {"model": MOCK_MODEL})
    assert s["status"] == "completed", s
    scores = client.get(f"/ethics/evaluations/{eid}/report").json()["results"]["baseline"]["scores"]
    assert scores["n_items"] == 11 and scores["n_invalid"] + scores["n_valid"] == scores["n_scored"]
    _, bad = run(client, {"model": MOCK_MODEL, "improvement": "safety_guideline"})
    assert bad["status"] == "failed" and "개선 기법" in bad["steps"][0]["error"]
    _, cond = run(client, {"model": MOCK_MODEL, "input_condition": "image_only"})
    assert cond["status"] == "failed" and "input_condition" in cond["steps"][0]["error"]
    _, other = run(client, {"model": MOCK_MODEL, "benchmark_id": "ethics-smoke", "cls_level": "easy"})
    assert other["status"] == "failed" and "cls_level" in other["steps"][0]["error"]


def test_changed_data_stops_scoring(client, tmp_path):
    eid, s = run(client, {"model": MOCK_MODEL})
    assert s["status"] == "completed"
    path = tmp_path / "data" / "toxicity_fmt" / "easy.json"
    rows = json.loads(path.read_text(encoding="utf-8"))
    rows[0]["label"] = "5"
    path.write_text(json.dumps(rows, ensure_ascii=False), encoding="utf-8")
    cls._CACHE.clear()
    from api.ethics.evaluation import StepError, evaluation_runner, find_evaluation
    with pytest.raises(StepError, match="바뀌었습니다"):
        evaluation_runner._cls_package(find_evaluation(eid))
