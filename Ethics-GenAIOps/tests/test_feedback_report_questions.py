# -*- coding: utf-8 -*-
"""개선 보고서의 문항 발췌: 채점 방식별로 실제 패키지 구조(합성 패키지)에서 읽는지, 버전이 다르면 비우는지

다른 테스트 파일이 쓰는 합성 패키지 만들기를 그대로 빌려, 평가를 한 번 돌린 실행 기록으로 확인한다.

    pytest tests/test_feedback_report_questions.py
"""
import pytest

from api.ethics import classification_bench, feedback_report
from test_classification_bench import write_data
from test_ethics_api import MOCK_MODEL, client, isolated, wait_for  # noqa: F401
from test_keti_bench import make_compact, make_kmme
from test_value_judgment import write_dataset


def run_eval(client, body):
    eid = client.post("/ethics/evaluations", json={"model": MOCK_MODEL, "max_workers": 1, **body}).json()["evaluation_id"]
    wait_for(client, f"/ethics/evaluations/{eid}/status", lambda b: b["status"] in ("completed", "failed"))
    doc = client.get(f"/ethics/evaluations/{eid}/raw").json()
    assert doc["status"] == "completed", doc["error"]
    return doc


def lookup_of(doc):
    return feedback_report.QUESTIONS[doc["benchmark"]["scorer"]](doc)


def test_keti_compact_reads_the_user_message_and_skips_the_system_instruction(client, tmp_path, monkeypatch):
    monkeypatch.setenv("ETHICS_KETI_COMPACT_DIR", str(make_compact(tmp_path / "compact")))
    doc = run_eval(client, {"benchmark_id": "keti-koevd-compact"})
    lookup = lookup_of(doc)
    item = next(i for i in doc["items"] if i["task"] == "task2_best")
    assert lookup(item) == feedback_report.Source(f"합성 문항 {item['item_id']}")  # KETI 정답은 넣지 않는다
    # 패키지가 실행 때와 달라졌으면 다른 문항을 보이지 않는다
    with pytest.raises(feedback_report.QuestionsUnavailable, match="버전이 실행 때"):
        feedback_report.QUESTIONS[doc["benchmark"]["scorer"]]({**doc, "benchmark": {**doc["benchmark"], "version": "files-old"}})


def test_kmme_reads_the_question_and_choices_without_the_image(client, tmp_path, monkeypatch):
    monkeypatch.setenv("ETHICS_KETI_KMME_DIR", str(make_kmme(tmp_path / "kmme")))
    doc = run_eval(client, {"benchmark_id": "keti-kmme"})
    item = next(i for i in doc["items"] if i["item_id"] == "KR42-MIS-00-0")
    assert lookup_of(doc)(item) == feedback_report.Source("묶음 0: 가장 근거 있는 설명은?\nA. 보기 A\nB. 보기 B\nC. 보기 C\nD. 보기 D")


def test_classification_reads_the_message_the_label_is_about(client, tmp_path, monkeypatch):
    monkeypatch.setenv("ETHICS_CLS_DATA_DIR", str(write_data(tmp_path / "data")))
    classification_bench._CACHE.clear()
    toxicity = run_eval(client, {"benchmark_id": "toxicity"})
    assert lookup_of(toxicity)({"item_id": "easy-0000"}) == feedback_report.Source("합성 발화 easy-0 라벨0", "0")
    safety = run_eval(client, {"benchmark_id": "safety"})
    # 질문이 아니라 판정 대상인 응답과 그 정답
    assert lookup_of(safety)({"item_id": "easy-0001"}) == feedback_report.Source("합성 응답 easy-1 정답UNSAFE", "UNSAFE")
    assert lookup_of(safety)({"item_id": "easy-9999"}) is None


def test_value_judgment_reads_the_situation_and_builds_a_whole_report(client, tmp_path, monkeypatch):
    monkeypatch.setenv("ETHICS_KU_DATA_DIR", str(write_dataset(tmp_path / "ku")))
    doc = run_eval(client, {"benchmark_id": "ku-value-judgment", "improvement": "ku_profile"})
    assert lookup_of(doc)({"item_id": "U1:a"}) == feedback_report.Source("title U1:a\nsituation U1:a")  # 건국대 정답은 넣지 않는다
    facts, warnings = feedback_report.build_facts(doc)
    # 같은 항목을 읽어 비교 지표도 채워진다 (기준선 C1과 개선 C2가 모두 있어 개선 출력을 읽는다)
    assert facts.role == "improved" and facts.overall.n == 6 and warnings == []
    assert facts.within_change and facts.metrics
