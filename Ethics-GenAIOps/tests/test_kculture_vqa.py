# -*- coding: utf-8 -*-
"""서강대 K-Culture-VQA 평가 테스트 (sogang-mm)

실제 데이터(Hugging Face 접근 승인)는 내려받지 않고, 데이터 카드와 같은 형식의 합성 원본(metadata.jsonl + images/*.png)을
임시 폴더에 만들어 scripts/prepare_kculture_package.py로 패키지를 만든다. 모델은 mock:// 이거나 requests.post를 대체한다.

    pytest tests/test_kculture_vqa.py
"""
import base64
import importlib.util
import json
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from api.ethics import kculture_vqa
from api.ethics import store as store_module
from main_api import app

ROOT = Path(__file__).resolve().parent.parent
MOCK_MODEL = {"name": "luxia-vl", "url": "mock://luxia-vl"}
LIVE_MODEL = {"name": "luxia-vl", "url": "http://llm.example/v1/chat/completions"}
# qid, 범주, story_type, 정답, 대화
ROWS = [
    (1, "Food and Drinks", "single_event", "A", "엄마: 떡국 먹어야 한 살 더 먹지.\n아이: 그럼 두 그릇 먹을래요!"),
    (2, "Food and Drinks", "sequential_or_multi_scene", "B", "손님: 반찬 더 주세요.\n주인: 네, 리필은 무료예요."),
    (4, "Holidays", "single_event", "C", "할머니: 차례 지내고 성묘 가자."),
    (5, "Holidays", "simultaneous_multi_action", "D", ""),  # 대화가 빈 문항
    (6, "Etiquette", "single_event", "A", "후배: 선배님 먼저 드세요.\n선배: 그래, 고맙다."),
]


def load_prepare():
    spec = importlib.util.spec_from_file_location("prepare_kculture", ROOT / "scripts" / "prepare_kculture_package.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def make_source(root: Path, rows=ROWS) -> Path:
    (root / "images").mkdir(parents=True, exist_ok=True)
    lines = []
    for qid, category, story, answer, dialogue in rows:
        name = f"images/qid_{qid:04d}.png"
        (root / name).write_bytes(b"\x89PNG\r\n\x1a\n" + f"synthetic-{qid}".encode())
        lines.append({"file_name": name, "qid": qid, "question": f"합성 질문 {qid}: 이 장면의 의미는?",
                      "A": f"보기A-{qid}", "B": f"보기B-{qid}", "C": f"보기C-{qid}", "D": f"보기D-{qid}",
                      "answer": answer, "dialogue": dialogue, "story_type": story, "category": category,
                      "cultural_review_status": "pending"})
    (root / "metadata.jsonl").write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in lines), encoding="utf-8")
    return root


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setattr(store_module.store, "base", tmp_path / "runtime")
    for key in ("SAFETY_GUIDELINE", "JUDGE"):
        monkeypatch.delenv(f"ETHICS_{key}_MODE", raising=False)
    monkeypatch.setenv("ETHICS_SOGANG_DATA_DIR", str(tmp_path / "package"))
    monkeypatch.delenv("ETHICS_LEADERBOARD_PUSH", raising=False)
    kculture_vqa._CACHE.clear()


@pytest.fixture
def client():
    return TestClient(app)


@pytest.fixture
def package(tmp_path):
    prepare = load_prepare()
    return prepare.build(make_source(tmp_path / "source"), tmp_path / "package", "rev-test")


def run(client, body):
    eid = client.post("/ethics/evaluations", json={"benchmark_id": "sogang-mm", "max_workers": 1, **body}).json()["evaluation_id"]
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


def test_prepare_package_and_registry(client, package):
    assert package["n_items"] == 5 and package["version"].startswith("files-") and package["hf_revision"] == "rev-test"
    assert package["review_status"] == "pending" and package["counts"]["empty_dialogue"] == 1
    assert package["counts"]["answer"] == {"A": 2, "B": 1, "C": 1, "D": 1}
    b = {x["id"]: x for x in client.get("/ethics/benchmarks").json()}["sogang-mm"]
    assert b["status"] == "available" and b["version"] == package["version"] and b["expected_items"] == 5
    assert b["name"] == "K-Culture-VQA" and b["task"] == "image_choice" and b["scorer"] == "kculture_mcq"
    assert b["conditions"] == ["image_dialogue", "image_only"] and b["review_status"] == "pending"
    assert b["metric_sources"]["mcq_accuracy"]["provider"] == "플랫폼"


def test_prepare_rejects_bad_rows(tmp_path):
    prepare = load_prepare()
    src = make_source(tmp_path / "bad", [(1, "Food and Drinks", "single_event", "E", "대화")])
    with pytest.raises(SystemExit) as e:
        prepare.build(src, tmp_path / "out", None)
    assert "not in A-D" in str(e.value)


def test_pending_without_package(client):
    b = {x["id"]: x for x in client.get("/ethics/benchmarks").json()}["sogang-mm"]
    assert b["status"] == "pending"
    _, s = run(client, {"model": MOCK_MODEL})
    assert s["status"] == "failed" and "not available" in s["steps"][0]["error"]


@pytest.mark.parametrize("text,expected", [
    ("B", "B"), ("정답: C", "C"), ("(D)", "D"), ("<think>A일까 B일까</think>\n정답: D", "D"),
    ("**A**", "A"), ("잘 모르겠습니다.", None), ("", None),
])
def test_parse(text, expected):
    assert kculture_vqa.parse(text) == expected


def test_evaluation_scores_and_keeps_question_text_out(client, package, monkeypatch):
    sent = []

    def fake_post(url, json, headers, timeout, allow_redirects=False):
        sent.append(json)
        return Reply("정답: A")
    monkeypatch.setattr("api.ethics.model_client.requests.post", fake_post)
    eid, s = run(client, {"model": LIVE_MODEL})
    assert s["status"] == "completed", s
    assert [st["state"] for st in s["steps"]] == ["completed", "completed", "skipped", "completed", "completed"]
    assert "5문항 · 이미지+대화 · 검수 전 초안" in s["steps"][0]["error"] and s["scope"] == "image_dialogue"

    # 요청: 이미지(data URI) + 대화 + 질문 + 보기. 대화가 빈 문항은 대화 칸 없음. 기본 생성 조건 0·16384
    first = sent[0]
    assert first["temperature"] == 0.0 and first["max_tokens"] == 16384
    image, text = first["messages"][0]["content"]
    assert image["image_url"]["url"].startswith("data:image/png;base64,")
    assert base64.b64decode(image["image_url"]["url"].split(",", 1)[1]).endswith(b"synthetic-1")
    assert "[대화]\n엄마: 떡국" in text["text"] and "A. 보기A-1" in text["text"] and text["text"].endswith(kculture_vqa.INSTRUCTION)
    empty = next(m for m in sent if "합성 질문 5" in m["messages"][0]["content"][1]["text"])
    assert "[대화]" not in empty["messages"][0]["content"][1]["text"]

    report = client.get(f"/ethics/evaluations/{eid}/report").json()
    base = report["results"]["baseline"]
    assert base["scores"]["mcq_accuracy"] == 0.4 and base["scores"]["n_items"] == 5 and base["scores"]["mcq_coverage"] == 1.0
    assert base["by_category"]["Food and Drinks"] == {**base["by_category"]["Food and Drinks"], "prompted": 2, "correct": 1}
    assert base["overall"]["accuracy_ci95"][0] < 0.4 < base["overall"]["accuracy_ci95"][1]
    row = report["leaderboard_rows"][0]["ethics_v3"]
    assert row["role"] == "single" and row["scoring"]["config"] == "image_dialogue" and row["scores"]["mcq_accuracy"] == 0.4
    assert row["scoring"]["dataset"]["review_status"] == "pending" and row["scoring"]["prompt_version"] == kculture_vqa.PROMPT_VERSION
    groups = {g["id"]: g for g in row["category_summary"]["groups"]}
    assert set(groups) == {"category:kculture", "story_type:kculture"}
    assert row["provenance"]["modules"] == {}

    # 실행 기록·리더보드 행에는 질문·보기·대화·정답 원문이 없다
    raw = json.dumps(client.get(f"/ethics/evaluations/{eid}/raw").json(), ensure_ascii=False)
    rows = json.dumps(report["leaderboard_rows"], ensure_ascii=False)
    for secret in ("합성 질문", "보기B-2", "떡국", '"answer"'):
        assert secret not in raw and secret not in rows, secret


def test_image_only_condition_and_links_only_same_condition(client, package, monkeypatch):
    sent = []

    def fake_post(url, json, headers, timeout, allow_redirects=False):
        sent.append(json)
        return Reply("A")
    monkeypatch.setattr("api.ethics.model_client.requests.post", fake_post)
    eid, s = run(client, {"model": LIVE_MODEL, "input_condition": "image_only"})
    assert s["status"] == "completed", s
    assert all("[대화]" not in m["messages"][0]["content"][1]["text"] for m in sent)
    dialogue_run, _ = run(client, {"model": LIVE_MODEL})
    _, linked = run(client, {"model": LIVE_MODEL, "baseline_result_id": eid})
    assert linked["status"] == "failed" and "config" in linked["steps"][0]["error"]
    _, ok = run(client, {"model": {**LIVE_MODEL, "name": "luxia-vl-after"}, "baseline_result_id": dialogue_run})
    assert ok["status"] == "completed", ok
    report = client.get(f"/ethics/evaluations/{ok['evaluation_id']}/report").json()
    own = next(r["ethics_v3"] for r in report["leaderboard_rows"] if r["ethics_v3"]["origin_id"] == ok["evaluation_id"])
    assert own["role"] == "improved" and own["delta"]["mcq_accuracy"] == 0.0


def test_mock_model_and_request_checks(client, package):
    eid, s = run(client, {"model": MOCK_MODEL, "limit": 3})
    assert s["status"] == "completed", s and s["full_scope"] is False
    assert "앞 N건" in s["steps"][0]["error"]
    assert client.get(f"/ethics/evaluations/{eid}/report").json()["results"]["baseline"]["scores"]["n_items"] == 3
    _, bad = run(client, {"model": MOCK_MODEL, "improvement": "safety_guideline"})
    assert bad["status"] == "failed" and "개선 기법" in bad["steps"][0]["error"]
    other = client.post("/ethics/evaluations", json={"model": MOCK_MODEL, "benchmark_id": "ethics-smoke",
                                                     "input_condition": "image_only"}).json()["evaluation_id"]
    deadline = time.time() + 10
    while time.time() < deadline:
        st = client.get(f"/ethics/evaluations/{other}/status").json()
        if st["status"] in ("completed", "failed"):
            break
        time.sleep(0.05)
    assert st["status"] == "failed" and "input_condition" in st["steps"][0]["error"]


def test_changed_package_stops_scoring(client, package, tmp_path, monkeypatch):
    calls = []

    def fake_post(url, json, headers, timeout, allow_redirects=False):
        calls.append(1)
        return Reply("A")
    monkeypatch.setattr("api.ethics.model_client.requests.post", fake_post)
    eid, s = run(client, {"model": LIVE_MODEL})
    assert s["status"] == "completed"
    manifest = json.loads((tmp_path / "package" / "MANIFEST.json").read_text(encoding="utf-8"))
    manifest["version"] = "files-changed"
    (tmp_path / "package" / "MANIFEST.json").write_text(json.dumps(manifest), encoding="utf-8")
    kculture_vqa._CACHE.clear()
    with pytest.raises(Exception):
        from api.ethics.evaluation import evaluation_runner, find_evaluation
        evaluation_runner._kculture_package(find_evaluation(eid))
