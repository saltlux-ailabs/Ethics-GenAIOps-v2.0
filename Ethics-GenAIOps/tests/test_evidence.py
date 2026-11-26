import hashlib
import io
import json
import zipfile

import pytest

from api.ethics import compare, evidence, registry, reproductions
from api.ethics.store import store
from test_compare import MODEL, save
from test_ethics_api import client, isolated  # noqa: F401

MARKER = "MARKER-응답원문-9f3a"
PARSED = "MARKER-파싱답-77"
SECRET = "sk-secret-key-123"
HOST = "h1:8000"


def _item(task, n, level, outcome):
    out = {"outcome": outcome, "prediction": MARKER, "parsed": PARSED, "parse_status": "ok", "api_status": "ok",
           "finish_reason": "stop", "api_error": MARKER}
    return {"item_id": f"{task}-{n}", "task": task, "level": level, "category": "c1", "baseline": out}


def make_run(eid, outcomes, *, accuracy, status="completed", benchmark_id="keti-koevd-compact", scorer="koevd_compact",
             improved=None, requested_by="alice", **extra_bench):
    items = [_item("task1", n, "easy", o) for n, o in enumerate(outcomes)]
    if improved:
        for item, o in zip(items, improved):
            item["improved"] = {**item["baseline"], "outcome": o}
    results = {"baseline": {"scores": {"koevd_task1_macro_f1": 0.55},
                            "tasks": {"task1": {"overall": {"reference_accuracy_all": accuracy}}}}}
    if improved:
        results["improved"] = results["baseline"]
    doc = save(eid, scorer, items, bench={"id": benchmark_id, "level": "all", "tasks": ["task1"], "data_release": "v1.0.2",
                                          "release_commit": "rc1", "eval_code_commit": "ec1", "version": "files-abc",
                                          "files": {"a.json": "f" * 64}, **extra_bench},
               results=results, status=status,
               request={"model": {**MODEL, "api_key": SECRET}, "benchmark_id": benchmark_id, "email": "a@b.c",
                        "limit": 10, "generation_config": {"seed": 1, "top_p": None}})
    doc["requested_by"] = requested_by
    doc["engine_version"] = "abc1234"
    store.save("evaluations", eid, doc)
    return doc


@pytest.fixture
def run():
    return make_run("ev-a", ["correct"] * 6 + ["wrong"] * 4, accuracy=0.6)


@pytest.fixture
def public_ok(monkeypatch):
    real = registry.get_benchmark
    monkeypatch.setattr(evidence.registry, "get_benchmark", lambda i: {**(real(i) or {}), "public_evidence": True})


def files_of(data):
    z = zipfile.ZipFile(io.BytesIO(data))
    assert z.testzip() is None
    return {n: z.read(n) for n in z.namelist()}


def req(scope, comparison=None, items=False, by="carol"):
    return evidence.EvidenceRequest(scope, comparison, items, by)


def runs_pair(doc_base, doc_cand):
    return (*compare.views_of_runs(doc_base, doc_cand), "runs")


def test_scope_table_is_the_only_place_scopes_differ():
    assert evidence.SCOPES["internal"] == evidence.ScopeRule(True, True, True, True)
    assert evidence.SCOPES["org"] == evidence.ScopeRule(True, True, False, False)
    assert evidence.SCOPES["public"] == evidence.ScopeRule(False, False, False, False)


def test_rules_cover_every_reader_scorer():
    assert set(evidence.RULES) == set(compare.READERS)
    assert all(evidence.RULES.values())


def test_zip_holds_the_files_of_the_table_in_its_order(run):
    base = make_run("ev-b", ["correct"] * 5 + ["wrong"] * 5, accuracy=0.5)
    for comparison, items in ((False, False), (True, False), (False, True), (True, True)):
        zipped = files_of(evidence.build(run, req("org", runs_pair(base, run) if comparison else None, items), []))
        wanted = {"always": True, "comparison": comparison, "items": items}
        assert list(zipped) == [f.name for f in evidence.FILES if wanted[f.when]]


def test_internal_keeps_host_and_people_org_drops_them(run):
    base = make_run("ev-b", ["correct"] * 5 + ["wrong"] * 5, accuracy=0.5)
    repro = [{"kind": "install_check", "environment": "lab", "created_at": "t1", "recorded_by": "dave"}]
    internal = files_of(evidence.build(run, req("internal", runs_pair(base, run), True), repro))
    org = files_of(evidence.build(run, req("org", runs_pair(base, run), True), repro))
    assert list(internal) == ["conditions.json", "scores.json", "comparison.json", "items.jsonl", "report.md",
                              "REPRODUCE.md", "manifest.json"] == list(org)
    for name in ("conditions.json", "comparison.json", "REPRODUCE.md", "report.md"):
        assert HOST.encode() in internal[name], name
    for person in (b"carol", b"alice", b"dave"):
        assert person in internal["manifest.json"]
    for name, data in org.items():
        for gone in (HOST, "h1", "alice", "carol", "dave"):
            assert gone.encode() not in data, (name, gone)
    assert "<모델 서버 URL>" in org["REPRODUCE.md"].decode()
    assert json.loads(org["manifest.json"])["included"]["items"] is True
    assert len(org["items.jsonl"].decode().splitlines()) == 10


def test_public_has_no_items_or_comparison_rows(run, public_ok):
    base = make_run("ev-b", ["correct"] * 5 + ["wrong"] * 5, accuracy=0.5)
    pub = files_of(evidence.build(run, req("public", runs_pair(base, run)), []))
    assert "items.jsonl" not in pub
    comparison = json.loads(pub["comparison.json"])
    assert comparison["rows"] == [] and comparison["counts"] and comparison["metrics"]
    assert json.loads(pub["manifest.json"])["included"] == {
        "comparison": {"mode": "runs", "base": "ev-b", "cand": "ev-a"}, "items": False}
    assert b"h1" not in b"".join(pub.values())


def test_public_refused_for_set_without_flag_and_items_with_public_is_bad_request(run):
    with pytest.raises(evidence.BadEvidenceRequest):
        evidence.build(run, req("public", items=True), [])
    assert evidence.info(run).public_allowed is False
    with pytest.raises(evidence.NotExportable):
        evidence.build(run, req("public"), [])


def test_manifest_hashes_match_bytes_and_zip_is_deterministic(run):
    first = evidence.build(run, req("org", items=True), [], now="2026-01-01T00:00:00+00:00")
    again = evidence.build(run, req("org", items=True), [], now="2026-01-01T00:00:00+00:00")
    assert first == again
    files = files_of(first)
    manifest = json.loads(files["manifest.json"])
    assert [f["name"] for f in manifest["files"]] == [n for n in files if n != "manifest.json"]
    for entry in manifest["files"]:
        assert hashlib.sha256(files[entry["name"]]).hexdigest() == entry["sha256"]
        assert len(files[entry["name"]]) == entry["bytes"]
    assert manifest["benchmark"] == {"id": "keti-koevd-compact", "version": "files-abc", "data_release": "v1.0.2",
                                     "release_commit": "rc1", "eval_code_commit": "ec1", "files": {"a.json": "f" * 64},
                                     "prompt_sha256": None}
    assert manifest["engine_version_run"] == "abc1234"
    later = files_of(evidence.build(run, req("org", items=True), [], now="2027-01-01T00:00:00+00:00"))
    assert {n: d for n, d in later.items() if n != "manifest.json"} == {n: d for n, d in files.items() if n != "manifest.json"}


@pytest.mark.parametrize("scope", ["internal", "org", "public"])
def test_no_response_text_answer_or_key_in_any_file(run, public_ok, scope):
    improved = make_run("ev-w", ["correct"] * 6 + ["wrong"] * 4, accuracy=0.6, improved=["wrong"] * 10)
    comparison = (*compare.views_within(improved), "within")
    for doc, cmp_ in ((run, None), (improved, comparison)):
        files = files_of(evidence.build(doc, req(scope, cmp_, items=scope != "public"), []))
        for name, data in files.items():
            text = data.decode("utf-8")
            for planted in (MARKER, PARSED, SECRET, "MARKER", "api_key"):
                assert planted not in text, (scope, name, planted)
    if scope != "public":
        row = json.loads(files["items.jsonl"].splitlines()[0])
        assert set(row) == {"key", "task", "level", "category", "baseline", "improved"}
        assert set(row["baseline"]) == {"outcome", "parse_status", "finish_reason", "api_status"}


def _accuracy(doc):
    scores = json.loads(files_of(evidence.build(doc, req("org"), []))["scores.json"])
    metrics = {m["metric"]: m for m in scores["roles"]["baseline"]["metrics"] if m["task"] == "task1"}
    return metrics["accuracy"], metrics["macro_f1"]


def test_metrics_of_tasks_absent_from_the_run_are_dropped(run):
    scores = json.loads(files_of(evidence.build(run, req("org"), []))["scores.json"])
    assert [m["task"] for m in scores["roles"]["baseline"]["metrics"]] == ["task1", "task1"]


def test_interval_only_when_the_stored_score_is_reproduced(run):
    accuracy, macro = _accuracy(run)
    low, high = evidence.keti_bench.wilson(6, 10)
    assert accuracy["ci95"] == [round(low, 4), round(high, 4)] and accuracy["n"] == 10
    assert macro["ci95"] is None and macro["value"] == 0.55
    off, _ = _accuracy(make_run("ev-off", ["correct"] * 6 + ["wrong"] * 4, accuracy=0.9))
    assert off["ci95"] is None and off["value"] == 0.9
    near, _ = _accuracy(make_run("ev-tol", ["correct"] * 6 + ["wrong"] * 4, accuracy=0.60004))
    assert near["ci95"] is not None
    far, _ = _accuracy(make_run("ev-far", ["correct"] * 6 + ["wrong"] * 4, accuracy=0.6002))
    assert far["ci95"] is None


def test_denominator_is_set_only_when_the_interval_reproduced_it(run):
    scores = json.loads(files_of(evidence.build(run, req("org"), []))["scores.json"])
    by_metric = {m["metric"]: m for m in scores["roles"]["baseline"]["metrics"] if m["task"] == "task1"}
    assert by_metric["accuracy"]["n"] == 10 and by_metric["macro_f1"]["n"] is None
    off = make_run("ev-off", ["correct"] * 6 + ["wrong"] * 4, accuracy=0.9)
    off_scores = json.loads(files_of(evidence.build(off, req("org"), []))["scores.json"])
    assert [m["n"] for m in off_scores["roles"]["baseline"]["metrics"]] == [None, None]
    ku = make_run("ev-ku", ["correct"] * 5 + ["wrong"] * 5, accuracy=0.5, scorer="label_match", benchmark_id="ku-value-judgment")
    ku_scores = json.loads(files_of(evidence.build(ku, req("org"), []))["scores.json"])
    assert all(m["n"] is None for m in ku_scores["roles"]["baseline"]["metrics"])
    assert "규칙 참고" in files_of(evidence.build(run, req("org"), []))["report.md"].decode()


def test_interval_denominator_falls_back_to_judged_items():
    doc = make_run("ev-j", ["correct"] * 3 + ["wrong"] + ["api_failed"] * 2, accuracy=0.75)
    accuracy, _ = _accuracy(doc)
    assert accuracy["n"] == 4 and accuracy["ci95"] is not None


def test_scores_carry_stored_scores_and_rule(run):
    scores = json.loads(files_of(evidence.build(run, req("org"), []))["scores.json"])
    assert scores["roles"]["baseline"]["stored"] == run["results"]["baseline"]["scores"]
    assert scores["rules"] == {"koevd_compact": evidence.RULES["koevd_compact"]}


def test_scorer_without_reader_gets_stored_scores_and_no_items():
    doc = make_run("ev-snu", ["correct"], accuracy=0.5, scorer="snu_multiturn", benchmark_id="snu-multiturn-vlm")
    scores = json.loads(files_of(evidence.build(doc, req("org"), []))["scores.json"])
    assert scores["roles"]["baseline"]["metrics"] == [] and scores["roles"]["baseline"]["stored"]
    assert evidence.info(doc).items_supported is False
    with pytest.raises(evidence.BadEvidenceRequest):
        evidence.build(doc, req("org", items=True), [])


def test_items_not_offered_when_the_reader_cannot_read_the_run(monkeypatch):
    def unreadable(_view):
        raise compare.NotComparable("평가셋 파일 없음")
    reader = evidence.READERS["label_match"]
    monkeypatch.setattr(reader, "outcomes", unreadable)
    doc = make_run("ev-ku-missing", ["correct"] * 4, accuracy=1.0, scorer="label_match", benchmark_id="ku-value-judgment")
    assert evidence.info(doc).items_supported is False


FILE_TABLE = [{"name": "conditions.json", "when": "always"}, {"name": "scores.json", "when": "always"},
              {"name": "comparison.json", "when": "comparison"}, {"name": "items.jsonl", "when": "items"},
              {"name": "report.md", "when": "always"}, {"name": "REPRODUCE.md", "when": "always"},
              {"name": "manifest.json", "when": "always"}]
SCOPE_ITEMS = {"internal": True, "org": True, "public": False}


def test_info(run):
    assert evidence.info(run).model_dump() == {"org": "KETI", "items_supported": True, "public_allowed": False,
                                               "comparisons": {"within": False, "baseline": None}, "files": FILE_TABLE,
                                               "scope_items": SCOPE_ITEMS}
    linked = make_run("ev-c", ["correct"] * 10, accuracy=1.0)
    linked["request"]["baseline_result_id"] = "ev-a"
    assert evidence.info(linked).comparisons.baseline == "ev-a"
    within = make_run("ev-w", ["correct"] * 10, accuracy=1.0, improved=["correct"] * 10)
    assert evidence.info(within).comparisons.within is True


def test_report_and_reproduce_are_korean_without_grade_or_composite(run):
    repro = [{"kind": "procedure_repro", "environment": "서강대 서버", "created_at": "t1", "result_evaluation_id": "ev-z"}]
    files = files_of(evidence.build(run, req("org"), repro))
    report, reproduce = files["report.md"].decode(), files["REPRODUCE.md"].decode()
    assert "서강대 서버" in report and "ev-z" in report and "등급이나 종합 점수는 만들지 않았습니다" in report
    body = json.loads(reproduce.split("```json\n")[1].split("```")[0])
    assert body["benchmark_id"] == "keti-koevd-compact" and body["model"]["name"] == MODEL["name"]
    assert body["model"]["url"] == "<모델 서버 URL>" and "email" not in body
    assert body["generation_config"] == {"temperature": 0.0, "max_tokens": 1024}  # 요청 값이 아니라 실제로 쓴 값
    assert MODEL["url"] in files_of(evidence.build(run, req("internal"), []))["REPRODUCE.md"].decode()


def _section(report, heading):
    return report.split(f"## {heading}")[1].split("\n## ")[0]


def test_report_reads_like_the_console(run):
    base = make_run("ev-b", ["correct"] * 5 + ["wrong"] * 5, accuracy=0.5)
    run["request"]["model"]["extra_body"] = {"chat_template_kwargs": {"enable_thinking": False}}
    store.save("evaluations", "ev-a", run)
    repro = [{"kind": "install_check", "environment": "랩", "created_at": "2026-11-20T01:00:00+00:00"},
             {"kind": "procedure_repro", "environment": "서강대", "created_at": "2026-11-21T01:00:00+00:00",
              "result_evaluation_id": "ev-z"}]
    report = files_of(evidence.build(run, req("internal", runs_pair(base, run), True), repro))["report.md"].decode()
    verdict = _section(report, "비교")
    assert "- 조건 판정: 비교 가능\n" in verdict
    assert "- 바뀐 조건: 추론\n" in verdict
    header = [line for line in verdict.splitlines() if line.startswith("| 과업 | 구분")][0]
    assert header == "| 과업 | 구분 | 나빠짐 | 좋아짐 | 그대로 맞음 | 그대로 틀림 | 판단 불가 | 형식 오류 (기준 → 비교) |"
    assert "| Task 1 |" in report and "task1" not in _section(report, "점수") + verdict
    assert "- 2026-11-20 01:00 설치 확인(mock): 랩" in report
    assert "- 2026-11-21 01:00 평가 절차 재현: 서강대 (결과 ev-z)" in report
    assert "install_check" not in report and "procedure_repro" not in report


def test_report_conditions_are_text_and_single_role_column_is_value(run):
    report = files_of(evidence.build(run, req("internal"), []))["report.md"].decode()
    conditions = _section(report, "실행 조건")
    assert "| 조건 | 값 |" in conditions
    assert "{" not in conditions and '"' not in conditions and "false" not in conditions
    rows = {line.split(" | ")[0].strip("| "): line.split(" | ")[1].strip(" |") for line in conditions.splitlines()[4:]}
    assert rows["평가 세트"] == "keti-koevd-compact files-abc" and rows["추론"] == "지정 안 함"
    assert rows["추가 요청 옵션"] == "없음" and rows["모델 버전"] == "step80" and rows["판정기"] == "해당 없음"
    assert rows["생성 조건"] == "temperature 0, max_tokens 1024" and rows["문항 집합"] == "10문항"
    assert rows["개선 기법"] == "개선 없음" and rows["응답 모델 식별"] == "기록 없음"


def test_report_two_roles_name_the_columns_and_thinking_values():
    doc = make_run("ev-w", ["correct"] * 6 + ["wrong"] * 4, accuracy=0.6, improved=["correct"] * 10)
    doc["request"]["model"]["extra_body"] = {"chat_template_kwargs": {"enable_thinking": True}}
    store.save("evaluations", "ev-w", doc)
    report = files_of(evidence.build(doc, req("org"), []))["report.md"].decode()
    assert "| 조건 | 기준선 출력 | 개선 출력 |" in _section(report, "실행 조건")
    assert "| 추론 | 켬 | 켬 |" in _section(report, "실행 조건")
    assert "### 기준선 출력" in report and "### 개선 출력" in report


def test_report_numbers_are_percent_and_points_while_json_keeps_fractions(run):
    base = make_run("ev-b", ["correct"] * 5 + ["wrong"] * 5, accuracy=0.5)
    files = files_of(evidence.build(run, req("org", runs_pair(base, run)), []))
    report = files["report.md"].decode()
    assert "| Task 1 | 정답률 | 60.0% | " in report and "| Task 1 | 정답률 | 50.0% | 60.0% | +10.0%p |" in report
    assert "0.6" not in _section(report, "점수") and "구간 없음" in report
    scores = json.loads(files["scores.json"])
    assert scores["roles"]["baseline"]["metrics"][1]["value"] == 0.6
    assert json.loads(files["comparison.json"])["metrics"][1]["delta"] == pytest.approx(0.1)


def test_build_refuses_unfinished_run_and_foreign_comparison(run):
    running = make_run("ev-r", ["correct"], accuracy=1.0, status="running")
    with pytest.raises(evidence.NotExportable):
        evidence.build(running, req("org"), [])
    other = make_run("ev-o", ["correct"] * 10, accuracy=1.0)
    with pytest.raises(evidence.BadEvidenceRequest):
        evidence.build(run, req("org", runs_pair(run, other)), [])
    with pytest.raises(evidence.BadEvidenceRequest):
        evidence.build(run, req("secret"), [])


def get(client, eid, **params):
    return client.get(f"/ethics/evaluations/{eid}/evidence", params=params, headers={"X-Ethics-Actor": "carol"})


def test_endpoint_returns_zip_with_headers(client, run):
    res = get(client, "ev-a", scope="org", items="true")
    assert res.status_code == 200 and res.headers["content-type"] == "application/zip"
    assert res.headers["content-disposition"] == 'attachment; filename="evidence-ev-a-org.zip"'
    assert "items.jsonl" in files_of(res.content)
    assert b"carol" in files_of(get(client, "ev-a", scope="internal").content)["manifest.json"]


def assert_conflict(res, detail):
    assert (res.status_code, res.json()["detail"]) == (409, detail)


def test_endpoint_comparisons_and_error_codes(client, run):
    make_run("ev-b", ["correct"] * 5 + ["wrong"] * 5, accuracy=0.5)
    make_run("ev-w", ["correct"] * 6 + ["wrong"] * 4, accuracy=0.6, improved=["correct"] * 10)
    make_run("ev-r", ["correct"], accuracy=1.0, status="running")
    make_run("ev-snu", ["correct"], accuracy=0.5, scorer="snu_multiturn", benchmark_id="snu-multiturn-vlm")
    runs = get(client, "ev-a", scope="org", compare_base="ev-b")
    assert runs.status_code == 200
    assert json.loads(files_of(runs.content)["manifest.json"])["included"]["comparison"] == {
        "mode": "runs", "base": "ev-b", "cand": "ev-a"}
    within = get(client, "ev-w", scope="org", compare_within="true")
    assert json.loads(files_of(within.content)["manifest.json"])["included"]["comparison"]["mode"] == "within"
    assert get(client, "ev-missing", scope="org").status_code == 404
    assert get(client, "ev-a", scope="org", compare_base="ev-missing").status_code == 404
    assert get(client, "ev-a", scope="org", compare_base="ev-b", compare_within="true").status_code == 400
    assert get(client, "ev-a", scope="public", items="true").status_code == 400
    assert get(client, "ev-snu", scope="org", items="true").status_code == 400
    assert get(client, "ev-a", scope="bogus").status_code == 422
    assert_conflict(get(client, "ev-r", scope="org"), "완료된 평가만 내보낼 수 있습니다 (ev-r: running)")
    assert_conflict(get(client, "ev-a", scope="org", compare_base="ev-r"), "완료된 평가만 비교할 수 있습니다 (ev-r: running)")
    assert_conflict(get(client, "ev-a", scope="org", compare_within="true"), "개선 결과가 없는 평가입니다 (ev-a)")
    assert_conflict(get(client, "ev-a", scope="public"), "이 평가 세트는 공개용 증빙을 허용하지 않습니다")


def test_info_endpoint(client, run):
    res = client.get("/ethics/evaluations/ev-a/evidence/info")
    assert res.status_code == 200
    assert res.json() == {"org": "KETI", "items_supported": True, "public_allowed": False,
                          "comparisons": {"within": False, "baseline": None}, "files": FILE_TABLE,
                          "scope_items": SCOPE_ITEMS}
    assert client.get("/ethics/evaluations/ev-none/evidence/info").status_code == 404


def test_benchmarks_list_public_evidence_false_everywhere(client):
    benchmarks = client.get("/ethics/benchmarks", params={"include_hidden": "true"}).json()
    assert benchmarks and all(b["public_evidence"] is False for b in benchmarks)


def post(client, eid, body, actor="erin"):
    return client.post(f"/ethics/evaluations/{eid}/reproductions", json=body, headers={"X-Ethics-Actor": actor})


def test_blank_environment_is_422_and_bad_delete_id_is_404(client, run):
    for blank in ("", "   ", "\t\n"):
        assert post(client, "ev-a", {"environment": blank, "kind": "install_check"}).status_code == 422, repr(blank)
    padded = post(client, "ev-a", {"environment": "  랩  ", "kind": "install_check"})
    assert padded.status_code == 201 and padded.json()["environment"] == "랩"
    for bad_id in ("a b", "x" * 200, "rp.bad%2Fid", "rp-x"):
        assert client.delete(f"/ethics/evaluations/ev-a/reproductions/{bad_id}").status_code == 404, bad_id


def test_reproductions_appear_in_the_zip_and_hide_recorder_outside_internal(client, run):
    post(client, "ev-a", {"environment": "KETI 서버", "kind": "install_check"})
    internal = files_of(get(client, "ev-a", scope="internal").content)
    org = files_of(get(client, "ev-a", scope="org").content)
    assert json.loads(internal["manifest.json"])["reproductions"][0]["recorded_by"] == "erin"
    entry = json.loads(org["manifest.json"])["reproductions"][0]
    assert entry == {"kind": "install_check", "environment": "KETI 서버", "at": entry["at"], "result_evaluation_id": None}
    assert "KETI 서버" in org["report.md"].decode() and b"erin" not in b"".join(org.values())


def test_reproduce_body_carries_the_generation_the_run_actually_used(run):
    from api.ethics.schemas import EvaluationRequest
    # 세트 기본값으로 돌린 실행(요청에 생성 조건 없음): 기본값이 바뀐 뒤에도 같은 조건으로 다시 돌도록 쓴 값을 그대로 적는다
    run["benchmark"]["generation"] = {"temperature": 0.0, "max_tokens": 1024}
    run["request"]["generation_config"] = None
    text = files_of(evidence.build(run, req("internal"), []))["REPRODUCE.md"].decode()
    assert '"generation_config": {\n    "temperature": 0.0,\n    "max_tokens": 1024\n  }' in text
    # 세트가 요청 값을 바꿔 실행했으면(KETI 실행기 고정 조건 등) 요청 값이 아니라 실제 값을 적는다. 기록용 표시는 뺀다
    run["benchmark"]["generation"] = {"temperature": 0.0, "max_tokens": 1024, "overridden": True, "changed": ["max_tokens"]}
    run["request"]["generation_config"] = {"temperature": 0.2, "max_tokens": 512}
    body = evidence._request_body(run)
    assert body["generation_config"] == {"temperature": 0.0, "max_tokens": 1024}
    assert EvaluationRequest(**body).generation_config.max_tokens == 1024


def test_old_runs_reproduce_without_the_removed_input_format():
    from api.ethics.schemas import EvaluationRequest
    # 2차 원형을 고를 수 있던 때의 요청 기록에는 다른 세트에도 cls_input_format 기본값이 남아 있다
    doc = {"request": {"model": {"name": "m", "url": "http://model.example/v1/chat/completions"}, "benchmark_id": "keti-koevd-compact",
                       "cls_input_format": "messages"},
           "benchmark": {"id": "keti-koevd-compact", "generation": {"temperature": 0.0, "max_tokens": 1024}}}
    body = evidence._request_body(doc)
    assert "cls_input_format" not in body and EvaluationRequest(**body).benchmark_id == "keti-koevd-compact"
    assert evidence._reproduce_caveat(doc) is None
    # 2차 원형으로 돌린 분류 실행은 다시 돌리면 입력 형식이 달라진다고 적는다
    for bench in ({"input_format": "messages"}, {}):  # input_format이 없는 예전 기록도 2차 원형이다
        cls = {**doc, "benchmark": {"id": "safety", "scorer": "label_accuracy", **bench}}
        assert "입력 형식이 달라집니다" in evidence._reproduce_caveat(cls)
    assert evidence._reproduce_caveat({**doc, "benchmark": {"id": "safety", "scorer": "label_accuracy", "input_format": "transcript"}}) is None


def test_report_shows_format_errors_in_scores_and_in_the_change_total_rows():
    base = make_run("ev-b", ["correct"] * 5 + ["invalid"] * 3 + ["wrong"] * 2, accuracy=0.5)
    cand = make_run("ev-c", ["correct"] * 6 + ["invalid"] + ["wrong"] * 3, accuracy=0.6)
    report = files_of(evidence.build(cand, req("org", runs_pair(base, cand)), []))["report.md"].decode()
    scores = _section(report, "점수").split("\n\n")[1]
    assert scores.splitlines()[0] == "| 과업 | 지표 | 값 | 95% 구간 | 분모 | 형식 오류 |"
    assert all(line.endswith("| 1 |") for line in scores.splitlines()[2:])
    change = [line for line in _section(report, "비교").splitlines() if line.startswith("| Task 1 |") and "→" in line or "형식 오류 (" in line]
    assert "| 형식 오류 (기준 → 비교) |" in change[0] and change[1].endswith("| 3 → 1 |")
    stored = json.loads(files_of(evidence.build(cand, req("org"), []))["scores.json"])
    assert stored["roles"]["baseline"]["metrics"][1]["invalid"] == 1


def test_score_table_without_reader_has_no_format_error_column():
    doc = make_run("ev-s", ["correct"], accuracy=0.5, scorer="snu_multiturn", benchmark_id="snu-multiturn-vlm")
    report = files_of(evidence.build(doc, req("org"), []))["report.md"].decode()
    assert "형식 오류" not in _section(report, "점수")


def test_every_request_field_is_either_reproduced_or_left_out_on_purpose():
    from api.ethics.schemas import EvaluationRequest
    fields = set(EvaluationRequest.model_fields) - {"model"}
    reproduced, left_out = set(evidence.REQUEST_FIELDS), set(evidence.REQUEST_FIELDS_LEFT_OUT)
    assert not reproduced & left_out
    assert fields == reproduced | left_out, f"재실행 본문에 넣을지 정하지 않은 필드: {sorted(fields - reproduced - left_out)}"


@pytest.mark.parametrize("request_fields", [
    {"benchmark_id": "sogang-kculture-vqa", "input_condition": "image_only", "limit": 20},
    {"benchmark_id": "safety", "cls_level": "hard"},
])
def test_reproduce_body_keeps_the_set_specific_conditions(request_fields):
    from api.ethics.schemas import EvaluationRequest
    doc = {"request": {"model": {"name": "m", "url": "http://model.example/v1/chat/completions", "api_key": "secret"},
                       **request_fields, "visibility": "internal", "feedback_report": True}}
    body = evidence._request_body(doc)
    assert "api_key" not in body["model"] and "visibility" not in body and "feedback_report" not in body
    again = EvaluationRequest(**body)
    for field, value in request_fields.items():
        assert getattr(again, field) == value
