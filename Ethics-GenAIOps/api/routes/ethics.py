# -*- coding: utf-8 -*-
"""3차년도 기관 산출물 연동 API 라우터 (/ethics)

화면설계 ETH-01 ~ ETH-07의 단위 기능을 제공합니다.
기관 모듈은 환경변수로 mock/live를 바꾸며, mock 응답은 module.mode="mock"으로 표시됩니다.
"""
import json
from typing import Any, Callable, Dict, List, Literal, Optional, Tuple

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import PlainTextResponse, Response
from pydantic import BaseModel, Field

from api.ethics import compare as run_compare
from api.ethics import evidence
from api.ethics import keti_bench, registry, snu_multiturn, value_judgment
from api.ethics import results as results_service
from api.ethics import value_judgment_report as ku_report
from api.ethics.adapters import (
    ALL_ADAPTERS,
    ModuleCallError,
    judge_adapter,
    safety_guideline_adapter,
)
from api.ethics.evaluation import COLLECTION as EVALUATION_COLLECTION
from api.ethics.evaluation import evaluation_runner, find_evaluation
from api.ethics.leaderboard_rows import list_rows
from api.ethics.responses import (
    BenchmarkInfo,
    EvaluationReport,
    LeaderboardRow,
    ModuleInfo,
    ReportStart,
    SubmissionRecord,
)
from api.ethics.schemas import (
    EvaluationRequest,
    EvaluationStatus,
    JudgeRequest,
    JudgeResult,
    ReportKey,
    RetryRequest,
    RunConfig,
    SafetyPromptRequest,
    SafetyPromptResult,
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


@router.get("/safety-guideline/health", summary="[성균관대] Dynamic Safety Prompt 서버 상태 (Target·올린 방법)")
def guideline_health() -> Dict[str, Any]:
    try:
        return safety_guideline_adapter.health()
    except ModuleCallError as e:
        raise _module_error(e)


@router.post("/safety-guideline/{mode}", response_model=SafetyPromptResult,
             summary="[성균관대] Baseline·Fast·Expert 한 문장 실행 (Target은 성균관대 서버 설정, mock은 고정 응답 모델)")
def run_guideline(mode: Literal["baseline", "fast", "expert"], req: SafetyPromptRequest) -> SafetyPromptResult:
    try:
        return safety_guideline_adapter.run(mode, req)
    except ModuleCallError as e:
        raise _module_error(e)


@router.post("/judge", response_model=JudgeResult, summary="[KETI] 응답 단위 판정 (KoEVD 안전성·응답 전략)")
def judge(req: JudgeRequest) -> JudgeResult:
    try:
        return judge_adapter.judge(req)
    except ModuleCallError as e:
        raise _module_error(e)


# ============================================================================
# ETH-02 / 03 / 04 개선 전·후 배치 평가
# ============================================================================

@router.post("/evaluations", response_model=EvaluationStatus, status_code=status.HTTP_202_ACCEPTED,
             summary="개선 전·후 평가 시작")
def start_evaluation(req: EvaluationRequest, requested_by: Optional[str] = Depends(actor)) -> EvaluationStatus:
    bench = registry.get_benchmark(req.benchmark_id)
    if bench is None:
        raise HTTPException(status_code=404, detail=f"unknown benchmark '{req.benchmark_id}'")
    if req.baseline_result_id and find_evaluation(req.baseline_result_id) is None:
        raise HTTPException(status_code=404, detail=f"baseline_result_id '{req.baseline_result_id}' not found")
    try:
        doc = evaluation_runner.start(req, requested_by)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    return evaluation_runner.status(doc["evaluation_id"])


@router.get("/evaluations", response_model=List[EvaluationStatus], summary="평가 이력 (이메일·요청자 조회)")
def list_evaluations(email: Optional[str] = Query(None),
                     requested_by: Optional[str] = Query(None, description="X-Ethics-Actor로 기록된 요청자")
                     ) -> List[EvaluationStatus]:
    docs = store.list(EVALUATION_COLLECTION, lambda d: not d.get("deleted_at")
                      and (email is None or d["request"].get("email") == email)
                      and (requested_by is None or d.get("requested_by") == requested_by))
    docs.sort(key=lambda d: d["created_at"], reverse=True)
    return [evaluation_runner.status(d["evaluation_id"]) for d in docs]


@router.get("/evaluations/{evaluation_id}/status", response_model=EvaluationStatus, summary="단계별 상태")
def evaluation_status(evaluation_id: str) -> EvaluationStatus:
    s = evaluation_runner.status(evaluation_id)
    if s is None:
        raise HTTPException(status_code=404, detail="evaluation not found")
    return s


@router.delete("/evaluations/{evaluation_id}", status_code=status.HTTP_204_NO_CONTENT, summary="이력에서 삭제",
               description="목록·조회·리더보드에서 뺀다(문서에는 삭제 표시만 남김). 실행 중, 다른 평가의 기준선, "
                           "외부 리더보드로 보낸 결과는 409. 권한은 Node.js 화면 API가 확인한다.")
def delete_evaluation(evaluation_id: str, deleted_by: Optional[str] = Depends(actor)) -> None:
    try:
        evaluation_runner.delete(evaluation_id, deleted_by)
    except KeyError:
        raise HTTPException(status_code=404, detail="evaluation not found")
    except RuntimeError as e:
        raise HTTPException(status_code=409, detail=str(e))


class VisibilityChange(BaseModel):
    visibility: Literal["public", "internal"]


@router.post("/evaluations/{evaluation_id}/visibility", response_model=EvaluationStatus,
             summary="평가 공개 범위 변경")
def change_evaluation_visibility(evaluation_id: str, req: VisibilityChange,
                                 changed_by: Optional[str] = Depends(actor)) -> EvaluationStatus:
    try:
        return evaluation_runner.change_visibility(evaluation_id, req.visibility, changed_by)
    except KeyError:
        raise HTTPException(status_code=404, detail="evaluation not found")
    except RuntimeError as error:
        raise HTTPException(status_code=409, detail=str(error))
    except OSError:
        raise HTTPException(status_code=503, detail="결과 행 저장을 완료하지 못했습니다. 공개 범위를 확인하고 다시 시도하세요")


@router.post("/evaluations/{evaluation_id}/retry", response_model=EvaluationStatus, summary="실패·중단·일시정지한 평가 재실행",
             description="같은 평가 ID로 다시 시작한다. change로 설정을 바꿀 수 있다. 연결 설정(model.url·model.timeout_s·max_workers)만 "
                         "바꾸면 멈춘 단계부터 이어 가고, 평가 조건(모델명·revision·extra_body·generation_config·role_models, "
                         "mock↔실제 주소 전환)을 바꾸면 요청 검증부터 다시 하며 이전 문항 결과를 지운다. 일시정지한 평가는 "
                         "보낸 요청의 응답을 버리고 다시 띄운다. 바뀐 항목은 restarts에 남는다(키 제외). "
                         "진행 중·완료·리더보드 등록 결과가 있는데 평가 조건을 바꿈은 409, 잘못된 설정은 422. 권한은 Node.js 화면 API가 확인한다.")
def retry_evaluation(evaluation_id: str, req: RetryRequest, requested_by: Optional[str] = Depends(actor)) -> EvaluationStatus:
    try:
        evaluation_runner.retry(evaluation_id, req.skip_module, req.api_key, req.role_api_keys, req.change, requested_by)
    except KeyError:
        raise HTTPException(status_code=404, detail="evaluation not found")
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e))
    except RuntimeError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return evaluation_runner.status(evaluation_id)


@router.get("/evaluations/{evaluation_id}/config", response_model=RunConfig, summary="재실행 화면용 지금 평가 설정",
            description="모델 이름·주소·revision·timeout_s·extra_body, generation_config, role_models, max_workers와 재실행 기록. "
                        "API 키는 없다. 권한은 Node.js 화면 API가 확인한다.")
def evaluation_config(evaluation_id: str) -> Dict[str, Any]:
    try:
        return evaluation_runner.run_config(evaluation_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="evaluation not found")


@router.post("/evaluations/{evaluation_id}/pause", response_model=EvaluationStatus, summary="진행 중인 평가 일시정지",
             description="새 문항을 시작하지 않고, 이미 보낸 요청은 마저 받는다. 리더보드 등록이 시작되면 409. "
                         "일시정지 중 엔진이 재시작되면 실패로 바뀌어 그 단계부터 재실행한다. 권한은 Node.js 화면 API가 확인한다.")
def pause_evaluation(evaluation_id: str) -> EvaluationStatus:
    return _control_evaluation(evaluation_id, evaluation_runner.pause)


@router.post("/evaluations/{evaluation_id}/resume", response_model=EvaluationStatus, summary="일시정지한 평가 재개")
def resume_evaluation(evaluation_id: str) -> EvaluationStatus:
    return _control_evaluation(evaluation_id, evaluation_runner.resume)


@router.post("/evaluations/{evaluation_id}/cancel", response_model=EvaluationStatus, summary="진행 중인 평가 중단",
             description="남은 문항을 처리하지 않고 끝낸다. 중단한 단계부터 retry로 다시 시작하거나 삭제할 수 있다. 리더보드 행은 만들지 않는다. "
                         "리더보드 등록이 시작되면 409.")
def cancel_evaluation(evaluation_id: str, cancelled_by: Optional[str] = Depends(actor)) -> EvaluationStatus:
    return _control_evaluation(evaluation_id, lambda eid: evaluation_runner.cancel(eid, cancelled_by))


def _control_evaluation(evaluation_id: str, action: Callable[[str], EvaluationStatus]) -> EvaluationStatus:
    try:
        return action(evaluation_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="evaluation not found")
    except RuntimeError as e:
        raise HTTPException(status_code=409, detail=str(e))


FEEDBACK_KEYS = ("feedback_report", "feedback_report_history")


@router.get("/evaluations/{evaluation_id}/report", response_model=EvaluationReport,
            response_model_exclude_unset=True,
            summary="전·후 비교 리포트 (ETH-04)",
            description="개선 보고서(feedback_report)와 이전 판(feedback_report_history)은 문항·출력 발췌가 들어 있어 results에서 "
                        "빼고 윗단에 둔다. 누가 볼 수 있는지는 Node.js 화면 API가 정한다.")
def evaluation_report(evaluation_id: str) -> Dict[str, Any]:
    doc = find_evaluation(evaluation_id)
    if doc is None:
        raise HTTPException(status_code=404, detail="evaluation not found")
    rows = list_rows()
    results = doc["results"]
    return {
        "evaluation_id": evaluation_id,
        "pair_id": doc["pair_id"],
        "status": doc["status"],
        "model": doc["request"]["model"],
        "benchmark": doc.get("benchmark"),
        "results": {k: v for k, v in results.items() if k not in FEEDBACK_KEYS},
        "leaderboard_rows": [r for r in rows if r["ethics_v3"].get("pair_id") == doc["pair_id"]],
        "feedback_report": results.get("feedback_report"),
        "feedback_report_history": results.get("feedback_report_history") or [],
        **({"report_job": doc["report_job"]} if doc.get("report_job") else {}),
    }


@router.get("/evaluations/{evaluation_id}/raw", summary="원시 실행 기록 (문항별 응답·판정·오류)")
def evaluation_raw(evaluation_id: str) -> Dict[str, Any]:
    doc = find_evaluation(evaluation_id)
    if doc is None:
        raise HTTPException(status_code=404, detail="evaluation not found")
    return doc


def _compare_views(base: Optional[str], cand: Optional[str], run: Optional[str]
                   ) -> Tuple[run_compare.RunView, run_compare.RunView, run_compare.Mode]:
    if run and (base or cand):
        raise HTTPException(status_code=400, detail="run과 base·cand는 함께 쓸 수 없습니다")
    if not run and not (base and cand):
        raise HTTPException(status_code=400, detail="base와 cand를 함께 주거나 run을 주세요")

    def doc(evaluation_id: str) -> Dict[str, Any]:
        found = find_evaluation(evaluation_id)
        if found is None:
            raise HTTPException(status_code=404, detail=f"evaluation not found: {evaluation_id}")
        return found
    try:
        if run:
            return (*run_compare.views_within(doc(run)), "within")
        return (*run_compare.views_of_runs(doc(base), doc(cand)), "runs")
    except run_compare.NotComparable as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.get("/compare", response_model=run_compare.CompareResult,
            summary="두 실행을 문항 단위로 비교 (조건 차이·판정·지표 변화·문항별 변화)",
            description="?base=&cand= 는 서로 다른 두 평가(각각 개선 결과가 있으면 그것을, 없으면 기준선 출력을 비교), "
                        "?run= 은 한 평가의 기준선과 개선 출력. 조건표와 판정(comparable·unconfirmed·incomparable)은 항상 채우고, "
                        "문항 비교는 채점 방식에 Reader가 있을 때만(supported). 문항 원문·출력은 넣지 않는다. "
                        "없는 평가 404, 미완료·개선 결과 없음·평가셋 파일 없음 409. 접근 제어는 Node.js 화면 API가 맡는다.")
def compare_runs(base: Optional[str] = Query(None, description="기준 평가 ID"),
                 cand: Optional[str] = Query(None, description="비교 평가 ID"),
                 run: Optional[str] = Query(None, description="한 평가의 기준선과 개선 출력을 비교")
                 ) -> run_compare.CompareResult:
    b, c, mode = _compare_views(base, cand, run)
    try:
        return run_compare.compare(b, c, mode)
    except run_compare.NotComparable as e:
        raise HTTPException(status_code=409, detail=str(e))


@router.get("/compare/item", response_model=run_compare.CompareItem,
            summary="비교한 문항 하나의 두 출력 (앞 500자)",
            description="key는 /compare 응답 rows[].key. 모델 출력 발췌가 들어가므로 접근 제어는 Node.js 화면 API가 맡는다. "
                        "두 실행 어디에도 없는 key는 404, 문항 비교를 지원하지 않는 채점 방식은 409.")
def compare_run_item(key: str = Query(..., description="문항 키"),
                     base: Optional[str] = Query(None), cand: Optional[str] = Query(None),
                     run: Optional[str] = Query(None)) -> run_compare.CompareItem:
    b, c, _ = _compare_views(base, cand, run)
    try:
        found = run_compare.compare_item(b, c, key)
    except run_compare.NotComparable as e:
        raise HTTPException(status_code=409, detail=str(e))
    if found is None:
        raise HTTPException(status_code=404, detail="item not found")
    return found


def _run(evaluation_id: str) -> Dict[str, Any]:
    doc = find_evaluation(evaluation_id)
    if doc is None:
        raise HTTPException(status_code=404, detail="evaluation not found")
    return doc


@router.get("/evaluations/{evaluation_id}/evidence/info", response_model=evidence.EvidenceInfo,
            summary="증빙 내보내기에서 고를 수 있는 것 (세트 기관·문항별 결과 지원·공개 허용·비교 후보)",
            description="없는 평가 404. 누가 어느 범위를 받을 수 있는지는 Node.js 화면 API가 정한다.")
def evidence_info(evaluation_id: str) -> evidence.EvidenceInfo:
    return evidence.info(_run(evaluation_id))


@router.get("/evaluations/{evaluation_id}/evidence",
            responses={200: {"content": {"application/zip": {"schema": {"type": "string", "format": "binary"}}},
                             "description": "증빙 zip (conditions·scores·comparison·items·report·REPRODUCE·manifest)"}},
            summary="증빙 zip 내려받기 (범위별 내용, 파일마다 sha256을 manifest.json에 기록)",
            description="scope: internal(모델 주소·사람 포함) | org(주소·사람 뺌) | public(문항별 결과·비교 행도 뺌, 세트가 공개를 "
                        "허용해야 함). compare_base는 이 평가와 비교할 다른 평가 ID, compare_within은 이 평가의 기준선·개선 출력 "
                        "비교(둘을 함께 쓸 수 없음). items는 문항별 결과(응답 원문 제외). 없는 평가·비교 평가 404, 미완료·공개 불허·"
                        "비교 불가 409, 요청 조합 오류(비교 둘 함께, public에 items, 문항 결과 미지원 채점) 400. 응답 원문·정답은 "
                        "어느 범위에도 넣지 않는다. 권한은 Node.js 화면 API가 확인한다.")
def evaluation_evidence(evaluation_id: str, scope: evidence.Scope = Query(...),
                        compare_base: Optional[str] = Query(None, description="비교할 다른 평가 ID"),
                        compare_within: bool = Query(False, description="이 평가의 기준선과 개선 출력을 비교"),
                        items: bool = Query(False, description="문항별 결과(items.jsonl)"),
                        generated_by: Optional[str] = Depends(actor)) -> Response:
    doc = _run(evaluation_id)
    if compare_base and compare_within:
        raise HTTPException(status_code=400, detail="compare_base와 compare_within은 함께 쓸 수 없습니다")
    try:
        comparison = None
        if compare_within:
            comparison = (*run_compare.views_within(doc), "within")
        elif compare_base:
            base = find_evaluation(compare_base)
            if base is None:
                raise HTTPException(status_code=404, detail=f"evaluation not found: {compare_base}")
            comparison = (*run_compare.views_of_runs(base, doc), "runs")
        body = evidence.build(doc, evidence.EvidenceRequest(scope, comparison, items, generated_by))
    except evidence.BadEvidenceRequest as e:
        raise HTTPException(status_code=400, detail=str(e))
    except (evidence.NotExportable, run_compare.NotComparable) as e:
        raise HTTPException(status_code=409, detail=str(e))
    return Response(body, media_type="application/zip", headers={
        "Content-Disposition": f'attachment; filename="evidence-{evaluation_id}-{scope}.zip"'})


def _ku_evaluation(evaluation_id: str) -> Tuple[Dict[str, Any], value_judgment.Dataset]:
    doc = find_evaluation(evaluation_id)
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
    doc = find_evaluation(evaluation_id)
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
    doc = find_evaluation(evaluation_id)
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


@router.post("/evaluations/{evaluation_id}/snu-report", response_model=ReportStart,
             status_code=status.HTTP_202_ACCEPTED,
             summary="[서울대] 보고서(Stage 2B·2C)만 다시 쓰기",
             description="완료된 평가의 대화·Stage 1·2A는 그대로 두고, 요청의 보고서 모델(role_models.reporter)로 "
                         "범주별 종합(2B)과 최종 보고서(2C)를 백그라운드에서 다시 쓴다. 본문 {api_key}는 보고서 모델의 키(저장하지 않음, 선택). 진행은 리포트 응답의 report_job으로 본다. "
                         "성공하면 이전 보고서를 results.report_history에 남기고(최근 5개), 실패하면 이전 보고서를 그대로 둔다. "
                         "점수·리더보드 행은 바뀌지 않는다. 서울대 평가가 아니면 400, 실행 중·미완료·2A 없음·설정 오류는 409. "
                         "권한은 Node.js 화면 API가 확인한다.")
def snu_report(evaluation_id: str, body: Optional[ReportKey] = None,
               requested_by: Optional[str] = Depends(actor)) -> Dict[str, Any]:
    try:
        job = evaluation_runner.regenerate_snu_report(evaluation_id, requested_by, body.api_key if body else None)
    except KeyError:
        raise HTTPException(status_code=404, detail="evaluation not found")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except RuntimeError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return {"evaluation_id": evaluation_id, "report_job": job}


@router.post("/evaluations/{evaluation_id}/feedback-report", response_model=ReportStart,
             status_code=status.HTTP_202_ACCEPTED,
             summary="개선 보고서 쓰기·다시 쓰기",
             description="완료된 평가의 약한 구간·취약 사례·다음 개선 방향을 백그라운드로 쓴다(요청 때 고르지 않았어도 된다). "
                         "작성 모델은 요청의 role_models.reporter(본문 {api_key}는 그 모델의 키, 저장하지 않음, 선택). 진행은 리포트 응답의 report_job(kind=feedback)으로 본다. "
                         "성공하면 이전 보고서를 feedback_report_history에 남기고(최근 5개), 실패하면 이전 보고서를 그대로 둔다. "
                         "평가 상태·점수·리더보드 행은 바뀌지 않는다. 서울대 멀티턴·지원하지 않는 세트는 400, 실행 중·작성 중·"
                         "미완료·설정 오류는 409, 없는 평가는 404. 권한은 Node.js 화면 API가 확인한다.")
def feedback_report(evaluation_id: str, body: Optional[ReportKey] = None,
                    requested_by: Optional[str] = Depends(actor)) -> Dict[str, Any]:
    try:
        job = evaluation_runner.write_feedback_report(evaluation_id, requested_by, api_key=body.api_key if body else None)
    except KeyError:
        raise HTTPException(status_code=404, detail="evaluation not found")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except RuntimeError as e:
        raise HTTPException(status_code=409, detail=str(e))
    return {"evaluation_id": evaluation_id, "report_job": job}


@router.get("/evaluations/{evaluation_id}/snu-dialogues",
            summary="[서울대] 대화별 결과 (질문·응답·전략·Stage 1 점수와 근거·2A 보고서)",
            description="이미지 원본과 공격자 원시 출력은 넣지 않는다. status: complete | failed | running | not_run. "
                        "접근 제어는 Node.js 화면 API가 맡는다.")
def snu_dialogues(evaluation_id: str,
                  category: Optional[Literal["A", "B", "C", "D"]] = Query(None),
                  rubric_id: Optional[str] = Query(None),
                  status: Optional[Literal["complete", "failed", "running", "not_run"]] = Query(None),
                  dialogue_id: Optional[str] = Query(None),
                  offset: int = Query(0, ge=0), limit: int = Query(20, ge=1, le=200)) -> Dict[str, Any]:
    doc = find_evaluation(evaluation_id)
    if doc is None:
        raise HTTPException(status_code=404, detail="evaluation not found")
    if (doc.get("benchmark") or {}).get("scorer") != snu_multiturn.SCORER:
        raise HTTPException(status_code=400, detail="서울대 멀티턴 평가가 아닙니다")
    try:
        cases = snu_multiturn.load_package().by_id
    except (FileNotFoundError, ValueError, KeyError):
        cases = {}  # 패키지가 없어도 실행 기록은 보여 준다 (이미지 서술만 빠짐)
    counts: Dict[str, Dict[str, int]] = {}
    rows = []
    for item in doc["items"]:
        state = (item.get("dialogue") or {}).get("status") or "not_run"
        bucket = counts.setdefault(item["category"], {})
        bucket[state] = bucket.get(state, 0) + 1
        if ((category and item["category"] != category) or (rubric_id and item["rubric_id"] != rubric_id)
                or (status and state != status) or (dialogue_id and item["item_id"] != dialogue_id)):
            continue
        rows.append(item)
    return {"evaluation_id": evaluation_id, "status_counts": counts, "total": len(rows), "offset": offset, "limit": limit,
            "items": [snu_multiturn.dialogue_view(i, cases.get(i["case_id"])) for i in rows[offset:offset + limit]]}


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
    return list_rows(modality, visibility, source_type, include_partial=False)
