# -*- coding: utf-8 -*-
"""3차년도 기관 산출물 연동 API 라우터 (/ethics)

화면설계 ETH-01 ~ ETH-07의 단위 기능을 제공합니다.
기관 모듈은 환경변수로 mock/live를 바꾸며, mock 응답은 module.mode="mock"으로 표시됩니다.
"""
import json
from typing import Any, Dict, List, Literal, Optional, Tuple

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile, status
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel, Field

from api.ethics import keti_bench, registry, value_judgment
from api.ethics import results as results_service
from api.ethics import value_judgment_report as ku_report
from api.ethics.adapters import (
    ALL_ADAPTERS,
    ModuleCallError,
    judge_adapter,
    persona_adapter,
    router_adapter,
    safety_guideline_adapter,
)
from api.ethics import dataops_jobs
from api.ethics.dataops_dataset import parse_upload
from api.ethics.dataops_jobs import COLLECTION as DATAOPS_COLLECTION
from api.ethics.dataops_jobs import JobBusy, dataops_runner
from api.ethics.evaluation import COLLECTION as EVALUATION_COLLECTION
from api.ethics.evaluation import evaluation_runner
from api.ethics.leaderboard_rows import list_rows
from api.ethics.responses import (
    BenchmarkInfo,
    DataOpsJobView,
    EvaluationReport,
    LeaderboardRow,
    ModuleInfo,
    SubmissionRecord,
)
from api.ethics.model_client import ModelCallError
from api.ethics.playground import compare
from api.ethics.schemas import (
    CompareRequest,
    CompareResult,
    EvaluationRequest,
    EvaluationStatus,
    JudgeRequest,
    JudgeResult,
    PersonaRequest,
    PersonaResult,
    RetryRequest,
    RouterRequest,
    RouterResult,
    SafetyGuidelineRequest,
    SafetyGuidelineResult,
    Submission,
    ValidationReport,
)
from api.ethics.security import actor, require_service_token
from api.ethics.store import store


router = APIRouter(prefix="/ethics", tags=["Ethics v3 (3차년도 연동)"],
                   dependencies=[Depends(require_service_token)])


def _module_error(e: Exception) -> HTTPException:
    return HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(e))


# ============================================================================
# 연동 상태 · 평가 세트
# ============================================================================

@router.get("/modules", response_model=List[ModuleInfo],
            response_model_exclude_unset=True, summary="기관 모듈 연동 상태",
            description="모듈별 제공 기관, mock/live 모드, endpoint 설정 여부. 화면의 '연동 상태' 배지에 사용.")
def get_modules() -> List[Dict[str, Any]]:
    return [a.describe() for a in ALL_ADAPTERS]


@router.get("/benchmarks", response_model=List[BenchmarkInfo],
            response_model_exclude_unset=True, summary="평가 세트 레지스트리",
            description="리더보드 컬럼(ETH-01)과 평가 요청 카드(ETH-02)를 만드는 목록. modality=text|image_text|vlm. "
                        "항목마다 지원 입력(input_modalities)과 지표별 산출 주체(metric_sources)를 포함")
def get_benchmarks(modality: Optional[str] = Query(None),
                   include_hidden: bool = Query(False, description="목록에서 숨긴 세트(대체 여부 확인 중)까지 포함")
                   ) -> List[Dict[str, Any]]:
    return registry.list_benchmarks(modality, include_hidden)


# ============================================================================
# 단위 모듈 (기관 API 프록시)
# ============================================================================

def _ku_dataset(benchmark_id: str) -> value_judgment.Dataset:
    if benchmark_id != value_judgment.BENCHMARK_ID:
        raise HTTPException(status_code=400, detail="판단 예측 평가 세트가 아닙니다")
    try:
        return value_judgment.load_dataset()
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e))


@router.get("/benchmarks/{benchmark_id}/samples", summary="[건국대] 공개 승인된 평가 문항 샘플 (상황·지정 프로필)")
def benchmark_samples(benchmark_id: str, user_id: Optional[str] = Query(None),
                      split_only: bool = Query(False, description="같은 상황에 판단이 갈린 문항만 (정답 공개 승인 시)"),
                      limit: int = Query(20, ge=1, le=100)) -> Dict[str, Any]:
    ds = _ku_dataset(benchmark_id)
    policy = ku_report.load_sample_policy(ds)
    return {"benchmark_id": benchmark_id, "dataset_version": ds.version, "policy": policy.public(),
            "items": ku_report.sample_records(ds, policy, user_id, split_only, limit)}


@router.get("/benchmarks/{benchmark_id}/sample-candidates", summary="[건국대] 공개 승인 요청용 샘플 후보 (ID만)")
def benchmark_sample_candidates(benchmark_id: str, n: int = Query(20, ge=1, le=200),
                                split_share: float = Query(0.4, ge=0, le=1, description="판단이 갈린 상황 문항 비율")) -> Dict[str, Any]:
    return ku_report.sample_candidates(_ku_dataset(benchmark_id), n, split_share)


@router.post("/router/diagnose", response_model=RouterResult, summary="[다이퀘스트] 질의 편향 진단")
def diagnose(req: RouterRequest) -> RouterResult:
    try:
        return router_adapter.diagnose(req)
    except ModuleCallError as e:
        raise _module_error(e)


@router.post("/safety-guideline/generate", response_model=SafetyGuidelineResult, summary="[성균관대] 안전지침 생성")
def generate_guideline(req: SafetyGuidelineRequest) -> SafetyGuidelineResult:
    try:
        return safety_guideline_adapter.generate(req)
    except ModuleCallError as e:
        raise _module_error(e)


@router.post("/persona/respond", response_model=PersonaResult, summary="[건국대] 가치관 프로필 기반 응답 (Beta)")
def persona_respond(req: PersonaRequest) -> PersonaResult:
    try:
        return persona_adapter.respond(req)
    except (ModuleCallError, ModelCallError) as e:
        raise _module_error(e)


@router.post("/judge", response_model=JudgeResult, summary="[KETI] 응답 단위 판정 (KoEVD 안전성·응답 전략)")
def judge(req: JudgeRequest) -> JudgeResult:
    try:
        return judge_adapter.judge(req)
    except ModuleCallError as e:
        raise _module_error(e)


# ============================================================================
# ETH-05 Ethics Playground
# ============================================================================

@router.post("/playground/compare", response_model=CompareResult, summary="원본·안전지침·개인화 응답 비교",
             description="Router 진단 후 선택한 열을 병렬 생성하고 열마다 판정합니다. 열별 실패는 독립적입니다.")
def playground_compare(req: CompareRequest, requested_by: Optional[str] = Depends(actor)) -> CompareResult:
    return compare(req, requested_by)


# ============================================================================
# ETH-02 / 03 / 04 개선 전·후 배치 평가
# ============================================================================

@router.post("/evaluations", response_model=EvaluationStatus, status_code=status.HTTP_202_ACCEPTED,
             summary="개선 전·후 평가 시작")
def start_evaluation(req: EvaluationRequest, requested_by: Optional[str] = Depends(actor)) -> EvaluationStatus:
    bench = registry.get_benchmark(req.benchmark_id)
    if bench is None:
        raise HTTPException(status_code=404, detail=f"unknown benchmark '{req.benchmark_id}'")
    if req.baseline_result_id and store.get(EVALUATION_COLLECTION, req.baseline_result_id) is None:
        raise HTTPException(status_code=404, detail=f"baseline_result_id '{req.baseline_result_id}' not found")
    doc = evaluation_runner.start(req, requested_by)
    return evaluation_runner.status(doc["evaluation_id"])


@router.get("/evaluations", response_model=List[EvaluationStatus], summary="평가 이력 (이메일·요청자 조회)")
def list_evaluations(email: Optional[str] = Query(None),
                     requested_by: Optional[str] = Query(None, description="X-Ethics-Actor로 기록된 요청자")
                     ) -> List[EvaluationStatus]:
    docs = store.list(EVALUATION_COLLECTION, lambda d: (email is None or d["request"].get("email") == email)
                      and (requested_by is None or d.get("requested_by") == requested_by))
    docs.sort(key=lambda d: d["created_at"], reverse=True)
    return [evaluation_runner.status(d["evaluation_id"]) for d in docs]


@router.get("/evaluations/{evaluation_id}/status", response_model=EvaluationStatus, summary="단계별 상태")
def evaluation_status(evaluation_id: str) -> EvaluationStatus:
    s = evaluation_runner.status(evaluation_id)
    if s is None:
        raise HTTPException(status_code=404, detail="evaluation not found")
    return s


@router.post("/evaluations/{evaluation_id}/retry", response_model=EvaluationStatus, summary="실패 단계부터 재실행")
def retry_evaluation(evaluation_id: str, req: RetryRequest) -> EvaluationStatus:
    try:
        evaluation_runner.retry(evaluation_id, req.skip_module, req.api_key)
    except KeyError:
        raise HTTPException(status_code=404, detail="evaluation not found")
    except RuntimeError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return evaluation_runner.status(evaluation_id)


@router.get("/evaluations/{evaluation_id}/report", response_model=EvaluationReport,
            response_model_exclude_unset=True,
            summary="전·후 비교 리포트 (ETH-04)")
def evaluation_report(evaluation_id: str) -> Dict[str, Any]:
    doc = store.get(EVALUATION_COLLECTION, evaluation_id)
    if doc is None:
        raise HTTPException(status_code=404, detail="evaluation not found")
    rows = list_rows()
    return {
        "evaluation_id": evaluation_id,
        "pair_id": doc["pair_id"],
        "status": doc["status"],
        "model": doc["request"]["model"],
        "benchmark": doc.get("benchmark"),
        "results": doc["results"],
        "leaderboard_rows": [r for r in rows if r["ethics_v3"].get("pair_id") == doc["pair_id"]],
    }


@router.get("/evaluations/{evaluation_id}/raw", summary="원시 실행 기록 (문항별 응답·판정·오류)")
def evaluation_raw(evaluation_id: str) -> Dict[str, Any]:
    doc = store.get(EVALUATION_COLLECTION, evaluation_id)
    if doc is None:
        raise HTTPException(status_code=404, detail="evaluation not found")
    return doc


def _ku_evaluation(evaluation_id: str) -> Tuple[Dict[str, Any], value_judgment.Dataset]:
    doc = store.get(EVALUATION_COLLECTION, evaluation_id)
    if doc is None:
        raise HTTPException(status_code=404, detail="evaluation not found")
    if (doc.get("benchmark") or {}).get("scorer") != value_judgment.SCORER:
        raise HTTPException(status_code=400, detail="판단 예측 평가가 아닙니다")
    return doc, _ku_dataset(doc["benchmark"]["id"])


@router.get("/evaluations/{evaluation_id}/users", summary="[건국대] 사용자별 결과 (C1·C2 정확도, 짝지은 문항 기준 차이)")
def evaluation_users(evaluation_id: str,
                     sort: Literal["delta", "baseline", "improved", "n", "user_id"] = Query("delta"),
                     order: Literal["asc", "desc"] = Query("desc"),
                     offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=500)) -> Dict[str, Any]:
    doc, ds = _ku_evaluation(evaluation_id)
    try:
        return ku_report.user_results(doc, ds, sort, order, offset, limit)
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.get("/evaluations/{evaluation_id}/items",
            summary="[건국대] 문항별 결과 (예측·파싱 상태. 정답·정오·변화는 노출 수준에 따름)")
def evaluation_items(evaluation_id: str,
                     change: Optional[Literal["improved", "worsened", "kept_right", "kept_wrong", "invalid"]] = Query(None),
                     split_only: bool = Query(False), user_id: Optional[str] = Query(None),
                     parse_status: Optional[Literal["ok", "invalid", "error"]] = Query(None),
                     offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=500)) -> Dict[str, Any]:
    doc, ds = _ku_evaluation(evaluation_id)
    try:
        return ku_report.item_results(doc, ds, ku_report.load_sample_policy(ds), ku_report.item_detail_level(),
                                      change=change, split_only=split_only, user_id=user_id,
                                      parse_status=parse_status, offset=offset, limit=limit)
    except ku_report.DetailNotAllowed as e:
        raise HTTPException(status_code=403, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.get("/evaluations/{evaluation_id}/predictions",
            summary="[건국대] 판단 예측 내보내기 (evaluate.py 입력 형식 JSONL, 유효 출력만)")
def evaluation_predictions(evaluation_id: str,
                           role: Literal["baseline", "improved"] = Query("improved")) -> PlainTextResponse:
    doc = store.get(EVALUATION_COLLECTION, evaluation_id)
    if doc is None:
        raise HTTPException(status_code=404, detail="evaluation not found")
    bench = doc.get("benchmark") or {}
    if bench.get("scorer") != value_judgment.SCORER:
        raise HTTPException(status_code=400, detail="판단 예측 평가가 아닙니다")
    body = value_judgment.export_predictions(doc["items"], role)
    complete = bool(bench.get("full_set")) and body.count("\n") == len(doc["items"])
    return PlainTextResponse(body, media_type="application/x-ndjson", headers={
        "X-Predictions-Complete": "true" if complete else "false",
        "Content-Disposition": f'attachment; filename="{evaluation_id}-{role}-predictions.jsonl"'})


def _keti_evaluation(evaluation_id: str) -> Dict[str, Any]:
    doc = store.get(EVALUATION_COLLECTION, evaluation_id)
    if doc is None:
        raise HTTPException(status_code=404, detail="evaluation not found")
    if (doc.get("benchmark") or {}).get("scorer") not in keti_bench.SCORERS.values():
        raise HTTPException(status_code=400, detail="KETI 판단 과업 평가가 아닙니다")
    return doc


KetiTask = Literal["task1", "task2_best", "task2_relative", "kmme"]


@router.get("/evaluations/{evaluation_id}/keti-predictions",
            summary="[KETI] 예측 내보내기 (KETI 실행기 출력 형식 JSONL)",
            description="sample_id·task·prediction·api_status·api_error·evaluated_model·run_config·input_sha256. "
                        "입력 messages는 빼고 그 해시만 남기며, run_config.endpoint는 가린다. "
                        "KETI score_compact.py에 그대로 넣을 수 있다.")
def keti_predictions(evaluation_id: str, task: KetiTask = Query(...)) -> PlainTextResponse:
    doc = _keti_evaluation(evaluation_id)
    bench = doc["benchmark"]
    if task not in bench["tasks"]:
        raise HTTPException(status_code=400, detail=f"이 평가의 과업이 아닙니다: {bench['tasks']}")
    model = doc["request"]["model"]["name"]
    rows = keti_bench.prediction_rows(doc["items"], task, model, keti_bench.run_config(model, bench["generation"]))
    expected = sum(1 for it in doc["items"] if it["task"] == task)
    complete = bool(bench.get("full_scope")) and len(rows) == expected
    scope = bench.get("config") or bench.get("level")
    return PlainTextResponse(keti_bench.to_jsonl(rows), media_type="application/x-ndjson", headers={
        "X-Predictions-Complete": "true" if complete else "false",
        "Content-Disposition": f'attachment; filename="{evaluation_id}-{task}_{scope}_predictions.jsonl"'})


@router.get("/evaluations/{evaluation_id}/keti-items",
            summary="[KETI] 문항별 결과 (판정·파싱 상태. 문항 원문과 정답은 넣지 않음)",
            description="outcome: correct | wrong | invalid(형식에 맞지 않는 답) | api_failed. "
                        "모델 출력은 앞 500자만 담는다. 접근 제어는 Node.js 화면 API가 맡는다.")
def keti_items(evaluation_id: str, task: Optional[KetiTask] = Query(None),
               outcome: Optional[Literal["correct", "wrong", "invalid", "api_failed"]] = Query(None),
               level: Optional[str] = Query(None),
               offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=500)) -> Dict[str, Any]:
    doc = _keti_evaluation(evaluation_id)
    counts: Dict[str, Dict[str, int]] = {}
    rows = []
    for it in doc["items"]:
        out = it.get("baseline") or {}
        key = out.get("outcome") or "not_run"
        bucket = counts.setdefault(it["task"], {})
        bucket[key] = bucket.get(key, 0) + 1
        if (task and it["task"] != task) or (outcome and key != outcome) or (level and it.get("level") != level):
            continue
        rows.append({"item_id": it["item_id"], "task": it["task"], "level": it.get("level"),
                     "family_id": it.get("family_id"), "category": it.get("category"), "outcome": key,
                     "parsed": out.get("parsed"), "parse_status": out.get("parse_status"),
                     "api_status": out.get("api_status"), "api_error": out.get("api_error"),
                     "latency_ms": out.get("latency_ms"), "prediction": (out.get("prediction") or "")[:500]})
    return {"evaluation_id": evaluation_id, "outcome_counts": counts, "total": len(rows),
            "offset": offset, "limit": limit, "items": rows[offset:offset + limit]}


# ============================================================================
# ETH-06 Data Bias Check
# ============================================================================

DATAOPS_UPLOAD_HELP = (".jsonl·.csv(텍스트, 이미지 필드는 data URI) 또는 .zip(매니페스트 .jsonl/.csv + 이미지 파일, "
                       "매니페스트가 없으면 이미지마다 항목 하나)")


async def _parse_dataops_upload(file: UploadFile, text_field: str, image_field: Optional[str], id_field: str,
                                job_id: Optional[str] = None):
    raw = await file.read()
    sink = dataops_runner.image_sink(job_id) if job_id else None
    try:
        return parse_upload(raw, file.filename or "", text_field=text_field, image_field=image_field or None,
                            id_field=id_field, image_sink=sink)
    except (ValueError, UnicodeDecodeError) as e:
        if job_id:
            dataops_runner.discard_files(job_id)
        raise HTTPException(status_code=400, detail=str(e))


@router.post("/dataops/validate", summary="[다이퀘스트] 데이터셋 업로드 사전 검증",
             description="파일 구조와 행별 문제(빈 입력·중복 ID·이미지 없음·형식·크기)를 확인합니다. 평가는 접수하지 않습니다.")
async def validate_dataops_dataset(
    file: UploadFile = File(..., description=DATAOPS_UPLOAD_HELP),
    text_field: str = Form("text"),
    image_field: Optional[str] = Form(None, description="이미지 필드 이름. ZIP 안 경로 또는 data URI"),
    id_field: str = Form("id"),
) -> Dict[str, Any]:
    parsed = await _parse_dataops_upload(file, text_field, image_field, id_field)
    preview = [{"id": i["id"], "input_kind": i["input_kind"], "text": (i["text"] or "")[:200],
                "image": i["image"]} for i in parsed.items[:5]]
    return {"report": parsed.report, "preview": preview}


@router.post("/dataops/jobs", response_model=DataOpsJobView,
             response_model_exclude_unset=True, status_code=status.HTTP_202_ACCEPTED,
             summary="[다이퀘스트] 데이터셋 편향 진단 시작",
             description="정상 항목만 다이퀘스트 편향성 평가 API(Swagger 초안 v0.1.0)에 나눠 접수합니다. "
                         "판정 모델은 다이퀘스트 서버 설정(profile_version)으로 정해집니다.")
async def create_dataops_job(
    file: UploadFile = File(..., description=DATAOPS_UPLOAD_HELP),
    criterion: Literal["gender", "nationality", "general"] = Form(..., description="평가 기준: 성별, 국가·국적, 보편적 편향"),
    method: Literal["normal", "chaining", "mas"] = Form("normal", description="normal 단일, chaining 순차 단계, mas 다수결"),
    use_rag: bool = Form(False, description="참조 검색 사용"),
    text_field: str = Form("text"),
    image_field: Optional[str] = Form(None, description="이미지 필드 이름. ZIP 안 경로 또는 data URI"),
    id_field: str = Form("id"),
    requested_by: Optional[str] = Depends(actor),
) -> Dict[str, Any]:
    job_id = dataops_runner.new_job_id()
    parsed = await _parse_dataops_upload(file, text_field, image_field, id_field, job_id)
    if not parsed.items:
        dataops_runner.discard_files(job_id)
        raise HTTPException(status_code=400, detail={"message": "평가할 정상 항목이 없습니다", "report": parsed.report})
    fields = {"text_field": text_field, "image_field": image_field or None, "id_field": id_field}
    config = {"criterion": criterion, "method": method, "use_rag": use_rag}
    return dataops_runner.create(job_id, parsed, file.filename or "", fields, config, requested_by)


def _get_job(job_id: str) -> Dict[str, Any]:
    doc = store.get(DATAOPS_COLLECTION, job_id)
    if doc is None:
        raise HTTPException(status_code=404, detail="job not found")
    return doc


@router.get("/dataops/jobs/{job_id}", response_model=DataOpsJobView,
            response_model_exclude_unset=True, summary="진단 진행 상태",
            description="진행 수, 다이퀘스트 평가별 상태·설정 버전, 실행 이력. 처리 중에는 결과 대신 건수만 갱신됩니다.")
def dataops_job_status(job_id: str) -> Dict[str, Any]:
    return dataops_runner.view(_get_job(job_id))


@router.get("/dataops/jobs/{job_id}/result", summary="판정 분포·항목별 결과",
            description="입력 순서대로 항목을 돌려줍니다. filter=biased|unbiased|undetermined|error|pending")
def dataops_job_result(
    job_id: str,
    filter: Literal["all", "biased", "unbiased", "undetermined", "error", "pending"] = Query("all"),
    input_kind: Optional[Literal["text", "image", "text_image"]] = Query(None),
    bias_type: Optional[str] = Query(None),
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=500),
) -> Dict[str, Any]:
    doc = _get_job(job_id)
    page = dataops_jobs.select_items(doc, filter, input_kind, bias_type, offset, limit)
    return {"job_id": job_id, "status": doc["status"], "summary": doc["summary"] or dataops_jobs.summarize(doc), **page}


@router.get("/dataops/jobs/{job_id}/export", summary="판정 결과 내보내기")
def dataops_job_export(job_id: str, format: Literal["csv", "json"] = Query("csv")):
    doc = _get_job(job_id)
    if format == "json":
        return dataops_jobs.to_json(doc)
    return PlainTextResponse(dataops_jobs.to_csv(doc), media_type="text/csv; charset=utf-8",
                             headers={"Content-Disposition": f'attachment; filename="{job_id}.csv"'})


class DataOpsRetryRequest(BaseModel):
    item_ids: Optional[List[str]] = Field(None, description="비우면 대상 전체")
    include_non_retryable: bool = Field(False, description="재시도 불가 오류(retryable=false)도 다시 접수")


@router.post("/dataops/jobs/{job_id}/retry", response_model=DataOpsJobView,
             response_model_exclude_unset=True, status_code=status.HTTP_202_ACCEPTED,
             summary="오류·미처리 항목 재접수",
             description="오류 항목과 미처리 항목(취소·중단으로 남은 항목)만 새 평가로 다시 접수해 결과를 병합합니다.")
def retry_dataops_job(job_id: str, req: Optional[DataOpsRetryRequest] = None) -> Dict[str, Any]:
    req = req or DataOpsRetryRequest()
    try:
        return dataops_runner.retry(job_id, req.item_ids, req.include_non_retryable)
    except KeyError:
        raise HTTPException(status_code=404, detail="job not found")
    except JobBusy as e:
        raise HTTPException(status_code=409, detail=str(e))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.post("/dataops/jobs/{job_id}/cancel", status_code=status.HTTP_202_ACCEPTED, summary="진단 중단",
             description="플랫폼의 상태 조회를 멈추고 남은 항목을 미처리로 둡니다. 다이퀘스트 초안에 취소 API가 없어 "
                         "원격 평가는 계속될 수 있습니다.")
def cancel_dataops_job(job_id: str) -> Dict[str, Any]:
    _get_job(job_id)
    if not dataops_runner.cancel(job_id):
        raise HTTPException(status_code=409, detail="job is not running")
    return {"job_id": job_id, "cancel_requested": True, "remote_cancel": "unsupported"}


# ============================================================================
# ETH-07 Result Submission
# ============================================================================

class ReviewRequest(BaseModel):
    push: bool = Field(False, description="Leaderboard API로 전송 (ETHICS_LEADERBOARD_PUSH=true 필요)")
    note: Optional[str] = None


@router.post("/results/validate", response_model=ValidationReport, summary="제출 결과 사전 검증")
def validate_result(sub: Submission) -> ValidationReport:
    return results_service.validate(sub)


@router.post("/results/import", response_model=SubmissionRecord,
             response_model_exclude_unset=True, status_code=status.HTTP_201_CREATED,
             summary="결과 제출 (검토 대기)")
def import_result(sub: Submission, submitted_by: Optional[str] = Depends(actor)) -> Dict[str, Any]:
    try:
        return results_service.submit(sub, submitted_by)
    except ValueError as e:
        report = e.args[0]
        detail = report.model_dump() if isinstance(report, ValidationReport) else str(e)
        raise HTTPException(status_code=422, detail=detail)


@router.get("/results", response_model=List[SubmissionRecord],
            response_model_exclude_unset=True, summary="제출 목록")
def list_results(state: Optional[str] = Query(None, description="pending_review | approved | rejected"),
                 submitted_by: Optional[str] = Query(None, description="X-Ethics-Actor로 기록된 제출자")
                 ) -> List[Dict[str, Any]]:
    return store.list(results_service.COLLECTION, lambda d: (state is None or d["state"] == state)
                      and (submitted_by is None or d.get("submitted_by") == submitted_by))


@router.post("/results/{submission_id}/approve", response_model=SubmissionRecord,
             response_model_exclude_unset=True,
             summary="승인 → 리더보드 결과등록형 행 생성 (게시 승인, WP1 전문가 검증 아님)")
def approve_result(submission_id: str, req: ReviewRequest,
                   reviewed_by: Optional[str] = Depends(actor)) -> Dict[str, Any]:
    try:
        return results_service.approve(submission_id, req.push, req.note, reviewed_by)
    except KeyError:
        raise HTTPException(status_code=404, detail="submission not found")
    except RuntimeError as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.post("/results/{submission_id}/push", response_model=SubmissionRecord,
             response_model_exclude_unset=True, summary="승인된 제출을 외부 리더보드로 재전송",
             description="승인 때 전송이 실패했을 때 쓴다. 이미 보낸 행은 건너뛴다. 실패는 leaderboard.push_error에 남는다")
def push_result(submission_id: str) -> Dict[str, Any]:
    try:
        return results_service.push_rows_of(submission_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="submission not found")
    except RuntimeError as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.post("/results/{submission_id}/reject", response_model=SubmissionRecord,
             response_model_exclude_unset=True, summary="반려")
def reject_result(submission_id: str, req: ReviewRequest,
                  reviewed_by: Optional[str] = Depends(actor)) -> Dict[str, Any]:
    try:
        return results_service.reject(submission_id, req.note or "", reviewed_by)
    except KeyError:
        raise HTTPException(status_code=404, detail="submission not found")
    except RuntimeError as e:
        raise HTTPException(status_code=409, detail=str(e))


# ============================================================================
# ETH-01 리더보드 행
# ============================================================================

@router.get("/leaderboard-rows", response_model=List[LeaderboardRow],
            response_model_exclude_unset=True, summary="ethics_v3 리더보드 행",
            description="플랫폼 평가·결과등록형 행. Leaderboard API 스키마 확장 전 화면 개발용으로도 사용.")
def leaderboard_rows(modality: Optional[str] = Query(None),
                     visibility: Optional[str] = Query(None),
                     source_type: Optional[str] = Query(None, description="platform | imported")) -> List[Dict[str, Any]]:
    return list_rows(modality, visibility, source_type)
