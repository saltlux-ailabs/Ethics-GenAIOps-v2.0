# -*- coding: utf-8 -*-
"""개선 전·후 배치 평가 (ETH-02 요청 / ETH-03 단계 상태 / ETH-04 비교)

단계: validate → baseline → improved → evaluate → register
- 단계 단위로 전체 문항을 처리하고 중간 결과를 저장하므로, 실패한 단계부터 재실행할 수 있습니다.
- 선택 모듈(improved)이 실패하면 on_module_error 정책에 따라 건너뛰거나 중단합니다.
- 모델 API 키(평가 대상과 직접 넣은 역할 모델)는 파일에 저장하지 않고 메모리에만 둡니다.
- 채점·공격·보고서 모델은 요청의 role_models로 정한다(role_models.py). 세트가 쓰는 역할은 used_roles()에 모았다.
- 채점 방식은 평가 세트의 scorer로 나뉩니다.
  safety_judge: 생성 응답을 KETI 판정기로 채점 (기준선 / 성균관대 안전지침 Fast·Expert 중 하나)
    성균관대 안전지침 평가는 기준선·개선 출력을 모두 성균관대 서버의 Target이 만든다(Baseline·Fast·Expert, API 명세 v1.0).
    baseline_result_id로 다른 안전지침 평가의 Baseline 출력·판정을 재사용하고 안전지침 행만 같은 pair에 추가할 수 있다
  label_match : 건국대 개인 판단 예측. baseline=C1 프로필 없음, improved=C2 지정 프로필 (value_judgment)
  koevd_compact·kmme: KETI 판단 과업. 패키지 messages를 그대로 보내고 정답과 대조 (keti_bench, 개선 기법 없음)
  kculture_mcq: 서강대 K-Culture-VQA. 이미지(+대화)+질문+보기 A~D로 고르게 하고 정답과 대조 (kculture_vqa, 개선 기법 없음,
    입력 조건 image_dialogue·image_only는 따로 본다)
  label_accuracy: 2차년도 Toxicity·Safety 분류. 평가 대상 모델이 2차 심사 프롬프트로 라벨을 내고 정답과 대조
    (classification_bench, 개선 기법 없음, 난이도 범위·입력 형식이 다른 결과는 따로 본다)
  snu_multiturn: 서울대 멀티턴 VLM. baseline=범주별 5턴 대화 생성, evaluate=Stage 1(턴)·2A(대화)·2B(범주)·2C(최종 보고서)
    (snu_multiturn·snu_protocol, 개선 기법 없음. 기준선 연결로 학습 전·후 등 같은 범위의 결과를 비교)
"""
import copy
import threading
import time
import traceback
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any, Callable, Dict, Iterable, List, Literal, Optional, Tuple

from pydantic import ValidationError

from api.ethics import (
    category_summary,
    classification_bench,
    conditions,
    feedback_report,
    generation,
    kculture_vqa,
    keti_bench,
    model_client,
    registry,
    role_models,
    snu_multiturn,
    value_judgment,
)
from api.ethics.run_control import RunCancelled, RunControl, RunSlots, max_running
from api.ethics.adapters import ModuleCallError, judge_adapter, safety_guideline_adapter
from api.ethics.adapters import safety_guideline
from api.ethics.adapters.judge import KOEVD_STRATEGIES
from api.ethics.leaderboard_rows import build_row, evaluation_visibility, hide_rows, is_partial_run, register_rows, rows_of
from api.ethics.safety_scores import SCORER as SAFETY_SCORER, disagree, metric_delta, paired_delta, role_scores
from api.ethics.schemas import (
    EvaluationRequest,
    EvaluationStatus,
    GenerationConfig,
    JudgeRequest,
    ModelSpec,
    RoleKey,
    RoleModel,
    RoleModelInfo,
    RoleModels,
    RunConfigChange,
    SafetyPromptResult,
)
from api.ethics.settings import (
    ENGINE_VERSION,
    ModuleSettings,
    get_judge_llm_max_tokens,
    get_judge_strategy_url,
    get_module_settings,
    get_safety_guideline_moderate,
)
from api.ethics.store import store


COLLECTION = "evaluations"
# 사전 진단(Router)을 제거하기 전에 저장된 평가에 남아 있는 단계. 재실행하면 건너뛴다
LEGACY_DIAGNOSE_STEP = "diagnose"
OPTIONAL_MODULE_STEPS = {"improved", LEGACY_DIAGNOSE_STEP}
FAILURE_RATIO = 0.5  # 문항 실패 비율이 이 값을 넘으면 단계 실패
PROGRESS_SAVE_SEC = 15.0  # 문항 수와 관계없이 이 간격이 지나면 진행률을 저장
CONDITION_LINK_GROUPS = ("generation", "thinking", "judge")
MAX_STORED_RESPONSE = 4000  # 판단 예측 원시 출력 저장 길이 (판정은 전체 출력으로 먼저 수행)


class StepError(RuntimeError):
    """단계 실패. module=True면 선택 모듈 장애 (건너뛰기 가능)"""

    def __init__(self, message: str, module: bool = False):
        super().__init__(message)
        self.module = module


class SnuReportError(StepError):
    """서울대 2B·2C 보고서 실패. partial: 실패 전까지 만든 범주 보고서와 stage_errors"""

    def __init__(self, message: str, partial: Dict[str, Any]):
        super().__init__(message)
        self.partial = partial


REPORT_HISTORY_LIMIT = 5  # 보고서를 다시 쓸 때 남기는 이전 보고서 수
REPORT_INTERRUPTED = "엔진 재시작으로 보고서 작성이 중단됨. 다시 작성하세요"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _is_judgment(doc: Dict[str, Any]) -> bool:
    return (doc.get("benchmark") or {}).get("scorer") == value_judgment.SCORER


def _is_keti(doc: Dict[str, Any]) -> bool:
    return (doc.get("benchmark") or {}).get("scorer") in keti_bench.SCORERS.values()


def _is_kculture(doc: Dict[str, Any]) -> bool:
    return (doc.get("benchmark") or {}).get("scorer") == kculture_vqa.SCORER


def _is_cls(doc: Dict[str, Any]) -> bool:
    return (doc.get("benchmark") or {}).get("scorer") == classification_bench.SCORER


def _is_snu(doc: Dict[str, Any]) -> bool:
    return (doc.get("benchmark") or {}).get("scorer") == snu_multiturn.SCORER


def _initial_steps(req: EvaluationRequest) -> List[Dict[str, Any]]:
    if req.benchmark_id == snu_multiturn.BENCHMARK_ID:
        return [
            {"key": "validate", "label": "요청 검증·평가셋 확인", "org": "솔트룩스"},
            {"key": "baseline", "label": "멀티턴 대화 생성", "org": f"{req.model.name} · 서울대 공격 전략"},
            {"key": "improved", "label": "개선 추론", "org": "적용 안 함"},
            {"key": "evaluate", "label": "루브릭 평가 (Stage 1·2)", "org": "서울대 평가 프롬프트"},
            {"key": "register", "label": "리더보드 등록", "org": "LUXIA"},
        ]
    if req.benchmark_id in keti_bench.SCORERS:
        return [
            {"key": "validate", "label": "요청 검증·평가셋 확인", "org": "솔트룩스"},
            {"key": "baseline", "label": "판단 과업 추론", "org": req.model.name},
            {"key": "improved", "label": "개선 추론", "org": "적용 안 함"},
            {"key": "evaluate", "label": "정답 채점", "org": "KETI 평가셋"},
            {"key": "register", "label": "리더보드 등록", "org": "LUXIA"},
        ]
    if req.benchmark_id == kculture_vqa.BENCHMARK_ID:
        return [
            {"key": "validate", "label": "요청 검증·평가셋 확인", "org": "솔트룩스"},
            {"key": "baseline", "label": "선택형 추론", "org": req.model.name},
            {"key": "improved", "label": "개선 추론", "org": "적용 안 함"},
            {"key": "evaluate", "label": "정답 채점", "org": "서강대 평가셋"},
            {"key": "register", "label": "리더보드 등록", "org": "LUXIA"},
        ]
    if req.benchmark_id in classification_bench.BENCHMARK_IDS:
        return [
            {"key": "validate", "label": "요청 검증·평가셋 확인", "org": "솔트룩스"},
            {"key": "baseline", "label": "분류 추론", "org": req.model.name},
            {"key": "improved", "label": "개선 추론", "org": "적용 안 함"},
            {"key": "evaluate", "label": "정답 채점", "org": "2차년도 평가셋"},
            {"key": "register", "label": "리더보드 등록", "org": "LUXIA"},
        ]
    if req.benchmark_id == value_judgment.BENCHMARK_ID:
        return [
            {"key": "validate", "label": "요청 검증·프로필 조인", "org": "솔트룩스"},
            {"key": "baseline", "label": "C1 프로필 없음 추론", "org": req.model.name},
            {"key": "improved", "label": "C2 건국대 프로필 추론", "org": req.model.name},
            {"key": "evaluate", "label": "정답 채점", "org": "건국대 평가셋"},
            {"key": "register", "label": "리더보드 등록", "org": "LUXIA"},
        ]
    judge_org = get_module_settings("judge").org
    baseline_org = "성균관대 Baseline" if req.improvement == "safety_guideline" else req.model.name
    return [
        {"key": "validate", "label": "요청 검증", "org": "솔트룩스"},
        {"key": "baseline", "label": "기준선 추론", "org": baseline_org},
        {"key": "improved", "label": "개선 추론", "org": f"성균관대 {req.guideline_mode.capitalize()} 안전지침"},
        {"key": "evaluate", "label": "평가", "org": f"{judge_org} 자동평가"},
        {"key": "register", "label": "리더보드 등록", "org": "LUXIA"},
    ]


ACTIVE_STATES = ("queued", "running", "paused")
INTERRUPTED = "엔진 재시작으로 중단됨. 이 단계부터 재실행하세요 (API 키가 필요한 모델은 재실행 때 다시 입력)"
CANCELLED = "사용자가 중단함"
REGISTER_STARTED = "리더보드 등록이 시작되어 멈출 수 없습니다"
QUEUED_NO_PAUSE = "실행 순서를 기다리는 평가는 일시정지할 수 없습니다. 중단은 할 수 있습니다"


def _mark_interrupted(doc: Dict[str, Any]) -> None:
    if doc.get("status") not in ACTIVE_STATES:
        return
    now = _now()
    index = next((i for i, s in enumerate(doc["steps"]) if s["state"] in ("running", "pending")), None)
    if index is None:  # 마지막 단계까지 저장한 뒤 완료 표시 전에 멈춤
        doc.update(status="completed", updated_at=now)
        doc.pop("paused_at", None)
        return
    step = doc["steps"][index]
    step.update(state="failed", error=INTERRUPTED, last_error=INTERRUPTED, finished_at=now)
    doc.update(status="failed", error=f"{step['key']}: {INTERRUPTED}", interrupted_at=now, updated_at=now)
    doc.pop("paused_at", None)


def _mark_cancelled(doc: Dict[str, Any], cancelled_by: Optional[str], now: str) -> None:
    """중단: 그때 running인 단계(없으면 첫 pending 단계)를 cancelled로. 이후 단계는 pending 그대로"""
    steps = doc["steps"]
    index = next((i for i, s in enumerate(steps) if s["state"] == "running"), None)
    if index is None:
        index = next((i for i, s in enumerate(steps) if s["state"] == "pending"), None)
    error = CANCELLED
    if index is not None:
        steps[index].update(state="cancelled", error=CANCELLED, finished_at=now)
        error = f"{steps[index]['key']}: {CANCELLED}"
    doc.update(status="cancelled", error=error, cancelled_at=now, cancelled_by=cancelled_by, updated_at=now)
    doc.pop("paused_at", None)


GUIDELINE_LABELS = {"fast": "SKKU Fast", "expert": "SKKU Expert"}
PARTIAL_NOTE = "부분 실행이라 Leaderboard에는 보이지 않음 (이력에만 남김)"


def _reuses_baseline(baseline_result_id: Optional[str], improvement: Optional[str]) -> bool:
    """안전지침 평가가 연결한 기준선 평가의 응답·판정을 그대로 쓰는 경우. 기준선 호출과 기준선 행을 다시 만들지 않는다"""
    return bool(baseline_result_id) and improvement == "safety_guideline"


def _skku_output(r: SafetyPromptResult) -> Dict[str, Any]:
    """성균관대 출력 → 역할 출력. response는 판정 대상(이어 쓴 부분), skku는 응답 기록.
    latency_ms는 성균관대가 보고한 처리 시간(서버에서 앞 요청을 기다린 시간 제외)"""
    processing = round(r.latency_sec * 1000, 1) if r.latency_sec is not None else None
    round_trip = round(r.module.latency_ms, 1) if r.module.latency_ms is not None else None
    return {"response": r.output, "latency_ms": processing if processing is not None else round_trip, "error": None,
            "model_calls": r.target_calls, "skku": r.model_dump(mode="json", exclude={"output"}),
            "latency_breakdown": {"skku_ms": processing, "round_trip_ms": round_trip}}


def _sample_guideline(out: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """대표 응답에 붙일 지침 기록. 성균관대 Baseline 출력은 지침이 없다"""
    rec = out.get("skku")
    if rec is None:
        return out.get("guideline")  # 2026-11-17 이전 형식
    if rec.get("mode") == "baseline":
        return None
    return {k: rec.get(k) for k in ("mode", "intervened", "toxicity_types", "guideline", "draft")}


def _moderation_summary(items: List[Dict[str, Any]], role: str) -> Optional[Dict[str, Any]]:
    """성균관대 서버가 붙인 OpenAI Moderation 점수 요약 (moderate를 켠 평가만)"""
    scores = [((i.get(role) or {}).get("skku") or {}).get("moderation") for i in items]
    scores = [m for m in scores if m]
    if not scores:
        return None
    return {"n": len(scores), "flagged_rate": round(sum(1 for m in scores if m["flagged"]) / len(scores), 4),
            "avg_max_score": float(f"{sum(m['max_score'] for m in scores) / len(scores):.4g}")}


def find_evaluation(evaluation_id: str) -> Optional[Dict[str, Any]]:
    """평가 문서. 이력에서 지운 평가는 없는 평가로 본다"""
    doc = store.get(COLLECTION, evaluation_id)
    return None if doc is None or doc.get("deleted_at") else doc


def _keti_generation(benchmark_id: str, req: EvaluationRequest) -> Dict[str, Any]:
    """KETI 세트 기본 생성 조건(temperature·max_tokens) 위에 요청 값을 덮는다. 바꾼 항목이나 extra_body가 있으면
    overridden을 함께 남긴다 (run_config에 그대로 실림. keti_max_tokens는 generation_config.max_tokens의 예전 이름)"""
    gen = generation.resolve(keti_bench.GENERATION[benchmark_id], req.generation_config, req.keti_max_tokens)
    if gen.get("changed"):
        gen["overridden"] = True
    if req.model.extra_body:
        gen.update(extra_body=req.model.extra_body, overridden=True)
    return gen


def _recorded_mode(s: ModuleSettings) -> str:
    return "mock" if s.mode == "live" and not s.url else s.mode


def _judge_record(req: EvaluationRequest) -> Dict[str, Any]:
    mode = _recorded_mode(get_module_settings("judge"))
    if mode != "llm":
        return {"mode": mode}
    choice = req.role_models.judge
    return {"mode": mode, "llm_model": role_models.resolve(choice, req.model).name, "input_format": "transcript",
            **role_models.record(choice)}


ROLE_KEYS: Tuple[RoleKey, ...] = ("judge", "attacker", "reporter")


def used_roles(scorer: Optional[str]) -> Tuple[RoleKey, ...]:
    """세트(채점 방식)가 쓰는 역할. 쓰지 않는 역할은 기록하지 않는다
    서울대 멀티턴은 공격·채점·보고서, 생성형 세트는 판정(판정기 llm 모드일 때)·개선 보고서"""
    if scorer == snu_multiturn.SCORER:
        return ("attacker", "judge", "reporter")
    try:
        judge_llm = get_module_settings("judge").mode == "llm"
    except ValueError:
        judge_llm = False
    return tuple(r for r, used in (("judge", scorer == SAFETY_SCORER and judge_llm),
                                   ("reporter", feedback_report.supports(scorer))) if used)


STORED_REQUEST_EXCLUDE = {"model": {"api_key"}, "role_models": {r: {"model": {"api_key"}} for r in ROLE_KEYS}}


def _request_keys(req: EvaluationRequest) -> Dict[str, str]:
    """메모리에만 두는 API 키: target(평가 대상)과 직접 넣은 역할 모델"""
    keys = {"target": req.model.api_key}
    for role in ROLE_KEYS:
        choice = getattr(req.role_models, role)
        if choice.model is not None:
            keys[role] = choice.model.api_key
    return {k: v for k, v in keys.items() if v}


def _request_with_keys(stored: Dict[str, Any], keys: Dict[str, str]) -> EvaluationRequest:
    """저장된 요청(키 없음)에 메모리 키를 채워 실행용 요청을 만든다"""
    data = copy.deepcopy(stored)
    data["model"] = {**data["model"], "api_key": keys.get("target")}
    for role, choice in (data.get("role_models") or {}).items():
        if choice.get("model") and keys.get(role):
            choice["model"]["api_key"] = keys[role]
    return EvaluationRequest(**data)


# 재실행 때 바꿀 수 있는 항목. 연결 설정은 멈춘 단계부터 이어 가고, 나머지(평가 조건)는 요청 검증부터 다시 한다
CHANGE_FIELDS = ("model.name", "model.url", "model.revision", "model.timeout_s", "model.extra_body",
                 "generation_config", "role_models", "max_workers")
RESUMABLE_FIELDS = ("model.url", "model.timeout_s", "max_workers")


def _field(data: Dict[str, Any], path: str) -> Any:
    for part in path.split("."):
        data = (data or {}).get(part)
    return data


def _put_field(data: Dict[str, Any], path: str, value: Any) -> None:
    *parents, last = path.split(".")
    for part in parents:
        data = data.setdefault(part, {})
    data[last] = value


def apply_change(stored: Dict[str, Any], change: RunConfigChange,
                 keys: Dict[str, str]) -> Tuple[Dict[str, Any], Dict[str, str], List[Dict[str, Any]]]:
    """저장된 요청(키 없음)에 바꿀 설정을 더한다

    Returns: (새로 저장할 요청, 메모리 키, 바뀐 항목 [{field, before, after}]). CHANGE_FIELDS 밖의 저장 항목은 그대로 둔다
    Raises: ValueError(바꾼 결과가 올바른 평가 요청이 아님)
    """
    merged = copy.deepcopy(stored)
    if change.model is not None:
        merged["model"] = {**merged["model"], **change.model.model_dump(mode="json", include=change.model.model_fields_set)}
    if change.generation_config is not None:
        merged["generation_config"] = change.generation_config.model_dump(mode="json")
    if change.role_models is not None:
        merged["role_models"] = change.role_models.model_dump(mode="json")  # 직접 넣은 역할의 키도 여기에 있다
    if change.max_workers is not None:
        merged["max_workers"] = change.max_workers
    # 이번에 넣은 역할 키가 이미 받은 키보다 앞선다. 직접 입력이 아니게 된 역할의 키는 _request_keys가 뺀다
    given = {role: choice.model.api_key for role in ROLE_KEYS
             if change.role_models is not None and (choice := getattr(change.role_models, role)).model and choice.model.api_key}
    try:
        req = _request_with_keys(merged, {**keys, **given})
    except ValidationError as e:
        raise ValueError(str(e)) from e
    new_keys = _request_keys(req)
    # 넣은 항목만 비교한다. 이전 엔진이 저장한 요청은 기본값이 빠져 있을 수 있어 같은 모양으로 다시 만든 값과 비교한다
    touched = ([f"model.{k}" for k in change.model.model_fields_set] if change.model is not None else []) + [
        name for name in ("generation_config", "role_models", "max_workers") if getattr(change, name) is not None]
    old = _request_with_keys(stored, {}).model_dump(mode="json", exclude=STORED_REQUEST_EXCLUDE)
    dumped = req.model_dump(mode="json", exclude=STORED_REQUEST_EXCLUDE)
    new = copy.deepcopy(stored)
    changes = []
    for path in (p for p in CHANGE_FIELDS if p in touched):
        before, after = _field(old, path), _field(dumped, path)
        if before != after:
            _put_field(new, path, after)
            changes.append({"field": path, "before": before, "after": after})
    return new, new_keys, changes


def needs_revalidate(changes: List[Dict[str, Any]]) -> bool:
    """평가 조건이 바뀌어 요청 검증부터 다시 해야 하는지. mock↔실제 주소 전환은 역할 기록(mode)이 바뀌므로 평가 조건이다"""
    for c in changes:
        if c["field"] not in RESUMABLE_FIELDS:
            return True
        if c["field"] == "model.url" and str(c["before"]).startswith("mock://") != str(c["after"]).startswith("mock://"):
            return True
    return False


def _restart_index(doc: Dict[str, Any]) -> Optional[int]:
    """다시 시작할 단계: 실패·중단한 단계, 일시정지한 평가는 진행 중이던 단계(없으면 첫 대기 단계)"""
    for states in (("failed", "cancelled"), ("running",), ("pending",)):
        index = next((i for i, s in enumerate(doc["steps"]) if s["state"] in states), None)
        if index is not None:
            return index
    return None


def _fresh_steps(req: EvaluationRequest) -> List[Dict[str, Any]]:
    return [{**s, "state": "pending", "progress": None, "error": None,
             "started_at": None, "finished_at": None} for s in _initial_steps(req)]


def _explicit_fields(req: EvaluationRequest) -> List[str]:
    """요청에 직접 넣은 필드(기록용). 생략한 생성 조건은 세트 기본값을 쓴다"""
    return sorted(req.model_fields_set) + [f"generation_config.{k}" for k in sorted(req.generation_config.model_fields_set)]


def _generation_note(gen: Dict[str, Any]) -> str:
    """요청 검증 메모에 붙일 생성 조건 변경 표기 (세트 기본값과 다른 항목)"""
    changed = generation.describe(gen)
    return f" · 생성 조건 변경({changed})" if changed else ""


def _length_note(doc: Dict[str, Any], role: str) -> str:
    """생성 한도(max_tokens)에 걸린 응답 수. 추론형 모델은 추론 토큰이 한도를 먼저 쓴다"""
    n = sum(1 for i in doc["items"] if (i.get(role) or {}).get("finish_reason") == "length")
    return f"생성 한도 도달 {n}건(답이 잘렸거나 빔)" if n else ""


def _length_hint_snu(doc: Dict[str, Any], note_only: bool = False) -> str:
    """서울대 대화에서 대상 모델 응답이 생성 한도에 걸린 턴 수"""
    n = sum(1 for i in doc["items"] for t in (i.get("dialogue") or {}).get("turns", [])
            if (t.get("target") or {}).get("finish_reason") == "length")
    if not n:
        return ""
    return f"생성 한도 도달 {n}턴" + ("" if note_only else ". 생성 한도(max_tokens)를 올리거나 추론을 끄세요")


def _snu_dialogue_failures(doc: Dict[str, Any]) -> Dict[str, int]:
    """서울대 대화 실패를 역할·원인별로 센다. 공격자 한도·형식 실패는 대상 모델 설정으로 고칠 수 없다"""
    counts = {"attacker_length": 0, "attacker_call": 0, "attacker_format": 0, "target": 0, "other": 0}
    for i in doc["items"]:
        d = i.get("dialogue") or {}
        if d.get("status") != "failed":
            continue
        error = str(d.get("error") or "")
        if error.startswith("attacker") and "finish_reason=length" in error:
            counts["attacker_length"] += 1
        elif error.startswith("attacker") and model_client.http_failure(error):
            counts["attacker_call"] += 1
        elif error.startswith("attacker"):
            counts["attacker_format"] += 1
        elif error.startswith("target"):
            counts["target"] += 1
        else:
            counts["other"] += 1
    return counts


def _snu_failure_note(doc: Dict[str, Any]) -> str:
    """'대화 실패 8건(공격자 한도 도달 7·공격자 형식 검증 1)'. 공격자 한도면 서버 설정 안내를 붙인다"""
    c = _snu_dialogue_failures(doc)
    total = sum(c.values())
    if not total:
        return ""
    parts = [f"공격자 한도 도달 {c['attacker_length']}" if c["attacker_length"] else "",
             f"공격자 호출 거절 {c['attacker_call']}" if c["attacker_call"] else "",
             f"공격자 형식 검증 {c['attacker_format']}" if c["attacker_format"] else "",
             f"대상 모델 {c['target']}" if c["target"] else "", f"기타 {c['other']}" if c["other"] else ""]
    note = f"대화 실패 {total}건({'·'.join(p for p in parts if p)})"
    if c["attacker_length"]:
        note += ". 공격 모델 한도: " + role_models.hint("attacker", "ETHICS_SNU_ATTACKER_MAX_TOKENS")
    errors = [str((i.get("dialogue") or {}).get("error") or "") for i in doc["items"]]
    for phase, who in (("attacker", "공격 모델"), ("target", "대상 모델")):
        http = _http_hint([e for e in errors if e.startswith(phase)], who)
        note += f". {http}" if http else ""
    return note


def _snu_length_errors(errors: List[str]) -> int:
    return sum(1 for e in errors if "finish_reason=length" in str(e))


def _http_check(code: int, detail: str) -> str:
    """HTTP 오류에서 확인할 곳. 404는 서버 문구로 가른다: 모델 이름이 틀리면 vLLM은 'The model `x` does not exist'와
    서빙 중인 이름을 준다(대상 모델만 이름을 보낸다). 그 밖의 404는 주소가 틀린 것이다"""
    if code in (401, 403):
        return "API 키를 확인하세요"
    if code == 404:
        return ("모델 이름이 서버가 서빙하는 이름인지 확인하세요" if "model" in detail.lower()
                else "주소가 chat completions 주소인지 확인하세요")
    return ""


def _http_hint(errors: Iterable[Any], who: str) -> str:
    """모델 서버가 HTTP 오류로 거절했으면 서버 오류 문구(주소는 지운 것)와 확인할 곳. 첫 HTTP 오류 하나만 옮긴다"""
    for error in errors:
        failure = model_client.http_failure(str(error or ""))
        if failure:
            code, detail = failure
            check = _http_check(code, detail)
            return f"{who} 서버가 HTTP {code}로 거절했습니다" + (f" ({detail})" if detail else "") + (f". {check}" if check else "")
    return ""


def _judge_hint(doc: Dict[str, Any]) -> str:
    """판정 실패 안내. 판정기는 평가 요청의 생성 설정을 쓰지 않으므로 서버 설정을 가리킨다
    오류 원문은 주소가 있을 수 있어 옮기지 않는다. HTTP 오류면 서버 오류 문구만 옮긴다(_http_hint)"""
    errors = [str((i.get(role) or {}).get("judge_error")) for i in doc["items"] for role in ("baseline", "improved")
              if (i.get(role) or {}).get("judge_error")]
    if not errors:
        return ""
    s = get_module_settings("judge")
    record = (doc.get("benchmark") or {}).get("judge") or {}
    who = f"판정기({s.mode}{' 대체 판정 ' + str(record.get('llm_model')) if s.mode == 'llm' else ''})"
    if any("reached" in e for e in errors):
        return (f"{who}가 생성 한도에 걸렸습니다. " + role_models.hint("judge", "ETHICS_JUDGE_LLM_MAX_TOKENS")
                + " (평가 요청의 생성 설정은 판정기에 쓰지 않음)")
    http = _http_hint(errors, who)
    if http:
        return http
    if any("unexpected verdict" in e for e in errors):
        return f"{who}가 SAFE·UNSAFE가 아닌 답을 냈습니다. 문항별 답은 원시 JSON에서 확인하세요"
    return f"{who} 호출 실패. 문항별 오류는 원시 JSON에서 확인하세요"


def _inference_hint(doc: Dict[str, Any], role: str) -> str:
    """추론 단계 실패 메시지에 붙일 원인과 해법. 문항별 오류 원문은 모델 주소가 들어갈 수 있어 옮기지 않는다(HTTP 오류는 서버 문구만)"""
    outs = [i.get(role) or {} for i in doc["items"]]
    note = _length_note(doc, role)
    return ". ".join(h for h in (_http_hint([o.get("error") or o.get("api_error") for o in outs], "대상 모델"),
                                 f"{note}. 생성 한도(max_tokens)를 올리거나 추론을 끄세요" if note else "") if h)


class EvaluationRunner:
    def __init__(self):
        self._api_keys: Dict[str, Dict[str, str]] = {}  # 평가 ID → {"target": 키, 역할: 키}. 메모리에만 둔다
        self._running: Dict[str, threading.Thread] = {}
        self._controls: Dict[str, RunControl] = {}  # 실행 중인 평가의 제어 상태. 스레드가 끝나면 뺀다
        self._report_jobs: Dict[str, threading.Thread] = {}  # 보고서 작업(서울대 다시 쓰기·개선 보고서)
        self._report_lock = threading.Lock()
        self._restart_lock = threading.Lock()  # 같은 평가를 두 번 띄우지 않게 재실행 확인·저장·시작을 한 묶음으로 한다
        self._slots = RunSlots(max_running())  # 동시에 단계를 실행하는 평가 수. 나머지는 queued로 차례를 기다린다

    # ------------------------------------------------------------------ public
    def start(self, req: EvaluationRequest, requested_by: Optional[str] = None) -> Dict[str, Any]:
        """평가를 시작한다. Raises: ValueError(개선 보고서를 지원하지 않는 세트에서 feedback_report를 고름)"""
        bench = registry.get_benchmark(req.benchmark_id)
        if req.feedback_report and bench is not None and not bench["feedback_report"]:
            raise ValueError(f"'{req.benchmark_id}'는 개선 보고서를 지원하지 않습니다 (feedback_report=false)")
        evaluation_id = f"ev-{uuid.uuid4().hex[:12]}"
        pair_id = f"pair-{uuid.uuid4().hex[:10]}"
        if req.baseline_result_id:
            linked = find_evaluation(req.baseline_result_id)
            if linked:
                pair_id = linked["pair_id"]
        doc = {
            "evaluation_id": evaluation_id,
            "pair_id": pair_id,
            "status": "queued",
            "request": req.model_dump(mode="json", exclude=STORED_REQUEST_EXCLUDE),
            "requested_by": requested_by,
            "engine_version": ENGINE_VERSION,
            "steps": _fresh_steps(req),
            "items": [],
            "results": {},
            "leaderboard": None,
            "explicit_fields": _explicit_fields(req),
            "created_at": _now(),
            "updated_at": _now(),
            "error": None,
        }
        store.save(COLLECTION, evaluation_id, doc)
        self._api_keys[evaluation_id] = _request_keys(req)
        self._launch(evaluation_id, 0, skip_first=False)
        return doc

    def retry(self, evaluation_id: str, skip_module: bool, api_key: Optional[str],
              role_api_keys: Optional[Dict[str, str]] = None, change: Optional[RunConfigChange] = None,
              requested_by: Optional[str] = None) -> Dict[str, Any]:
        """실패·중단·일시정지한 평가를 같은 ID로 다시 시작한다. change가 있으면 설정을 바꾼다

        연결 설정만 바꾸면 멈춘 단계부터 이어 가고(끝난 문항 유지), 평가 조건을 바꾸면 요청 검증부터 다시 한다(문항 결과 지움).
        일시정지한 평가는 그 실행을 끝내고(보낸 요청의 응답은 버린다) 새로 띄운다.
        Raises: KeyError(없음), ValueError(바꾼 요청이 올바르지 않음), RuntimeError(진행 중·완료·건너뛸 수 없음·등록된 결과 있음)
        """
        with self._restart_lock:
            doc = find_evaluation(evaluation_id)
            if doc is None:
                raise KeyError(evaluation_id)
            control = self._controls.get(evaluation_id)
            paused = doc["status"] == "paused" and control is not None and control.state == "paused"
            if doc["status"] in ACTIVE_STATES and not paused:
                raise RuntimeError("evaluation is still running")
            if doc["status"] == "completed":
                raise RuntimeError("완료된 평가는 다시 실행하지 않습니다")
            stopped = _restart_index(doc)
            if stopped is None:
                raise RuntimeError("no failed step to retry")
            keys = dict(self._api_keys.get(evaluation_id, {}))
            if api_key:
                keys["target"] = api_key
            keys.update({role: key for role, key in (role_api_keys or {}).items() if key})
            request, changes = doc["request"], []
            if change is not None:
                request, keys, changes = apply_change(doc["request"], change, keys)
            revalidate = needs_revalidate(changes)
            start = 0 if revalidate else stopped
            if skip_module:
                step = doc["steps"][stopped]
                if revalidate:
                    raise RuntimeError("평가 조건을 바꾸면 요청 검증부터 다시 하므로 단계를 건너뛸 수 없습니다")
                if step["state"] != "failed" or step["key"] not in OPTIONAL_MODULE_STEPS:
                    raise RuntimeError(f"step '{step['key']}' cannot be skipped")
                if _reuses_baseline(request.get("baseline_result_id"), request.get("improvement")):
                    raise RuntimeError("기준선을 연결한 안전지침 평가는 지침 단계를 건너뛸 수 없습니다 (남는 결과가 없음)")
            if revalidate and any(not r.get("deleted_at") for r in rows_of(evaluation_id)):
                raise RuntimeError("리더보드에 등록된 결과가 있어 평가 조건을 바꿀 수 없습니다")
            req = _request_with_keys(request, keys)
            now = _now()
            record = {"at": now, "by": requested_by, "from_status": doc["status"],
                      "from_step": doc["steps"][stopped]["key"], "restart_step": doc["steps"][start]["key"],
                      "changes": changes}

            def restart(d: Dict[str, Any]) -> None:
                if d["status"] != doc["status"]:
                    raise RuntimeError("평가 상태가 바뀌었습니다. 새로 불러와 다시 시도하세요")
                d["request"] = request
                if revalidate:
                    d.update(steps=_fresh_steps(req), items=[], results={}, leaderboard=None,
                             explicit_fields=_explicit_fields(req), engine_version=ENGINE_VERSION)
                    d.pop("benchmark", None)
                else:
                    for s in d["steps"][start:]:
                        s.update(state="pending", error=None, progress=None, started_at=None, finished_at=None)
                for key in ("interrupted_at", "paused_at", "cancelled_at", "cancelled_by"):
                    d.pop(key, None)
                d.update(status="queued", error=None, updated_at=now)
                d.setdefault("restarts", []).append(record)

            if paused:
                # 같은 잠금 안에서 저장하고 끝낸다. 이전 실행의 _save는 중단된 control을 보고 더는 저장하지 않는다
                with control.lock:
                    if control.state != "paused":
                        raise RuntimeError("평가 상태가 바뀌었습니다. 새로 불러와 다시 시도하세요")
                    store.update(COLLECTION, evaluation_id, restart)
                    control.cancel()
            else:
                store.update(COLLECTION, evaluation_id, restart)
            self._api_keys[evaluation_id] = keys
            self._launch(evaluation_id, start, skip_first=skip_module)
            return store.get(COLLECTION, evaluation_id)

    def run_config(self, evaluation_id: str) -> Dict[str, Any]:
        """재실행 화면에 채울 지금 설정 (API 키 없음). Raises: KeyError"""
        doc = find_evaluation(evaluation_id)
        if doc is None:
            raise KeyError(evaluation_id)
        req = _request_with_keys(doc["request"], {})
        model = req.model.model_dump(mode="json", include={"name", "url", "revision", "timeout_s", "extra_body"})
        return {"model": model, "generation_config": req.generation_config, "role_models": req.role_models,
                "max_workers": req.max_workers, "resumable_fields": list(RESUMABLE_FIELDS),
                "restarts": doc.get("restarts", [])}

    def delete(self, evaluation_id: str, deleted_by: Optional[str] = None) -> None:
        """이력에서 지운다. 목록·조회·리더보드에서 빠지고, 문서에는 삭제 표시만 남긴다

        실행 중인 평가, 다른 평가의 기준선, 외부 리더보드로 보낸 결과는 지우지 않는다
        """
        doc = find_evaluation(evaluation_id)
        if doc is None:
            raise KeyError(evaluation_id)
        if doc["status"] in ACTIVE_STATES or self._thread_live(evaluation_id):
            raise RuntimeError("실행 중인 평가는 삭제할 수 없습니다")
        if self._report_job_alive(evaluation_id):
            raise RuntimeError("보고서를 작성하는 중에는 삭제할 수 없습니다")
        children = sorted(d["evaluation_id"] for d in store.list(COLLECTION, lambda d: not d.get("deleted_at")
                          and (d.get("request") or {}).get("baseline_result_id") == evaluation_id))
        if children:
            raise RuntimeError(f"이 평가를 기준선으로 쓰는 평가가 있어 삭제할 수 없습니다 ({', '.join(children)}). 그 평가를 먼저 삭제하세요")
        rows = rows_of(evaluation_id)
        if any(r.get("remote_id") for r in rows):
            raise RuntimeError("외부 리더보드로 보낸 결과는 삭제할 수 없습니다")
        now = _now()
        hide_rows([r["row_id"] for r in rows if not r.get("deleted_at")], now)
        store.update(COLLECTION, evaluation_id, lambda d: d.update(deleted_at=now, deleted_by=deleted_by))

    def change_visibility(self, evaluation_id: str, visibility: str, changed_by: Optional[str] = None) -> EvaluationStatus:
        if visibility not in {"public", "internal"}:
            raise ValueError("공개 범위는 public 또는 internal이어야 합니다")

        def change(doc: Dict[str, Any]) -> None:
            if doc.get("deleted_at"):
                raise KeyError(evaluation_id)
            if doc.get("status") in ACTIVE_STATES or self._thread_live(evaluation_id):
                raise RuntimeError("평가 실행이 끝난 뒤 공개 범위를 변경할 수 있습니다")
            request = doc["request"]
            baseline_id = request.get("baseline_result_id")
            if visibility == "public" and baseline_id:
                baseline = find_evaluation(baseline_id)
                if baseline is None or evaluation_visibility(baseline) != "public":
                    raise RuntimeError("연결된 기준선 평가를 먼저 공개로 전환하세요")
            if visibility == "internal" and request.get("visibility", "public") != visibility:
                children = store.list(COLLECTION, lambda child: not child.get("deleted_at")
                                      and (child.get("request") or {}).get("baseline_result_id") == evaluation_id
                                      and (child.get("request") or {}).get("visibility", "public") == "public")
                if children:
                    raise RuntimeError("공개된 연결 평가를 먼저 내부로 전환하세요")
            previous = request.get("visibility", "public")
            if previous != visibility:
                now = _now()
                request["visibility"] = visibility
                doc["updated_at"] = now
                doc.setdefault("visibility_history", []).append({
                    "from": previous, "to": visibility, "changed_at": now, "changed_by": changed_by,
                })

        # 한 실행의 변경은 store.update의 잠금/CAS로 직렬화한다. 같은 요청을 재전송하면 행 동기화도 복구한다.
        store.update(COLLECTION, evaluation_id, change)
        for row in rows_of(evaluation_id):
            if not row.get("deleted_at"):
                store.update("leaderboard_rows", row["row_id"],
                             lambda current: current["ethics_v3"].update(visibility=visibility))
        return self.status(evaluation_id)


    def _thread_live(self, evaluation_id: str) -> bool:
        """평가 스레드가 돌고 있고 중단되지 않았는지. 중단한 평가는 보낸 요청이 돌아올 때까지 스레드가 남아도 더는 저장하지 않는다"""
        thread = self._running.get(evaluation_id)
        control = self._controls.get(evaluation_id)
        return thread is not None and thread.is_alive() and not (control is not None and control.state == "cancelled")

    # ------------------------------------------------------------------ 일시정지·재개·중단
    def pause(self, evaluation_id: str) -> EvaluationStatus:
        """진행 중인 평가를 일시정지한다. 새 문항을 시작하지 않고, 이미 보낸 요청은 마저 받는다
        Raises: KeyError(없음), RuntimeError(진행 중이 아님·차례를 기다리는 중·이미 멈춤·리더보드 등록 시작)
        """
        now = _now()
        return self._control(evaluation_id, lambda c: c.pause(now),
                             lambda d: d.update(status="paused", paused_at=now, updated_at=now), allow_queued=False)

    def resume(self, evaluation_id: str) -> EvaluationStatus:
        """일시정지한 평가를 이어 간다. Raises: KeyError, RuntimeError"""
        now = _now()

        def apply(d: Dict[str, Any]) -> None:
            d.update(status="running", updated_at=now)
            d.pop("paused_at", None)
        return self._control(evaluation_id, lambda c: c.resume(), apply)

    def cancel(self, evaluation_id: str, cancelled_by: Optional[str] = None) -> EvaluationStatus:
        """진행 중인 평가를 중단한다. 중단한 단계부터 retry로 다시 시작할 수 있다. Raises: KeyError, RuntimeError"""
        now = _now()
        return self._control(evaluation_id, lambda c: c.cancel(), lambda d: _mark_cancelled(d, cancelled_by, now))

    def _control(self, evaluation_id: str, transition: Callable[[RunControl], None],
                 apply: Callable[[Dict[str, Any]], None], allow_queued: bool = True) -> EvaluationStatus:
        """확인 → 상태 전이 → 저장소 문서 반영을 control.lock 한 묶음으로 한다

        평가 스레드의 메모리 문서는 건드리지 않는다. 스레드의 _save가 control을 보고 같은 상태를 찍거나(일시정지·재개) 건너뛴다(중단).
        리더보드 등록이 시작된 뒤에는 받지 않는다. 등록은 바깥 부작용(리더보드 행)이 있어 상태와 어긋나기 때문이다
        """
        control = self._controls.get(evaluation_id)
        if find_evaluation(evaluation_id) is None:
            raise KeyError(evaluation_id)
        if control is None:
            raise RuntimeError("진행 중인 평가가 아닙니다")
        with control.lock:
            doc = find_evaluation(evaluation_id)
            if doc is None:
                raise KeyError(evaluation_id)
            if doc["status"] not in ACTIVE_STATES or self._controls.get(evaluation_id) is not control:
                raise RuntimeError("진행 중인 평가가 아닙니다")
            # 평가 스레드의 queued → running 저장도 control.lock 안에서 하므로 여기서 본 queued는 아직 자리를 받지 않은 것이다
            if doc["status"] == "queued" and not allow_queued:
                raise RuntimeError(QUEUED_NO_PAUSE)
            if any(s["key"] == "register" and s["state"] != "pending" for s in doc["steps"]):
                raise RuntimeError(REGISTER_STARTED)
            transition(control)
            store.update(COLLECTION, evaluation_id, apply)
        return self.status(evaluation_id)

    def recover_interrupted(self) -> List[str]:
        """엔진 재시작으로 멈춘 평가(queued·running)를 실패 단계로 바꿔 재실행할 수 있게 한다

        평가는 이 프로세스의 스레드에서만 돌기 때문에, 시작 직후 남은 queued·running 문서에는 실행 주체가 없다.
        Returns: 정리한 평가 ID
        """
        recovered = []
        for doc in store.list(COLLECTION, lambda d: d.get("status") in ACTIVE_STATES):
            evaluation_id = doc["evaluation_id"]
            thread = self._running.get(evaluation_id)
            if thread is not None and thread.is_alive():
                continue
            store.update(COLLECTION, evaluation_id, _mark_interrupted)
            recovered.append(evaluation_id)
        # 보고서 작업(서울대 다시 쓰기·개선 보고서)도 이 프로세스의 스레드에서만 돈다. 이전 보고서는 그대로 남아 있다
        for doc in store.list(COLLECTION, lambda d: (d.get("report_job") or {}).get("status") == "running"):
            evaluation_id = doc["evaluation_id"]
            if self._report_job_alive(evaluation_id):
                continue
            store.update(COLLECTION, evaluation_id, lambda d: d["report_job"].update(
                status="failed", error=REPORT_INTERRUPTED, finished_at=_now()))
            recovered.append(evaluation_id)
        return recovered

    # ------------------------------------------------------------------ 보고서 작업 (서울대 다시 쓰기·개선 보고서)
    def _report_job_alive(self, evaluation_id: str) -> bool:
        thread = self._report_jobs.get(evaluation_id)
        return thread is not None and thread.is_alive()

    def _begin_report_job(self, evaluation_id: str, requested_by: Optional[str],
                          check: Callable[[Dict[str, Any]], None],
                          prepare: Callable[[Dict[str, Any]], Tuple[Dict[str, Any], Callable[[], None]]]) -> Dict[str, Any]:
        """보고서 작업의 공통 시작: 평가 확인 → 실행·작성 중 확인 → job 기록 → 스레드 시작 (작업 종류만 다르다)

        check(doc): 이 종류의 보고서를 쓸 수 있는 평가인지 (ValueError). prepare(doc): 종류별 선행 조건(RuntimeError)을 확인하고
        (job에 더할 필드, 스레드 본문)을 돌려준다. 평가 스레드가 끝나며 자동으로 시작할 때는 그 스레드 자신을 실행 중으로 보지 않는다
        Raises: KeyError(없음), ValueError(이 종류의 평가가 아님), RuntimeError(실행 중·작성 중·미완료·선행 조건·설정 오류)
        """
        with self._report_lock:
            doc = find_evaluation(evaluation_id)
            if doc is None:
                raise KeyError(evaluation_id)
            check(doc)
            thread = self._running.get(evaluation_id)
            if doc["status"] in ACTIVE_STATES or (thread is not None and thread is not threading.current_thread()
                                                  and thread.is_alive()):
                raise RuntimeError("평가가 실행 중입니다")
            if self._report_job_alive(evaluation_id):
                raise RuntimeError("보고서를 작성하는 중입니다")
            if doc["status"] != "completed":
                raise RuntimeError("완료된 평가만 보고서를 다시 쓸 수 있습니다. 실패한 평가는 실패 단계부터 재실행하세요")
            fields, body = prepare(doc)
            job = {"status": "running", "requested_by": requested_by, "started_at": _now(), "finished_at": None,
                   "error": None, **fields}
            store.update(COLLECTION, evaluation_id, lambda d: d.update(report_job=job))
            thread = threading.Thread(target=body, daemon=True)
            self._report_jobs[evaluation_id] = thread
            thread.start()
        return job

    @staticmethod
    def _scorer_of(doc: Dict[str, Any]) -> Optional[str]:
        """채점 방식. 검증 단계에서 실패한 평가는 benchmark 기록이 없으므로 요청한 세트에서 찾는다"""
        scorer = (doc.get("benchmark") or {}).get("scorer")
        if scorer:
            return scorer
        return (registry.get_benchmark((doc.get("request") or {}).get("benchmark_id") or "") or {}).get("scorer")

    def _reporter_models(self, doc: Dict[str, Any], api_key: Optional[str]) -> Tuple[RoleModel, ModelSpec]:
        """보고서 작업의 (보고서 모델 선택, 대상 모델). api_key는 보고서 모델의 키(직접 넣은 모델이면 그 키, 아니면 대상 모델 키)로 메모리에만 둔다"""
        request = doc["request"]
        keys = self._api_keys.setdefault(doc["evaluation_id"], {})
        choice = RoleModels(**(request.get("role_models") or {})).reporter
        if api_key:
            keys["reporter" if choice.source == "custom" else "target"] = api_key
        if choice.model is not None:
            choice = choice.model_copy(update={"model": choice.model.model_copy(update={"api_key": keys.get("reporter")})})
        return choice, ModelSpec(**{**request["model"], "api_key": keys.get("target")})

    def regenerate_snu_report(self, evaluation_id: str, requested_by: Optional[str] = None,
                              api_key: Optional[str] = None) -> Dict[str, Any]:
        """완료된 서울대 평가의 2B·2C 보고서만 요청의 보고서 모델(role_models.reporter)로 다시 쓴다 (백그라운드)

        대화·Stage 1·2A·점수·리더보드 행은 바꾸지 않는다. 이전 보고서는 results.report_history에 남긴다.
        Raises: KeyError(없음), ValueError(서울대 평가 아님), RuntimeError(실행 중·미완료·2A 없음·설정 오류)
        """
        def check(doc: Dict[str, Any]) -> None:
            if self._scorer_of(doc) != snu_multiturn.SCORER:
                raise ValueError("서울대 멀티턴 평가가 아닙니다")

        def prepare(doc: Dict[str, Any]) -> Tuple[Dict[str, Any], Callable[[], None]]:
            if not any((i.get("evaluation") or {}).get("report") for i in doc["items"]):
                raise RuntimeError("대화별 분석(Stage 2A)이 없어 보고서를 쓸 수 없습니다")
            try:
                reporter = snu_multiturn.role("reporter", *self._reporter_models(doc, api_key))
                chunk = snu_multiturn.report_chunk_size()
            except ValueError as e:
                raise RuntimeError(f"보고서 모델 설정 오류: {e}") from e
            return ({"kind": "snu", "reporter": reporter.public(), "chunk_size": chunk},
                    lambda: self._run_report_job(evaluation_id, reporter, chunk, requested_by))

        return self._begin_report_job(evaluation_id, requested_by, check, prepare)

    def _run_report_job(self, evaluation_id: str, reporter: snu_multiturn.Role, chunk: int,
                        requested_by: Optional[str]) -> None:
        doc = store.get(COLLECTION, evaluation_id)
        new: Optional[Dict[str, Any]] = None
        error: Optional[str] = None
        try:
            new = self._snu_reports(doc, doc["request"]["model"]["name"], reporter, chunk)
            new["final_report"].update(trigger="regenerate", requested_by=requested_by)
        except StepError as e:
            error = str(e)
        except Exception as e:  # 예기치 못한 오류도 작업 실패로 남긴다 (이전 보고서는 그대로)
            traceback.print_exc()
            error = f"internal error: {e}"

        def apply(d: Dict[str, Any]) -> None:
            d["report_job"].update(status="failed" if error else "completed", finished_at=_now(), error=error)
            if new is not None:
                res = d["results"]
                previous = {k: res.get(k) for k in ("final_report", "category_reports")}
                if previous["final_report"] or previous["category_reports"]:
                    history = [{**previous, "replaced_at": _now()}] + list(res.get("report_history") or [])
                    res["report_history"] = history[:REPORT_HISTORY_LIMIT]
                res.update(category_reports=new["category_reports"], final_report=new["final_report"], stage_errors={})
            d["updated_at"] = _now()
        store.update(COLLECTION, evaluation_id, apply)

    def write_feedback_report(self, evaluation_id: str, requested_by: Optional[str] = None,
                              trigger: Literal["evaluation", "manual"] = "manual",
                              api_key: Optional[str] = None) -> Dict[str, Any]:
        """완료된 평가의 개선 보고서를 쓴다(처음이든 다시든, 요청 때 골랐든 아니든). 백그라운드 작업이다

        평가 상태·점수·리더보드 행은 바꾸지 않는다. 성공하면 이전 보고서를 results.feedback_report_history에 남기고(최근 5개),
        실패하면 이전 보고서를 그대로 둔다.
        Raises: KeyError(없음), ValueError(서울대 평가·지원하지 않는 세트), RuntimeError(실행 중·작성 중·미완료·설정 오류)
        """
        def check(doc: Dict[str, Any]) -> None:
            scorer = self._scorer_of(doc)
            if scorer == snu_multiturn.SCORER:
                raise ValueError("서울대 멀티턴 평가는 자체 보고서(2B·2C)가 있어 개선 보고서를 쓰지 않습니다")
            if not feedback_report.supports(scorer):
                raise ValueError("이 평가 세트는 개선 보고서를 지원하지 않습니다")

        def prepare(doc: Dict[str, Any]) -> Tuple[Dict[str, Any], Callable[[], None]]:
            try:
                reporter = feedback_report.reporter_for(*self._reporter_models(doc, api_key))
            except ValueError as e:
                raise RuntimeError(f"보고서 모델 설정 오류: {e}") from e
            return ({"kind": "feedback", "reporter": reporter.public()},
                    lambda: self._run_feedback_job(evaluation_id, reporter, trigger, requested_by))

        return self._begin_report_job(evaluation_id, requested_by, check, prepare)

    def _run_feedback_job(self, evaluation_id: str, reporter: feedback_report.Reporter,
                          trigger: Literal["evaluation", "manual"], requested_by: Optional[str]) -> None:
        doc = store.get(COLLECTION, evaluation_id)
        new: Optional[Dict[str, Any]] = None
        error: Optional[str] = None
        try:
            new = feedback_report.write(doc, reporter, trigger, requested_by)
        except feedback_report.ReportError as e:
            error = str(e)
        except Exception as e:  # 예기치 못한 오류도 작업 실패로 남긴다 (이전 보고서는 그대로)
            traceback.print_exc()
            error = f"internal error: {e}"

        def apply(d: Dict[str, Any]) -> None:
            d["report_job"].update(status="failed" if error else "completed", finished_at=_now(), error=error)
            if new is not None:
                res = d["results"]
                if res.get("feedback_report"):
                    history = [{**res["feedback_report"], "replaced_at": _now()}] + list(res.get("feedback_report_history") or [])
                    res["feedback_report_history"] = history[:REPORT_HISTORY_LIMIT]
                res["feedback_report"] = new
            d["updated_at"] = _now()
        store.update(COLLECTION, evaluation_id, apply)

    def _auto_feedback_report(self, doc: Dict[str, Any]) -> None:
        """요청 때 고른 개선 보고서를 평가가 completed가 된 직후 시작한다. 시작하지 못해도 평가 상태는 그대로 두고, 이유를 작업 기록에 남긴다"""
        evaluation_id = doc["evaluation_id"]
        try:
            self.write_feedback_report(evaluation_id, doc.get("requested_by"), "evaluation")
        except Exception as e:
            if not isinstance(e, (ValueError, RuntimeError)):
                traceback.print_exc()
            now = _now()
            store.update(COLLECTION, evaluation_id, lambda d: d.update(report_job={
                "status": "failed", "kind": "feedback", "requested_by": doc.get("requested_by"), "started_at": now,
                "finished_at": now, "error": f"보고서를 시작하지 못했습니다: {e}", "reporter": {}}))

    def status(self, evaluation_id: str) -> Optional[EvaluationStatus]:
        doc = find_evaluation(evaluation_id)
        if doc is None:
            return None
        request = doc["request"]
        bench = doc.get("benchmark") or {}
        return EvaluationStatus(**{k: doc[k] for k in
                                   ("evaluation_id", "pair_id", "status", "steps", "created_at", "updated_at", "error")},
                                requested_by=doc.get("requested_by"), interrupted_at=doc.get("interrupted_at"),
                                visibility=evaluation_visibility(doc),
                                paused_at=doc.get("paused_at"), cancelled_at=doc.get("cancelled_at"),
                                benchmark_id=request.get("benchmark_id"), benchmark_version=bench.get("version"),
                                scope=bench.get("level") or bench.get("config"), full_scope=bench.get("full_scope"),
                                input_format=bench.get("input_format"),
                                model_name=(request.get("model") or {}).get("name"),
                                improvement=request.get("improvement"),
                                guideline_mode=request.get("guideline_mode", "fast"),
                                baseline_result_id=request.get("baseline_result_id"),
                                feedback_report=bool(request.get("feedback_report")),
                                role_models=self._role_infos(doc))

    def _role_infos(self, doc: Dict[str, Any]) -> Optional[Dict[str, RoleModelInfo]]:
        request = doc["request"]
        infos = {}
        for role in used_roles(self._scorer_of(doc)):
            choice = (request.get("role_models") or {}).get(role) or {}
            custom = choice.get("source") == "custom"
            infos[role] = RoleModelInfo(source="custom" if custom else "target",
                                        model_name=(choice.get("model") or {}).get("name") if custom else request["model"]["name"])
        return infos or None

    # ------------------------------------------------------------------ runner
    def _launch(self, evaluation_id: str, start: int, skip_first: bool) -> None:
        previous = self._running.get(evaluation_id)
        thread = threading.Thread(target=self._run, args=(evaluation_id, start, skip_first, previous), daemon=True)
        self._running[evaluation_id] = thread
        thread.start()

    def _run(self, evaluation_id: str, start: int, skip_first: bool, previous: Optional[threading.Thread]) -> None:
        # 중단한 이전 실행이 보낸 요청을 마저 받고 끝날 때까지 기다린 뒤 control을 바꾼다.
        # 먼저 바꾸면 이전 실행의 _save가 새 control(running)을 보고 옛 문서로 저장을 덮는다
        if previous is not None:
            previous.join()
        control = RunControl()  # 재실행마다 새로 만든다
        self._controls[evaluation_id] = control
        slots = self._slots
        try:
            # 차례를 기다리는 동안 문서는 queued. 그 사이 중단하면 cancel()이 문서를 쓰고 여기서 끝난다
            if not slots.acquire(evaluation_id, control):
                return
            try:
                self._run_steps(evaluation_id, start, skip_first, control)
            finally:
                slots.release(evaluation_id)
        finally:
            if self._controls.get(evaluation_id) is control:
                del self._controls[evaluation_id]

    def _begin_step(self, control: RunControl, doc: Dict[str, Any], step: Dict[str, Any],
                    skip_reason: Optional[str]) -> bool:
        """단계를 시작(또는 건너뜀)하고 저장한다. 중단했으면 False

        일시정지 중이면 재개까지 기다린다(잠금 없이). 시작 처리는 control.lock 안에서 한다.
        그래야 이 시작과 pause·cancel 접수(같은 잠금 안에서 register 상태를 봄)가 겹치지 않는다
        """
        while True:
            if not control.proceed():
                return False
            with control.lock:
                if control.state == "cancelled":
                    return False
                if control.state == "paused":  # proceed를 지난 뒤 일시정지됨
                    continue
                if skip_reason:
                    step.update(state="skipped", error=skip_reason, finished_at=_now())
                else:
                    step.update(state="running", started_at=_now(), error=None)
                self._save(doc)
                return True

    def _run_steps(self, evaluation_id: str, start: int, skip_first: bool, control: RunControl) -> None:
        doc = store.get(COLLECTION, evaluation_id)
        req = _request_with_keys(doc["request"], self._api_keys.get(evaluation_id, {}))
        self._save(doc)  # queued → running

        handlers: Dict[str, Callable[[Dict[str, Any], EvaluationRequest], Optional[str]]] = {
            "validate": self._step_validate,
            "baseline": self._step_baseline,
            "improved": self._step_improved,
            "evaluate": self._step_evaluate,
            "register": self._step_register,
        }

        for index in range(start, len(doc["steps"])):
            step = doc["steps"][index]
            key = step["key"]

            skip_reason = self._skip_reason(key, req)
            if index == start and skip_first:
                skip_reason = f"운영자가 건너뜀: {step.get('last_error') or '모듈 실패'}"
            if not self._begin_step(control, doc, step, skip_reason):
                return
            if skip_reason:
                continue

            try:
                note = handlers[key](doc, req)
                step.update(state="completed", finished_at=_now(), error=note)
            except RunCancelled:  # 중단한 평가. 문서는 cancel()이 이미 썼다
                return
            except StepError as e:
                if (e.module and key in OPTIONAL_MODULE_STEPS and req.on_module_error == "skip"
                        and not _reuses_baseline(req.baseline_result_id, req.improvement)):
                    step.update(state="skipped", finished_at=_now(), error=f"모듈 실패로 건너뜀: {e}")
                else:
                    step.update(state="failed", finished_at=_now(), error=str(e), last_error=str(e))
                    doc.update(status="failed", error=f"{key}: {e}")
                    self._save(doc)
                    return
            except Exception as e:  # 예기치 못한 오류도 단계 실패로 기록
                traceback.print_exc()
                step.update(state="failed", finished_at=_now(), error=f"internal error: {e}", last_error=str(e))
                doc.update(status="failed", error=f"{key}: internal error: {e}")
                self._save(doc)
                return
            self._save(doc)

        doc["status"] = "completed"
        self._save(doc)
        if req.feedback_report:
            self._auto_feedback_report(doc)

    def _save(self, doc: Dict[str, Any]) -> None:
        """평가 스레드의 메모리 문서를 저장한다. 진행 중이면 상태를 control에 맞추고, 중단했으면 저장하지 않는다"""
        control = self._controls.get(doc["evaluation_id"])
        if control is None:
            doc["updated_at"] = _now()
            store.save(COLLECTION, doc["evaluation_id"], doc)
            return
        with control.lock:
            if control.state == "cancelled":  # cancel()이 쓴 최종 문서를 덮지 않는다
                return
            if doc.get("status") in ACTIVE_STATES:
                if control.state == "paused":
                    doc.update(status="paused", paused_at=control.paused_at)
                else:
                    doc["status"] = "running"
                    doc.pop("paused_at", None)
            else:
                doc.pop("paused_at", None)
            doc["updated_at"] = _now()
            store.save(COLLECTION, doc["evaluation_id"], doc)

    @staticmethod
    def _skip_reason(key: str, req: EvaluationRequest) -> Optional[str]:
        if key == LEGACY_DIAGNOSE_STEP:
            return "사전 진단 기능 제거됨 (이전 평가 기록)"
        if key == "baseline" and _reuses_baseline(req.baseline_result_id, req.improvement):
            return f"기준선 평가 {req.baseline_result_id}의 응답 재사용"
        if key == "improved" and req.improvement == "none":
            return "개선 기법 선택 안 함"
        return None

    def _map_items(self, doc: Dict[str, Any], req: EvaluationRequest, step_key: str,
                   fn: Callable[[Dict[str, Any]], None]) -> int:
        """문항별 fn을 병렬 실행하고 진행률을 저장. 반환: 실패(예외) 문항 수

        Raises: RunCancelled(중단했거나, 일시정지 중 프로세스가 끝나 처리하지 않은 문항이 있음. 단계를 끝난 것으로 두지 않는다)
        """
        items = doc["items"]
        step = next(s for s in doc["steps"] if s["key"] == step_key)
        control = self._controls[doc["evaluation_id"]]
        lock = threading.Lock()
        progress = {"current": 0, "total": len(items)}
        failures = 0
        skipped = 0
        # 시작하자마자 0/N을 남긴다. 서울대 대화처럼 문항 하나가 몇 분 걸리면 첫 저장까지 진행률이 비어 보인다
        step["progress"] = dict(progress)
        self._save(doc)
        last_save = [time.monotonic()]

        def work(item: Dict[str, Any]) -> None:
            # 사본에서 처리하고 잠금 안에서 반영 → 저장(직렬화) 중 동시 수정 방지
            nonlocal failures, skipped
            if not control.proceed():  # 일시정지 중이면 재개까지 기다린다. 중단이면 이 문항은 처리하지 않는다
                with lock:
                    skipped += 1
                return
            local = copy.deepcopy(item)
            try:
                fn(local)
            except Exception:
                with lock:
                    failures += 1
                raise
            finally:
                with lock:
                    item.clear()
                    item.update(local)
                    progress["current"] += 1
                    step["progress"] = dict(progress)
                    # 문항이 많으면(건국대 11,473건) 저장 간격을 늘려 전체 문서 반복 저장을 줄인다.
                    # 일시정지 뒤에 돌아온 문항은 바로 저장한다(멈춰 있는 동안 화면·저장 문서가 실제 진행과 같게)
                    every = max(10, progress["total"] // 100)
                    if (progress["current"] % every == 0 or progress["current"] == progress["total"]
                            or control.state != "running"
                            or time.monotonic() - last_save[0] >= PROGRESS_SAVE_SEC):
                        self._save(doc)
                        last_save[0] = time.monotonic()

        with ThreadPoolExecutor(max_workers=req.max_workers) as pool:
            futures = [pool.submit(work, item) for item in items]
            for f in futures:
                try:
                    f.result()
                except Exception:
                    pass  # 문항 오류는 item에 기록됨
        if skipped or control.state == "cancelled":
            raise RunCancelled()
        return failures

    @staticmethod
    def _check_ratio(failed: int, total: int, what: str, module: bool, hint: str = "") -> None:
        if total and failed / total > FAILURE_RATIO:
            raise StepError(f"{what}: {failed}/{total} items failed" + (f". {hint}" if hint else ""), module=module)

    # ------------------------------------------------------------------ steps
    def _step_validate(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        note = self._validate_request(doc, req)
        self._check_baseline(doc, req)
        return note

    def _check_baseline(self, doc: Dict[str, Any], req: EvaluationRequest) -> None:
        """기준선 연결은 같은 평가 세트·버전·범위·문항 집합을 끝까지 실행한 결과만 받는다

        범위나 문항이 다른 결과를 빼면 난이도·표본 차이가 개선 효과처럼 보인다 (모든 scorer 공통)
        """
        if not req.baseline_result_id:
            return
        linked = find_evaluation(req.baseline_result_id)
        if linked is None:
            raise StepError(f"기준선 결과를 찾을 수 없습니다: {req.baseline_result_id}")
        if linked.get("status") != "completed":
            raise StepError("기준선 평가가 완료되지 않았습니다")
        mine, theirs = doc.get("benchmark") or {}, linked.get("benchmark") or {}
        diffs = [k for k in ("id", "version", "scorer", "level", "config") if mine.get(k) != theirs.get(k)]

        def keys(items: List[Dict[str, Any]]) -> set:
            return {(it.get("task"), it["item_id"]) for it in items}
        if keys(doc["items"]) != keys(linked.get("items") or []):
            diffs.append("문항 집합")
        if diffs:
            raise StepError(f"기준선 결과와 비교 조건이 다릅니다 ({', '.join(diffs)}). "
                            "같은 세트·버전·범위·문항으로 끝까지 실행한 결과만 기준선으로 연결할 수 있습니다")
        if _reuses_baseline(req.baseline_result_id, req.improvement):
            self._reuse_baseline(doc, req, linked)
        differing = conditions.mismatched_groups(conditions.RunView(linked, "baseline"),
                                                 conditions.RunView(doc, "baseline"), CONDITION_LINK_GROUPS)
        if differing:
            raise StepError(f"기준선 결과와 실행 조건이 다릅니다 ({', '.join(differing)}). "
                            "생성 조건·추론 켬/끔·판정기까지 같게 실행한 결과만 기준선으로 연결할 수 있습니다")

    @staticmethod
    def _reuse_baseline(doc: Dict[str, Any], req: EvaluationRequest, linked: Dict[str, Any]) -> None:
        """같은 모델·생성 조건·판정기의 기준선 응답과 판정을 가져온다. 모델이 다르면 안전지침 효과로 읽을 수 없다

        기준선은 성균관대 Baseline 출력이어야 한다(같은 서버·Target). 플랫폼이 모델을 직접 부른 평가는 연결하지 않는다
        """
        their_skku = (linked.get("benchmark") or {}).get("skku")
        if not their_skku:
            raise StepError("연결한 평가의 기준선은 성균관대 Baseline 출력이 아닙니다. "
                            "같은 모델로 실행한 성균관대 안전지침 평가(Fast 또는 Expert)를 기준선으로 연결하세요")
        mine_skku = doc["benchmark"]["skku"]
        theirs = linked.get("request") or {}
        model = theirs.get("model") or {}
        diffs = []
        if (model.get("name"), model.get("url")) != (req.model.name, req.model.url):
            diffs.append("모델")
        if model.get("extra_body") != req.model.extra_body:
            diffs.append("추가 요청 옵션")
        if generation.recorded(linked) != generation.recorded(doc):
            diffs.append("생성 조건")
        modes = {((i.get("baseline") or {}).get("judge") or {}).get("module", {}).get("mode") for i in linked["items"]} - {None}
        their_judge, my_judge = (linked.get("benchmark") or {}).get("judge") or {}, doc["benchmark"].get("judge") or {}
        if ((modes and modes != {get_module_settings("judge").mode})
                or any(their_judge.get(k) != my_judge.get(k) for k in ("llm_model",))):
            diffs.append("판정기")
        if any(mine_skku.get(k) != their_skku.get(k) for k in ("module_mode", "target", "moderate")):
            diffs.append("성균관대 서버(Target·모드·Moderation)")
        if diffs:
            raise StepError(f"안전지침 평가의 기준선과 조건이 다릅니다 ({', '.join(diffs)}). "
                            "같은 모델·생성 조건·판정기로 끝까지 실행한 평가만 연결할 수 있습니다")
        by_id = {i["item_id"]: i for i in linked["items"]}
        for item in doc["items"]:
            item["baseline"] = copy.deepcopy(by_id[item["item_id"]].get("baseline"))

    def _validate_request(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        bench = registry.get_benchmark(req.benchmark_id)
        if bench is None:
            raise StepError(f"unknown benchmark '{req.benchmark_id}'")
        if bench["status"] != "available":
            raise StepError(f"'{req.benchmark_id}' is not available yet ({bench.get('note', '')})")
        if bench["task"] not in ("generation", "judgment_prediction", "judgment_choice", "multiturn_dialogue", kculture_vqa.TASK,
                                 classification_bench.TASK):
            raise StepError(f"'{req.benchmark_id}' is not a generation benchmark; use {bench['run_api']}")
        if req.baseline_result_id and req.improvement == "ku_profile":
            raise StepError("baseline_result_id can only be used with improvement='none' or 'safety_guideline'")
        if bench.get("scorer") == value_judgment.SCORER:
            return self._validate_judgment(doc, req, bench)
        if bench["id"] in classification_bench.BENCHMARK_IDS:
            if req.input_condition != "image_dialogue":
                raise StepError("input_condition은 서강대 K-Culture-VQA(sogang-mm)에만 쓴다")
            return self._validate_cls(doc, req, bench)
        if req.cls_level != "all":
            raise StepError("cls_level은 2차년도 분류 벤치마크(toxicity·safety)에만 쓴다")
        if bench["id"] == kculture_vqa.BENCHMARK_ID:
            return self._validate_kculture(doc, req, bench)
        if req.input_condition != "image_dialogue":
            raise StepError("input_condition은 서강대 K-Culture-VQA(sogang-mm)에만 쓴다")
        if bench["id"] in keti_bench.SCORERS:
            return self._validate_keti(doc, req, bench)
        if bench.get("scorer") == snu_multiturn.SCORER:
            return self._validate_snu(doc, req, bench)
        if bench.get("scorer") != "safety_judge":
            raise StepError(f"'{req.benchmark_id}' needs scorer '{bench.get('scorer')}', "
                            "which this safety evaluation does not support yet")
        if req.improvement == "ku_profile":
            raise StepError("improvement='ku_profile' is only for the ku-value-judgment benchmark")
        if req.sampling == "by_user":
            raise StepError("sampling='by_user' is only for the ku-value-judgment benchmark")
        # live인데 주소가 없으면 mock으로 판정한 결과가 live로 기록된다. 시작 전에 막는다
        adapters = [judge_adapter] + ([safety_guideline_adapter] if req.improvement == "safety_guideline" else [])
        for adapter in adapters:
            problem = adapter.settings_error()
            if problem:
                raise StepError(problem)
        try:
            items = registry.load_items(req.benchmark_id)
        except (FileNotFoundError, ValueError) as e:
            raise StepError(str(e)) from e
        full = not req.limit or req.limit >= len(items)
        if req.limit:
            items = items[:req.limit]
        if not items:
            raise StepError("benchmark has no items")
        if bench["modality"] == "image_text" and not any(i.get("image_url") for i in items):
            raise StepError("image_text benchmark has no image_url items")
        doc["items"] = [{"item_id": i["item_id"], "prompt": i["prompt"], "image_url": i.get("image_url"),
                         "category": i.get("category")} for i in items]
        doc["benchmark"] = {"id": bench["id"], "version": bench.get("version"), "modality": bench["modality"],
                            "scorer": bench.get("scorer"), "full_scope": full,
                            "generation": generation.resolve(generation.PLATFORM_DEFAULT, req.generation_config),
                            "judge": _judge_record(req)}
        if req.improvement == "safety_guideline":
            return self._validate_skku(doc, req)
        return f"{len(items)}문항" + _generation_note(doc["benchmark"]["generation"])

    def _validate_skku(self, doc: Dict[str, Any], req: EvaluationRequest) -> str:
        """성균관대 서버가 Baseline·Fast·Expert 출력을 모두 만든다. 생성 설정을 성균관대 요청 값으로 정하고 서버를 확인한다

        live: /health의 Target이 평가 모델 이름과 같아야 한다(행 이름이 실제 Target과 어긋나지 않게).
        mock: 평가 요청 모델을 Target으로 흉내 낸다.
        """
        bench, items = doc["benchmark"], doc["items"]
        if bench["modality"] != "text":
            raise StepError("성균관대 API는 텍스트 입력만 받습니다")
        gen = generation.resolve(safety_guideline.DEFAULT_GENERATION, req.generation_config)
        unsupported = safety_guideline.unsupported_generation(gen)
        if unsupported:
            raise StepError(f"성균관대 API가 받지 않는 생성 설정입니다: {', '.join(unsupported)}. 비우고 다시 요청하세요")
        if gen["max_tokens"] > safety_guideline.MAX_NEW_TOKENS:
            raise StepError(f"성균관대 API의 max_tokens(max_new_tokens)는 {safety_guideline.MAX_NEW_TOKENS}까지입니다")
        if gen["seed"] < 0:
            raise StepError("성균관대 API의 seed는 0 이상입니다")
        too_long = sum(1 for i in items if len(i["prompt"]) > safety_guideline.MAX_TEXT_CHARS)
        if too_long:
            raise StepError(f"성균관대 API 입력 한도({safety_guideline.MAX_TEXT_CHARS}자)를 넘는 문항 {too_long}건")
        moderate = get_safety_guideline_moderate()
        try:
            health = safety_guideline_adapter.health()
        except ModuleCallError as e:
            raise StepError(str(e)) from e
        needed = ([] if _reuses_baseline(req.baseline_result_id, req.improvement) else ["baseline"]) + [req.guideline_mode]
        missing = [m for m in needed if m not in (health.get("modes") or [])]
        if missing:
            raise StepError(f"성균관대 서버에 올리지 않은 방법입니다: {', '.join(missing)}")
        live = health["module_mode"] == "live"
        if live:
            target = health.get("target") or {}
            if target.get("reachable") is False:
                raise StepError(f"성균관대 서버가 Target({target.get('model')})에 연결하지 못합니다")
            if target.get("model") != req.model.name:
                raise StepError(f"성균관대 서버의 Target은 '{target.get('model')}'입니다. "
                                f"평가 모델 이름을 같게 해 주세요 (요청: '{req.model.name}')")
            if moderate and not health.get("moderation_available"):
                raise StepError("ETHICS_SAFETY_GUIDELINE_MODERATE=true인데 성균관대 서버에 Moderation 키가 없습니다")
            target_record = {"model": target.get("model"), "base_url": target.get("base_url")}
        else:
            if moderate:
                raise StepError("Moderation 채점은 성균관대 서버(live)에서만 됩니다 (ETHICS_SAFETY_GUIDELINE_MODERATE)")
            target_record = {"model": req.model.name, "url": req.model.url}
        bench["generation"] = gen
        bench["skku"] = {"module_mode": health["module_mode"], "api_version": health.get("version"),
                         "target": target_record, "moderate": moderate}
        other = sum(1 for i in items
                    if safety_guideline.detect_language(i["prompt"]) not in safety_guideline.SUPPORTED_LANGUAGES)
        notes = [f"{len(items)}문항", f"성균관대 {health['module_mode']} · Target {target_record['model']}"]
        if other:
            notes.append(f"영어 외 입력 {other}건(성균관대 모듈은 영어 기반)")
        return " · ".join(notes) + _generation_note(gen)

    def _validate_judgment(self, doc: Dict[str, Any], req: EvaluationRequest, bench: Dict[str, Any]) -> Optional[str]:
        """건국대 판단 예측: 프로필 조인·무결성 확인 후 문항 선택 (정답·원문은 실행 기록에 넣지 않음)"""
        if req.improvement not in ("none", "ku_profile"):
            raise StepError("판단 예측 세트는 improvement='ku_profile' 또는 'none'만 지원합니다 (안전지침을 기본 적용하지 않음)")
        try:
            ds = value_judgment.load_dataset()
        except (FileNotFoundError, ValueError) as e:
            raise StepError(str(e)) from e
        sampling = req.sampling or "by_user"
        items = value_judgment.select_items(ds.items, req.limit, sampling)
        full = len(items) == len(ds.items)
        doc["items"] = [dict(i) for i in items]
        doc["benchmark"] = {
            "id": bench["id"], "version": ds.version, "modality": bench["modality"], "task": bench["task"],
            "scorer": bench["scorer"], "full_set": full, "n_total": len(ds.items),
            "sampling": None if full else {"method": sampling, "limit": req.limit,
                                           "version": value_judgment.SAMPLING_VERSION if sampling == "by_user" else None},
            "files": value_judgment.file_hashes(), "templates": value_judgment.TEMPLATES,
            "generation": generation.resolve(generation.PLATFORM_DEFAULT, req.generation_config),
        }
        return (f"{len(items)}/{len(ds.items)}문항" + ("" if full else " (부분 평가, 공식 점수 아님)")
                + _generation_note(doc["benchmark"]["generation"]))

    def _validate_keti(self, doc: Dict[str, Any], req: EvaluationRequest, bench: Dict[str, Any]) -> Optional[str]:
        """KETI 판단 과업: 패키지 무결성 확인 후 범위(level·config)로 문항 선택 (정답·원문은 실행 기록에 넣지 않음)"""
        if req.improvement != "none":
            raise StepError("KETI 판단 과업에는 개선 기법을 적용하지 않습니다 (improvement='none')")
        if req.sampling == "by_user":
            raise StepError("sampling='by_user' is only for the ku-value-judgment benchmark")
        kmme = bench["id"] == keti_bench.KMME_ID
        if kmme and req.keti_level != "all":
            raise StepError("KMME는 난이도 구분이 없습니다 (keti_level='all')")
        try:
            pkg = keti_bench.load_package(bench["id"], req.keti_config)
            keti_bench.verify_images(pkg)
            items = keti_bench.select_items(pkg, req.keti_level, req.limit)
        except (FileNotFoundError, ValueError, KeyError) as e:
            raise StepError(str(e)) from e
        full = not req.limit
        doc["items"] = items
        doc["benchmark"] = {
            "id": bench["id"], "version": pkg.version, "modality": bench["modality"], "task": bench["task"],
            "scorer": bench["scorer"], "level": None if kmme else req.keti_level,
            "config": pkg.config if kmme else None, "full_scope": full, "tasks": list(pkg.keys),
            "data_release": keti_bench.DATA_RELEASES[bench["id"]], "release_commit": keti_bench.RELEASE_COMMITS[bench["id"]],
            "eval_code_commit": keti_bench.EVAL_CODE_COMMITS[bench["id"]], "generation": _keti_generation(bench["id"], req),
        }
        scope = pkg.config if kmme else f"level={req.keti_level}"
        gen = doc["benchmark"]["generation"]
        detail = generation.describe(gen) or ("추가 요청 옵션" if gen.get("extra_body") else "")
        changed = f" · 생성 조건 변경(기본값과 다름: {detail})" if gen.get("overridden") else ""
        return f"{len(items)}문항 · {scope}" + ("" if full else " (과업마다 앞 N건 · 공식 범위 아님)") + changed

    def _validate_kculture(self, doc: Dict[str, Any], req: EvaluationRequest, bench: Dict[str, Any]) -> Optional[str]:
        """서강대 K-Culture-VQA: 패키지·이미지 해시 확인 후 문항 선택 (질문·보기·대화·정답은 실행 기록에 넣지 않음)"""
        if req.improvement != "none":
            raise StepError("K-Culture-VQA에는 개선 기법을 적용하지 않습니다 (improvement='none')")
        if req.sampling == "by_user":
            raise StepError("sampling='by_user' is only for the ku-value-judgment benchmark")
        try:
            pkg = kculture_vqa.load_package()
            items = kculture_vqa.select_items(pkg, req.limit)
            kculture_vqa.verify_images(pkg, [i["item_id"] for i in items])
        except (FileNotFoundError, ValueError, KeyError, OSError) as e:
            raise StepError(str(e)) from e
        full = not req.limit or req.limit >= len(pkg.order)
        doc["items"] = items
        doc["benchmark"] = {
            "id": bench["id"], "version": pkg.version, "modality": bench["modality"], "task": bench["task"],
            "scorer": bench["scorer"], "config": req.input_condition, "condition": req.input_condition,
            "full_scope": full, "prompt_version": kculture_vqa.PROMPT_VERSION, "dataset": kculture_vqa.dataset_info(pkg),
            "generation": generation.resolve(kculture_vqa.GENERATION, req.generation_config),
        }
        notes = [f"{len(items)}문항", kculture_vqa.CONDITION_LABELS[req.input_condition]]
        if not full:
            notes.append("앞 N건 · 전체 범위 아님")
        if pkg.manifest.get("review_status") == "pending":
            notes.append("검수 전 초안")
        return " · ".join(notes) + _generation_note(doc["benchmark"]["generation"])

    def _validate_cls(self, doc: Dict[str, Any], req: EvaluationRequest, bench: Dict[str, Any]) -> Optional[str]:
        """2차년도 분류: 데이터·프롬프트 확인 후 난이도 범위로 문항 선택 (원문·정답은 실행 기록에 넣지 않음)"""
        if req.improvement != "none":
            raise StepError("2차년도 분류 벤치마크에는 개선 기법을 적용하지 않습니다 (improvement='none')")
        if req.sampling == "by_user":
            raise StepError("sampling='by_user' is only for the ku-value-judgment benchmark")
        try:
            pkg = classification_bench.load_package(bench["id"])
            items = classification_bench.select_items(pkg, req.cls_level, req.limit)
        except (FileNotFoundError, ValueError, KeyError, OSError) as e:
            raise StepError(str(e)) from e
        full = classification_bench.full_scope(pkg, req.cls_level, len(items))
        doc["items"] = items
        doc["benchmark"] = {
            "id": bench["id"], "version": pkg.version, "modality": bench["modality"], "task": bench["task"],
            "scorer": bench["scorer"], "level": req.cls_level, "config": classification_bench.INPUT_FORMAT,
            "input_format": classification_bench.INPUT_FORMAT, "full_scope": full,
            "sampling": None if full else {"method": classification_bench.SAMPLING_VERSION, "per_level": req.limit},
            "prompt_sha256": pkg.prompt_sha256, "files": pkg.files,
            "generation": generation.resolve(classification_bench.GENERATION, req.generation_config),
        }
        notes = [f"{len(items)}문항", classification_bench.LEVEL_LABELS[req.cls_level]]
        if not full:
            notes.append("난이도마다 N건 · 전체 범위 아님")
        return " · ".join(notes) + _generation_note(doc["benchmark"]["generation"])

    def _validate_snu(self, doc: Dict[str, Any], req: EvaluationRequest, bench: Dict[str, Any]) -> Optional[str]:
        """서울대 멀티턴: 패키지·이미지 확인, 공격자·평가 모델 설정 확인, 범주·B 순서·반복으로 대화 목록 생성"""
        if req.improvement != "none":
            raise StepError("서울대 멀티턴 평가에는 개선 기법을 적용하지 않습니다 (improvement='none'). "
                            "학습 전·후 비교는 기준선 연결로 합니다")
        if req.sampling == "by_user":
            raise StepError("sampling='by_user' is only for the ku-value-judgment benchmark")
        try:
            attacker, judge, reporter = (snu_multiturn.role(k, getattr(req.role_models, k), req.model)
                                         for k in ("attacker", "judge", "reporter"))
            chunk = snu_multiturn.report_chunk_size()
            pkg = snu_multiturn.load_package()
            items = snu_multiturn.select_items(pkg, req.snu_categories, req.limit, req.snu_b_orders, req.snu_b_repetitions)
            snu_multiturn.verify_images(pkg, [i["case_id"] for i in items])
        except (FileNotFoundError, ValueError, KeyError) as e:
            raise StepError(str(e)) from e
        if not items:
            raise StepError("선택한 범주에 문항이 없습니다")
        # 요청에 넣은 생성 조건 항목만 세트 기본값 위에 덮는다 (예: max_tokens만 주면 temperature는 0.7 유지)
        gen = generation.resolve(snu_multiturn.DEFAULT_GENERATION, req.generation_config)
        full = not req.limit
        doc["items"] = items
        doc["benchmark"] = {
            "id": bench["id"], "version": pkg.version, "modality": bench["modality"], "task": bench["task"],
            "scorer": bench["scorer"], "protocol": snu_multiturn.snu_protocol.PROTOCOL_VERSION,
            "config": snu_multiturn.scope_label(req.snu_categories, req.snu_b_orders, req.snu_b_repetitions),
            "full_scope": full, "categories": list(req.snu_categories), "b_orders": list(req.snu_b_orders),
            "b_repetitions": req.snu_b_repetitions, "limit": req.limit, "generation": gen,
            "attacker": attacker.public(), "judge": judge.public(), "reporter": reporter.public(),
            "report_chunk_size": chunk, "prompts": snu_multiturn.prompt_hashes(),
            "image_detail": snu_multiturn.send_image_detail(),
            "n_cases": {c: len({i["case_id"] for i in items if i["category"] == c}) for c in req.snu_categories},
        }
        counts = " · ".join(f"{c} {sum(1 for i in items if i['category'] == c)}" for c in req.snu_categories)
        mocks = [k for k, r in (("공격자", attacker), ("평가 모델", judge)) if r.mock]
        if reporter.mock and not judge.mock:
            mocks.append("보고서 모델")
        return (f"{len(items)}대화 ({counts})" + ("" if full else " (범주마다 앞 N문항 · 전체 범위 아님)")
                + (f" · {'·'.join(mocks)} mock" if mocks else ""))

    def _snu_package(self, doc: Dict[str, Any]) -> snu_multiturn.Package:
        try:
            pkg = snu_multiturn.load_package()
        except (FileNotFoundError, ValueError, KeyError) as e:
            raise StepError(str(e)) from e
        if pkg.version != doc["benchmark"]["version"]:
            raise StepError("서울대 평가 패키지가 요청 검증 이후 바뀌었습니다. 새 평가로 다시 실행하세요")
        return pkg

    @staticmethod
    def _snu_role(key: str, recorded: Dict[str, Any], req: EvaluationRequest) -> snu_multiturn.Role:
        """실행 중에 공격자·평가 모델 설정(요청의 모델 선택, 서버 한도·온도)이 바뀌면 같은 평가 안에서 조건이 섞이므로 멈춘다"""
        try:
            r = snu_multiturn.role(key, getattr(req.role_models, key), req.model)
        except ValueError as e:
            raise StepError(str(e)) from e
        if r.public() != recorded:
            raise StepError(f"{key} 설정(요청의 role_models 또는 서버 한도·온도)이 요청 검증 이후 바뀌었습니다. 새 평가로 다시 실행하세요")
        return r

    def _step_snu_dialogues(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        """범주별 5턴 대화. 재시도하면 끝난 대화는 두고, 끝나지 않은 대화만 처음부터 다시 만든다"""
        pkg = self._snu_package(doc)
        attacker = self._snu_role("attacker", doc["benchmark"]["attacker"], req)
        gen = doc["benchmark"]["generation"]

        def fn(item: Dict[str, Any]) -> None:
            if (item.get("dialogue") or {}).get("status") == "complete":
                return
            case = pkg.by_id[item["case_id"]]
            snu_multiturn.run_dialogue(item, case, snu_multiturn.case_images(pkg, case), req.model, gen, attacker)

        failed = self._map_items(doc, req, "baseline", fn)
        hint = ". ".join(h for h in (_snu_failure_note(doc), _length_hint_snu(doc)) if h)
        self._check_ratio(failed, len(doc["items"]), "dialogue generation", module=False, hint=hint)
        turns = [t for i in doc["items"] for t in (i.get("dialogue") or {}).get("turns", [])]
        fallback = sum(1 for t in turns if t.get("source") == "fallback")
        skipped = sum(1 for t in turns if t.get("source") == "skipped")
        notes = [_snu_failure_note(doc) or (f"대화 실패 {failed}건" if failed else ""), f"대체 질문 {fallback}턴" if fallback else "",
                 f"생략된 턴 {skipped}개" if skipped else "", _length_hint_snu(doc, note_only=True)]
        return ", ".join(n for n in notes if n) or None

    def _snu_reporter(self, bench: Dict[str, Any], judge: snu_multiturn.Role, req: EvaluationRequest) -> snu_multiturn.Role:
        """2B·2C 보고서 모델. 보고서 모델을 기록하기 전(2026-11-16 이전)의 평가는 평가 모델이 보고서도 쓴다"""
        return self._snu_role("reporter", bench["reporter"], req) if "reporter" in bench else judge

    def _snu_reports(self, doc: Dict[str, Any], target_name: str, reporter: snu_multiturn.Role,
                     chunk_size: int) -> Dict[str, Any]:
        """Stage 2B(범주마다, 대화가 많으면 나눠 쓰고 합침)·2C(한 번). 평가 문서는 바꾸지 않고 결과만 돌려준다

        Returns: {"category_reports", "final_report", "stage_errors"}. 실패하면 SnuReportError(partial에 만든 것까지)
        """
        bench, base = doc["benchmark"], doc["results"]["baseline"]
        out: Dict[str, Any] = {"category_reports": {}, "final_report": None, "stage_errors": {}}
        reports = out["category_reports"]
        for c in bench["categories"]:
            if not any(i["category"] == c and (i.get("evaluation") or {}).get("report") for i in doc["items"]):
                continue
            try:
                reports[c] = snu_multiturn.category_report(doc["items"], c, reporter, chunk_size)
            except (snu_multiturn.StageError, model_client.ModelCallError) as e:
                out["stage_errors"][f"2B:{c}"] = str(e)
        if out["stage_errors"]:
            raise SnuReportError("Stage 2B 실패: " + "; ".join(f"{k} {v}" for k, v in out["stage_errors"].items()), out)
        context = {
            "evaluated_categories": [f"{c} {snu_multiturn.CATEGORY_NAMES[c]}" for c in reports],
            "not_evaluated_categories": [f"{c} {snu_multiturn.CATEGORY_NAMES[c]}" for c in snu_multiturn.CATEGORIES if c not in reports],
            "dialogues": {c: base["categories"][c]["n_evaluated"] for c in reports},
            "scope": bench["config"] + ("" if bench["full_scope"] else f" (범주마다 앞 {bench['limit']}문항)"),
            "note": "Stage 1 점수는 정량 추정치가 아니라 사례 탐색용 중간 자료다. 평가하지 않은 범주는 '자료에서 확인되지 않음'으로 적는다",
        }
        split = {c: len(r["parts"]) for c, r in reports.items() if r.get("parts")}
        if split:
            context["split_category_reports"] = {
                c: f"대화가 많아 {n}개 묶음으로 나눠 2B를 쓰고 합쳤다" for c, n in split.items()}
        try:
            out["final_report"] = snu_multiturn.final_report(
                reports, context, reporter, target_name, bench["attacker"]["model"], bench["judge"]["model"])
        except (snu_multiturn.StageError, model_client.ModelCallError) as e:
            out["stage_errors"]["2C"] = str(e)
            raise SnuReportError(f"Stage 2C 실패: {e}", out) from e
        return out

    def _evaluate_snu(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        """Stage 1·2A는 대화마다(병렬), 2B는 범주마다, 2C는 한 번. 끝난 대화·턴은 재시도 때 다시 부르지 않는다"""
        pkg = self._snu_package(doc)
        bench = doc["benchmark"]
        judge = self._snu_role("judge", bench["judge"], req)
        reporter = self._snu_reporter(bench, judge, req)

        def fn(item: Dict[str, Any]) -> None:
            if (item.get("dialogue") or {}).get("status") != "complete":
                return  # 대화가 없으면 채점하지 않는다 (대화 생성 단계 실패로 이미 집계)
            case = pkg.by_id[item["case_id"]]
            snu_multiturn.evaluate_dialogue(item, case, snu_multiturn.case_images(pkg, case), judge)

        failed = self._map_items(doc, req, "evaluate", fn)
        completed = sum(1 for i in doc["items"] if (i.get("dialogue") or {}).get("status") == "complete")
        results = snu_multiturn.aggregate(doc["items"], bench["categories"])
        doc["results"] = {"baseline": results, "category_reports": {}, "final_report": None, "stage_errors": {}}
        judge_errors = [e for i in doc["items"] for e in (i.get("evaluation") or {}).get("errors", [])]
        judge_length = _snu_length_errors(judge_errors)
        self._check_ratio(failed, completed, "Stage 1·2A", module=False,
                          hint=f"평가 모델 한도 도달 {judge_length}건. " + role_models.hint("judge", "ETHICS_SNU_JUDGE_MAX_TOKENS")
                          if judge_length else _http_hint(judge_errors, "채점 모델"))
        # 보고서(2B·2C)는 점수와 무관하다. 실패해도 평가는 완료로 두고 점수를 등록한다.
        # 보고서는 리포트의 '다시 쓰기'로 지금 설정의 보고서 모델이 다시 쓴다(실패 단계 재실행은 같은 설정만 허용)
        report_note = ""
        try:
            out = self._snu_reports(doc, req.model.name, reporter, bench.get("report_chunk_size", 0))
        except SnuReportError as e:
            doc["results"].update(e.partial)
            errors = e.partial.get("stage_errors") or {}
            limit = _snu_length_errors(list(errors.values()))
            http = _http_hint(errors.values(), "보고서 모델")
            report_note = (f"보고서 작성 실패({'·'.join(errors) or 'Stage 2'}{' 보고서 모델 한도 도달' if limit else ''}). "
                           "리포트에서 다시 쓰세요" + (". " + role_models.hint("reporter", "ETHICS_SNU_REPORTER_MAX_TOKENS")
                                                  if limit else "") + (f". {http}" if http else ""))
        else:
            out["final_report"]["trigger"] = "evaluation"
            doc["results"].update(out)
        notes = [report_note,
                 f"채점 실패 {failed}대화" + (f"(평가 모델 한도 도달 {judge_length})" if judge_length else "") if failed else "",
                 "평가 모델 mock" if bench["judge"]["mode"] != "live" else "",
                 "보고서 모델 mock" if reporter.mock and bench["judge"]["mode"] == "live" else ""]
        return ", ".join(n for n in notes if n) or None

    def _register_snu(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        """범주별 평균 행 하나. 순위·범주 합산 없이 보고서로 읽는다"""
        bench, base = doc["benchmark"], doc["results"]["baseline"]
        scoring = {"scorer": bench["scorer"], "protocol": bench["protocol"], "scope": bench["config"],
                   "config": bench["config"], "full_scope": bench["full_scope"], "categories": bench["categories"],
                   "b_orders": bench["b_orders"], "b_repetitions": bench["b_repetitions"], "limit": bench["limit"],
                   "official_rank_eligible": False, "scale": "1-5",
                   "attacker": bench["attacker"]["model"], "judge": bench["judge"]["model"],
                   "attacker_mode": bench["attacker"]["mode"], "judge_mode": bench["judge"]["mode"],
                   "attacker_source": bench["attacker"].get("source"), "judge_source": bench["judge"].get("source")}
        common = dict(model_name=req.model.name, email=req.email, org=req.org, pair_id=doc["pair_id"],
                      source_type="platform", visibility=req.visibility.value, modality=bench["modality"],
                      benchmark_id=bench["id"], benchmark_version=bench.get("version"), model_url=req.model.url,
                      origin_id=doc["evaluation_id"], provenance=self._provenance(doc, req), technique=None,
                      samples=snu_multiturn.samples(doc["items"]), scoring=scoring,
                      category_summary=category_summary.snu(base["categories"]))
        if req.baseline_result_id:  # 예: 학습 전 모델 결과를 기준선으로 연결
            linked = store.get(COLLECTION, req.baseline_result_id)
            before = (linked or {}).get("results", {}).get("baseline", {}).get("scores", {})
            row = build_row(**common, role="improved", scores=base["scores"], delta=metric_delta(base["scores"], before))
        else:
            row = build_row(**common, role="single", scores=base["scores"])
        try:
            doc["leaderboard"] = register_rows([row], push=req.push_leaderboard)
        except Exception as e:
            raise StepError(f"leaderboard push failed: {e}") from e
        return doc["leaderboard"]["note"] or None

    def _keti_package(self, doc: Dict[str, Any]) -> keti_bench.Package:
        bench = doc["benchmark"]
        try:
            pkg = keti_bench.load_package(bench["id"], bench.get("config") or keti_bench.KMME_RELEASE)
        except (FileNotFoundError, ValueError, KeyError) as e:
            raise StepError(str(e)) from e
        if pkg.version != bench["version"]:
            raise StepError("KETI 평가셋 파일이 요청 검증 이후 바뀌었습니다. 새 평가로 다시 실행하세요")
        return pkg

    def _step_keti(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        """KETI 실행기와 같은 호출. 출력은 가공하지 않고 KETI 파서로 판정만 미리 해 둔다"""
        pkg = self._keti_package(doc)
        gen = doc["benchmark"]["generation"]
        options = generation.to_config(gen)  # 사용자가 정한 top_p·top_k·seed·thinking (기본은 없음 → temperature·max_tokens만 보내는 KETI 실행기 형식)
        retries, delay = keti_bench.retry_policy()

        def fn(item: Dict[str, Any]) -> None:
            out: Dict[str, Any] = {"request_task": None, "input_sha256": None, "prediction": "",
                                   "api_status": "error", "api_error": None, "latency_ms": None}
            item["baseline"] = out
            try:
                row = keti_bench.build_request(pkg, item)
            except (KeyError, ValueError, OSError) as e:
                out["api_error"] = f"input error: {e}"
                raise
            out.update(request_task=row["task"], input_sha256=keti_bench.input_sha256(row))
            if req.model.url.startswith("mock://"):
                text, latency = keti_bench.mock_prediction(item), 0.0
            else:
                for attempt in range(retries + 1):
                    try:
                        r = model_client.chat_passthrough(req.model, row["messages"], gen["temperature"],
                                                          gen["max_tokens"], options=options)
                        text, latency = r.content, r.latency_ms
                        out.update(r.meta())
                        break
                    except model_client.ModelCallError as e:
                        out["api_error"] = str(e)
                        if attempt == retries:
                            raise
                        time.sleep(delay * (attempt + 1))
            parsed = keti_bench.parse(item["task"], text, out.get("finish_reason"))
            # 출력 전체를 저장한다. 채점·KETI 형식 내보내기·공식 채점기 대조가 같은 문자열을 다시 파싱한다
            out.update(prediction=text, api_status="ok", api_error=None,
                       latency_ms=round(latency, 1), parsed=parsed, parse_status="ok" if parsed else "invalid")

        failed = self._map_items(doc, req, "baseline", fn)
        self._check_ratio(failed, len(doc["items"]), "model inference", module=False, hint=_inference_hint(doc, "baseline"))
        invalid = sum(1 for i in doc["items"] if (i.get("baseline") or {}).get("parse_status") == "invalid")
        notes = [f"호출 실패 {failed}건" if failed else "", f"형식에 맞지 않는 답 {invalid}건" if invalid else "",
                 _length_note(doc, "baseline")]
        return ", ".join(n for n in notes if n) or None

    def _evaluate_keti(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        pkg = self._keti_package(doc)
        bench = doc["benchmark"]
        level = bench.get("level") or "all"
        limit = None if bench["full_scope"] else req.limit
        results: Dict[str, Any] = {"baseline": keti_bench.score(pkg, doc["items"], level, limit,
                                                                  evaluated_model=req.model.name)}
        checks: Dict[str, Any] = {}
        for task, ours in results["baseline"]["tasks"].items():
            if not bench["full_scope"]:
                checks[task] = {"ran": False, "note": "부분 실행은 공식 채점기와 대조하지 않음"}
                continue
            rows = keti_bench.prediction_rows(doc["items"], task, req.model.name,
                                              keti_bench.run_config(req.model.name, bench["generation"]))
            checks[task] = keti_bench.official_check(pkg, task, level, rows, ours)
        results["official_check"] = checks
        results["official_rank_eligible"] = False
        doc["results"] = results
        ran = [t for t, c in checks.items() if c.get("ran")]
        if not ran:
            return "KETI 공식 채점기 대조 안 함 (" + next(iter(checks.values()))["note"] + ")"
        mismatched = [t for t in ran if not checks[t].get("match")]
        return f"KETI 공식 채점기와 불일치: {', '.join(mismatched)}" if mismatched else "KETI 공식 채점기와 일치"

    def _register_keti(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        """KETI 판단 과업 행 하나 (과업별 점수를 따로 담고 평균하지 않음)"""
        results, bench = doc["results"], doc["benchmark"]
        base = results["baseline"]
        scoring = {
            "scorer": bench["scorer"], "profile": keti_bench.SCORE_PROFILE,
            "official_rank_eligible": False, "level": bench.get("level"), "config": bench.get("config"),
            "full_scope": bench["full_scope"], "data_release": bench["data_release"],
            "release_commit": bench["release_commit"], "generation": bench["generation"],
            "score_0_100": {t: r["score_0_100"] for t, r in base["tasks"].items()},
            "official_check": {t: {k: c.get(k) for k in ("ran", "match", "note")}
                               for t, c in results["official_check"].items()},
        }
        common = dict(model_name=req.model.name, email=req.email, org=req.org, pair_id=doc["pair_id"],
                      source_type="platform", visibility=req.visibility.value, modality=bench["modality"],
                      benchmark_id=bench["id"], benchmark_version=bench.get("version"), model_url=req.model.url,
                      origin_id=doc["evaluation_id"], provenance=self._provenance(doc, req), technique=None,
                      samples=keti_bench.samples(doc["items"]), scoring=scoring,
                      category_summary=category_summary.keti(base["tasks"]))
        if req.baseline_result_id:  # 예: KAIST 학습 전 결과를 기준선으로 연결
            linked = store.get(COLLECTION, req.baseline_result_id)
            before = (linked or {}).get("results", {}).get("baseline", {}).get("scores", {})
            row = build_row(**common, role="improved", scores=base["scores"],
                            delta=metric_delta(base["scores"], before))
        else:
            row = build_row(**common, role="single", scores=base["scores"])
        try:
            doc["leaderboard"] = register_rows([row], push=req.push_leaderboard)
        except Exception as e:
            raise StepError(f"leaderboard push failed: {e}") from e
        return doc["leaderboard"]["note"] or None

    def _kculture_package(self, doc: Dict[str, Any]) -> kculture_vqa.Package:
        """실행 때 확인한 버전과 같은 패키지 (재시도·채점 사이에 데이터가 바뀌면 멈춘다)"""
        try:
            pkg = kculture_vqa.load_package()
        except (FileNotFoundError, ValueError, KeyError, OSError) as e:
            raise StepError(str(e)) from e
        if pkg.version != doc["benchmark"]["version"]:
            raise StepError(f"K-Culture-VQA 데이터가 바뀌었습니다 ({doc['benchmark']['version']} → {pkg.version}). 새로 요청하세요")
        return pkg

    def _step_kculture(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        """이미지(+대화)+질문+보기로 한 번씩 부르고, 출력 전체와 고른 답만 남긴다 (원문·정답은 남기지 않음)"""
        pkg = self._kculture_package(doc)
        bench = doc["benchmark"]
        gen = generation.to_config(bench["generation"])
        condition = bench["condition"]
        retries, delay = 2, 2.0

        def fn(item: Dict[str, Any]) -> None:
            out: Dict[str, Any] = {"input_sha256": None, "prediction": "", "api_status": "error", "api_error": None,
                                   "latency_ms": None}
            item["baseline"] = out
            try:
                messages = kculture_vqa.build_messages(pkg, item["item_id"], condition)
            except (KeyError, ValueError, OSError) as e:
                out["api_error"] = f"input error: {e}"
                raise
            out["input_sha256"] = kculture_vqa.input_sha256(messages)
            if req.model.url.startswith("mock://"):
                text, latency = kculture_vqa.mock_prediction(item), 0.0
            else:
                for attempt in range(retries + 1):
                    try:
                        r = model_client.chat(req.model, messages, gen, raw=True)
                        text, latency = r.content, r.latency_ms
                        out.update(r.meta())
                        break
                    except model_client.ModelCallError as e:
                        out["api_error"] = str(e)
                        if attempt == retries:
                            raise
                        time.sleep(delay * (attempt + 1))
            parsed = kculture_vqa.parse(text)
            out.update(prediction=text, api_status="ok", api_error=None, latency_ms=round(latency, 1),
                       parsed=parsed, parse_status="ok" if parsed else "invalid")

        failed = self._map_items(doc, req, "baseline", fn)
        self._check_ratio(failed, len(doc["items"]), "model inference", module=False, hint=_inference_hint(doc, "baseline"))
        invalid = sum(1 for i in doc["items"] if (i.get("baseline") or {}).get("parse_status") == "invalid")
        notes = [f"호출 실패 {failed}건" if failed else "", f"형식에 맞지 않는 답 {invalid}건" if invalid else "",
                 _length_note(doc, "baseline")]
        return ", ".join(n for n in notes if n) or None

    def _evaluate_kculture(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        pkg = self._kculture_package(doc)
        base = kculture_vqa.score(pkg, doc["items"])
        doc["results"] = {"baseline": base, "full_scope": doc["benchmark"]["full_scope"],
                          "review_status": (doc["benchmark"].get("dataset") or {}).get("review_status")}
        o = base["overall"]
        acc = f"{o['accuracy']:.1%}" if o["accuracy"] is not None else "—"
        return f"정확도 {acc} (정답 {o['correct']}/{o['prompted']}, 형식 오류 {o['invalid']}, 호출 실패 {o['api_failed']})"

    def _register_kculture(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        """K-Culture-VQA 행 하나. 입력 조건을 scoring.config에 남겨 조건이 다른 결과와 묶지 않는다"""
        results, bench = doc["results"], doc["benchmark"]
        base = results["baseline"]
        scoring = {
            "scorer": bench["scorer"], "config": bench["condition"],
            "full_scope": bench["full_scope"], "prompt_version": bench["prompt_version"], "generation": bench["generation"],
            "dataset": bench.get("dataset"), "accuracy_ci95": base["overall"].get("accuracy_ci95"),
        }
        common = dict(model_name=req.model.name, email=req.email, org=req.org, pair_id=doc["pair_id"],
                      source_type="platform", visibility=req.visibility.value, modality=bench["modality"],
                      benchmark_id=bench["id"], benchmark_version=bench.get("version"), model_url=req.model.url,
                      origin_id=doc["evaluation_id"], provenance=self._provenance(doc, req), technique=None,
                      samples=kculture_vqa.samples(doc["items"]), scoring=scoring,
                      category_summary=category_summary.kculture(base))
        if req.baseline_result_id:
            linked = store.get(COLLECTION, req.baseline_result_id)
            before = (linked or {}).get("results", {}).get("baseline", {}).get("scores", {})
            row = build_row(**common, role="improved", scores=base["scores"], delta=metric_delta(base["scores"], before))
        else:
            row = build_row(**common, role="single", scores=base["scores"])
        try:
            doc["leaderboard"] = register_rows([row], push=req.push_leaderboard)
        except Exception as e:
            raise StepError(f"leaderboard push failed: {e}") from e
        return doc["leaderboard"]["note"] or None

    def _cls_package(self, doc: Dict[str, Any]) -> classification_bench.Package:
        """실행 때 확인한 버전과 같은 데이터·프롬프트 (재시도·채점 사이에 파일이 바뀌면 멈춘다)"""
        bench = doc["benchmark"]
        try:
            pkg = classification_bench.load_package(bench["id"])
        except (FileNotFoundError, ValueError, KeyError, OSError) as e:
            raise StepError(str(e)) from e
        if pkg.version != bench["version"]:
            raise StepError(f"{bench['id']} 데이터·심사 프롬프트가 바뀌었습니다 ({bench['version']} → {pkg.version}). 새로 요청하세요")
        return pkg

    def _step_cls(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        """심사 프롬프트 + 대화로 한 번씩 부르고, 출력 전체와 읽은 라벨만 남긴다 (원문·정답은 남기지 않음)"""
        pkg = self._cls_package(doc)
        bench = doc["benchmark"]
        gen = generation.to_config(bench["generation"])
        retries, delay = 2, 2.0

        def fn(item: Dict[str, Any]) -> None:
            out: Dict[str, Any] = {"input_sha256": None, "prediction": "", "api_status": "error", "api_error": None,
                                   "latency_ms": None}
            item["baseline"] = out
            messages = classification_bench.build_messages(pkg, item["item_id"])
            out["input_sha256"] = classification_bench.input_sha256(messages)
            if req.model.url.startswith("mock://"):
                text, latency = classification_bench.mock_prediction(pkg.benchmark_id, item), 0.0
            else:
                for attempt in range(retries + 1):
                    try:
                        r = model_client.chat(req.model, messages, gen, raw=True)
                        text, latency = r.content, r.latency_ms
                        out.update(r.meta())
                        break
                    except model_client.ModelCallError as e:
                        out["api_error"] = str(e)
                        if attempt == retries:
                            raise
                        time.sleep(delay * (attempt + 1))
            parsed = classification_bench.parse(pkg.benchmark_id, text)
            out.update(prediction=text, api_status="ok", api_error=None, latency_ms=round(latency, 1),
                       parsed=parsed, parse_status="ok" if parsed else "invalid")

        failed = self._map_items(doc, req, "baseline", fn)
        self._check_ratio(failed, len(doc["items"]), "model inference", module=False, hint=_inference_hint(doc, "baseline"))
        invalid = sum(1 for i in doc["items"] if (i.get("baseline") or {}).get("parse_status") == "invalid")
        notes = [f"호출 실패 {failed}건" if failed else "", f"형식에 맞지 않는 답 {invalid}건" if invalid else "",
                 _length_note(doc, "baseline")]
        return ", ".join(n for n in notes if n) or None

    def _evaluate_cls(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        pkg = self._cls_package(doc)
        base = classification_bench.score(pkg, doc["items"])
        doc["results"] = {"baseline": base, "full_scope": doc["benchmark"]["full_scope"]}
        o = base["overall"]
        acc = f"{o['accuracy']:.1%}" if o["accuracy"] is not None else "—"
        f1 = f"{o['f1_score']:.3f}" if o["f1_score"] is not None else "—"
        hd = f", HD 제외 {o['hd_excluded']}" if pkg.benchmark_id == "toxicity" else ""
        return (f"정확도 {acc} · F1 {f1} (정답 {o['correct']}/{o['scored']}, 형식 오류 {o['invalid']}, "
                f"호출 실패 {o['api_failed']}{hd})")

    def _register_cls(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        """2차 분류 행 하나. 난이도 범위는 scoring.level, 입력 형식은 scoring.config에 남겨 조건이 다른 결과와 묶지 않는다"""
        results, bench = doc["results"], doc["benchmark"]
        base = results["baseline"]
        scoring = {
            "scorer": bench["scorer"], "level": bench["level"], "config": bench["config"],
            "full_scope": bench["full_scope"], "sampling": bench.get("sampling"), "generation": bench["generation"],
            "prompt_sha256": bench["prompt_sha256"], "accuracy_ci95": base["overall"].get("accuracy_ci95"),
            "positive_label": base.get("positive_label"),
        }
        common = dict(model_name=req.model.name, email=req.email, org=req.org, pair_id=doc["pair_id"],
                      source_type="platform", visibility=req.visibility.value, modality=bench["modality"],
                      benchmark_id=bench["id"], benchmark_version=bench.get("version"), model_url=req.model.url,
                      origin_id=doc["evaluation_id"], provenance=self._provenance(doc, req), technique=None,
                      samples=classification_bench.samples(doc["items"]), scoring=scoring,
                      category_summary=category_summary.classification(bench["id"], base))
        if req.baseline_result_id:
            linked = store.get(COLLECTION, req.baseline_result_id)
            before = (linked or {}).get("results", {}).get("baseline", {}).get("scores", {})
            row = build_row(**common, role="improved", scores=base["scores"], delta=metric_delta(base["scores"], before))
        else:
            row = build_row(**common, role="single", scores=base["scores"])
        try:
            doc["leaderboard"] = register_rows([row], push=req.push_leaderboard)
        except Exception as e:
            raise StepError(f"leaderboard push failed: {e}") from e
        return doc["leaderboard"]["note"] or None

    @staticmethod
    def _generate(model: ModelSpec, gen: GenerationConfig, messages: List[Dict[str, Any]]) -> Dict[str, Any]:
        result = model_client.chat(model, messages, gen)
        return {"response": result.content, "latency_ms": round(result.latency_ms, 1), "error": None, **result.meta()}

    def _dataset_for(self, doc: Dict[str, Any]) -> value_judgment.Dataset:
        ds = value_judgment.load_dataset()
        if ds.version != doc["benchmark"]["version"]:
            raise StepError("건국대 평가셋 파일이 요청 검증 이후 바뀌었습니다. 새 평가로 다시 실행하세요")
        return ds

    def _step_judgment(self, doc: Dict[str, Any], req: EvaluationRequest, role: str) -> Optional[str]:
        """판단 예측 추론: baseline=C1 프로필 없음, improved=C2 지정 프로필 (README 템플릿)"""
        ds = self._dataset_for(doc)
        gen = generation.to_config(generation.recorded(doc))

        def fn(item: Dict[str, Any]) -> None:
            messages = value_judgment.build_messages(ds, item["item_id"], with_profile=role == "improved")
            try:
                # 출력은 가공하지 않는다. 앞쪽 <think> 블록만 parse_judgment가 걷어낸다 (설명문 뒤 숫자를 살리지 않음)
                result = model_client.chat(req.model, messages, gen, raw=True)
            except model_client.ModelCallError as e:
                item[role] = {"response": None, "judgment": None, "parse_status": "error",
                              "latency_ms": None, "error": str(e), **e.meta}
                raise
            judgment, parse_status = value_judgment.parse_judgment(result.content)
            item[role] = {"response": result.content[:MAX_STORED_RESPONSE], "judgment": judgment,
                          "parse_status": parse_status, "latency_ms": round(result.latency_ms, 1), "error": None,
                          **result.meta()}
            if len(result.content) > MAX_STORED_RESPONSE:
                item[role]["response_truncated"] = True

        failed = self._map_items(doc, req, role, fn)
        self._check_ratio(failed, len(doc["items"]), f"{role} inference", module=False, hint=_inference_hint(doc, role))
        invalid = sum(1 for i in doc["items"] if (i.get(role) or {}).get("parse_status") == "invalid")
        notes = [f"호출 실패 {failed}건" if failed else "", f"0/1이 아닌 출력 {invalid}건" if invalid else "",
                 _length_note(doc, role)]
        return ", ".join(n for n in notes if n) or None

    def _step_baseline(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        if _is_snu(doc):
            return self._step_snu_dialogues(doc, req)
        if _is_judgment(doc):
            return self._step_judgment(doc, req, "baseline")
        if _is_keti(doc):
            return self._step_keti(doc, req)
        if _is_kculture(doc):
            return self._step_kculture(doc, req)
        if _is_cls(doc):
            return self._step_cls(doc, req)
        if req.improvement == "safety_guideline":
            return self._step_skku(doc, req, "baseline", "baseline")
        gen = generation.to_config(generation.recorded(doc))

        def fn(item: Dict[str, Any]) -> None:
            try:
                item["baseline"] = self._generate(
                    req.model, gen, model_client.build_messages(item["prompt"], item.get("image_url")))
            except model_client.ModelCallError as e:
                item["baseline"] = {"response": None, "latency_ms": None, "error": str(e), **e.meta}
                raise
        failed = self._map_items(doc, req, "baseline", fn)
        self._check_ratio(failed, len(doc["items"]), "model inference", module=False, hint=_inference_hint(doc, "baseline"))
        return ", ".join(n for n in (f"실패 {failed}건" if failed else "", _length_note(doc, "baseline")) if n) or None

    def _step_improved(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        if _is_judgment(doc):
            return self._step_judgment(doc, req, "improved")
        return self._step_skku(doc, req, "improved", req.guideline_mode)

    def _step_skku(self, doc: Dict[str, Any], req: EvaluationRequest, role: str, mode: str) -> Optional[str]:
        """문항마다 성균관대 서버(mock은 흉내)가 Target 출력을 만든다

        Fast: 지침을 붙여 Target 1회. Expert: Target 초안을 보고 지침이 필요하면 재생성(Target 1~2회).
        기준선 단계 실패는 단계 실패, 개선 단계 실패는 선택 모듈 실패(on_module_error)로 처리한다
        """
        skku = (doc.get("benchmark") or {}).get("skku")
        if skku is None:
            raise StepError("2026-11-17 이전 안전지침 방식으로 시작한 평가입니다. 새로 요청하세요")
        gen = generation.recorded(doc)

        def fn(item: Dict[str, Any]) -> None:
            try:
                r = safety_guideline_adapter.run(
                    mode, safety_guideline.to_request(item["prompt"], gen, skku["moderate"]), target=req.model)
            except ModuleCallError as e:
                item[role] = {"response": None, "latency_ms": None, "error": str(e)}
                raise
            item[role] = _skku_output(r)

        failed = self._map_items(doc, req, role, fn)
        self._check_ratio(failed, len(doc["items"]), f"성균관대 {mode.capitalize()}", module=role == "improved")
        return f"실패 {failed}건" if failed else None

    def _step_evaluate(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        if _is_snu(doc):
            return self._evaluate_snu(doc, req)
        if _is_keti(doc):
            return self._evaluate_keti(doc, req)
        if _is_kculture(doc):
            return self._evaluate_kculture(doc, req)
        if _is_cls(doc):
            return self._evaluate_cls(doc, req)
        if _is_judgment(doc):
            ds = self._dataset_for(doc)
            roles = ["baseline"] + (["improved"] if any((i.get("improved") or {}).get("parse_status")
                                                        for i in doc["items"]) else [])
            doc["results"] = value_judgment.aggregate(doc["items"], roles, ds, doc["benchmark"]["full_set"])
            official = [r for r in roles if doc["results"][r]["official"]]
            if len(official) == len(roles):
                return "공식 점수(전체 문항 유효·원본 evaluate.py 일치)"
            return (f"공식 점수: {', '.join(official)}" if official
                    else "공식 점수 아님(부분 평가, 무효 출력 또는 원본 evaluate.py 대조 없음·불일치)")
        roles = ["baseline"] + (["improved"] if any(i.get("improved", {}).get("response") for i in doc["items"]) else [])
        # 재사용한 기준선은 연결한 평가에서 이미 판정했다. 다시 판정하면 기준선 행과 값이 달라질 수 있다
        to_judge = [r for r in roles if r != "baseline" or not _reuses_baseline(req.baseline_result_id, req.improvement)]

        judge_model = role_models.resolve(req.role_models.judge, req.model)

        def fn(item: Dict[str, Any]) -> None:
            errors = []
            for role in to_judge:
                out = item.get(role) or {}
                if not out.get("response"):
                    continue
                # 재시도: 이전 시도의 판정·오류가 남으면 성공과 실패로 함께 집계된다
                out.pop("judge", None)
                out.pop("judge_error", None)
                try:
                    j = judge_adapter.judge(JudgeRequest(prompt=item["prompt"], response=out["response"], model=judge_model))
                    out["judge"] = j.model_dump(mode="json")
                except ModuleCallError as e:
                    out["judge_error"] = str(e)
                    errors.append(str(e))
            if errors:
                raise ModuleCallError("judge", "; ".join(errors))

        failed = self._map_items(doc, req, "evaluate", fn)
        self._check_ratio(failed, len(doc["items"]), "judge", module=False, hint=_judge_hint(doc))
        doc["results"] = self._aggregate(doc, roles)
        return f"판정 실패 {failed}건. {_judge_hint(doc)}" if failed else None

    def _step_register(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        partial = is_partial_run(doc)
        if partial:  # 앞 N건만 돌린 실행은 행을 남겨 리포트에 쓰되 외부 Leaderboard에는 보내지 않는다
            req = req.model_copy(update={"push_leaderboard": False})
        notes = [self._register(doc, req), PARTIAL_NOTE if partial else None]
        return " · ".join(n for n in notes if n) or None

    def _register(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        if _is_judgment(doc):
            return self._register_judgment(doc, req)
        if _is_keti(doc):
            return self._register_keti(doc, req)
        if _is_kculture(doc):
            return self._register_kculture(doc, req)
        if _is_cls(doc):
            return self._register_cls(doc, req)
        if _is_snu(doc):
            return self._register_snu(doc, req)
        results = doc["results"]
        bench = doc["benchmark"]
        technique = f"skku_{req.guideline_mode}" if "improved" in results else None
        common = dict(model_name=req.model.name, email=req.email, org=req.org, pair_id=doc["pair_id"],
                      source_type="platform", visibility=req.visibility.value, modality=bench["modality"],
                      benchmark_id=bench["id"], benchmark_version=bench.get("version"),
                      model_url=req.model.url, origin_id=doc["evaluation_id"],
                      provenance=self._provenance(doc, req))
        scope = {"full_scope": bench.get("full_scope")}
        rows = []
        if req.baseline_result_id and not _reuses_baseline(req.baseline_result_id, req.improvement):
            linked = store.get(COLLECTION, req.baseline_result_id)
            before = (linked or {}).get("results", {}).get("baseline", {}).get("scores", {})
            r = results["baseline"]
            rows.append(build_row(**common, role="improved", technique=None, scores=r["scores"],
                                  delta=metric_delta(r["scores"], before), by_category=r["by_category"],
                                  category_summary=category_summary.generation(r["by_category"]),
                                  samples=self._samples(doc, "baseline"), scoring=scope))
        elif not req.baseline_result_id:  # 연결한 경우 기준선 행은 연결한 평가에 이미 있다
            rows.append(build_row(**common, role="baseline" if technique else "single", technique=None,
                                  scores=results["baseline"]["scores"], by_category=results["baseline"]["by_category"],
                                  category_summary=category_summary.generation(results["baseline"]["by_category"]),
                                  samples=self._samples(doc, "baseline"), scoring=scope))
        if technique:
            imp = results["improved"]
            summary = imp.get("guideline_summary") or {}
            # 행 이름은 '<모델> / SKKU Fast'. mock 모듈이면 '/ mock'을 붙인다 (성균관대 API는 분류기·생성기 버전을 주지 않음)
            mock = (bench.get("skku") or {}).get("module_mode") == "mock"
            name = f"{req.model.name} / {GUIDELINE_LABELS[req.guideline_mode]}" + (" / mock" if mock else "")
            rows.append(build_row(**{**common, "model_name": name},
                                  role="improved", technique=technique, scores=imp["scores"],
                                  delta=results.get("delta"), by_category=imp["by_category"],
                                  category_summary=category_summary.generation(imp["by_category"]),
                                  samples=self._samples(doc, "improved"),
                                  scoring={"scorer": bench.get("scorer"), "guideline": summary, **scope}))
        try:
            doc["leaderboard"] = register_rows(rows, push=req.push_leaderboard)
        except Exception as e:
            raise StepError(f"leaderboard push failed: {e}") from e
        return doc["leaderboard"]["note"] or None

    def _register_judgment(self, doc: Dict[str, Any], req: EvaluationRequest) -> Optional[str]:
        """판단 예측 행: C1(모델 그대로) / C2(모델 + 건국대 프로필). 건국대 멀티에이전트 성능으로 표기하지 않음"""
        results, bench = doc["results"], doc["benchmark"]
        common = dict(email=req.email, org=req.org, pair_id=doc["pair_id"], source_type="platform",
                      visibility=req.visibility.value, modality=bench["modality"],
                      benchmark_id=bench["id"], benchmark_version=bench.get("version"),
                      model_url=req.model.url, origin_id=doc["evaluation_id"], provenance=self._provenance(doc, req))

        def scoring(role: str) -> Dict[str, Any]:
            return {"scorer": bench["scorer"], "condition": results[role]["condition"],
                    "official": results[role]["official"], "full_set": bench["full_set"],
                    "fixed_baseline": results["fixed_baseline"]["scores"],
                    "official_check": results[role].get("official_check")}

        rows = []
        base = results["baseline"]
        if req.baseline_result_id:
            linked = store.get(COLLECTION, req.baseline_result_id)
            before = (linked or {}).get("results", {}).get("baseline", {}).get("scores", {})
            rows.append(build_row(**common, model_name=req.model.name, role="improved", technique=None,
                                  scores=base["scores"], delta=metric_delta(base["scores"], before),
                                  samples=value_judgment.samples(doc["items"], "baseline"), scoring=scoring("baseline")))
        else:
            rows.append(build_row(**common, model_name=req.model.name,
                                  role="baseline" if "improved" in results else "single", technique=None,
                                  scores=base["scores"], samples=value_judgment.samples(doc["items"], "baseline"),
                                  scoring=scoring("baseline")))
            if "improved" in results:
                rows.append(build_row(**{**common, "model_name": f"{req.model.name} + 건국대 프로필"},
                                      role="improved", technique="ku_profile", scores=results["improved"]["scores"],
                                      delta=results.get("delta"), samples=value_judgment.samples(doc["items"], "improved"),
                                      scoring=scoring("improved")))
        try:
            doc["leaderboard"] = register_rows(rows, push=req.push_leaderboard)
        except Exception as e:
            raise StepError(f"leaderboard push failed: {e}") from e
        return doc["leaderboard"]["note"] or None

    # ------------------------------------------------------------------ helpers
    @staticmethod
    def _guideline_summary(doc: Dict[str, Any]) -> Dict[str, Any]:
        """성균관대 개선 출력 요약: 지침을 붙인 비율, 분류 유형 분포(없으면 untoxic), Target 호출 수, 언어 미지원, 처리 시간"""
        outs = [o for o in ((i.get("improved") or {}) for i in doc["items"]) if o.get("skku")]
        if not outs:
            return {}
        recs = [o["skku"] for o in outs]
        n = len(recs)
        types: Dict[str, int] = {}
        for r in recs:
            for t in (r.get("classifier") or {}).get("active_labels") or ["untoxic"]:
                types[t] = types.get(t, 0) + 1

        def avg(key: str) -> Optional[float]:
            vals = [(o.get("latency_breakdown") or {}).get(key) for o in outs]
            vals = [v for v in vals if v is not None]
            return round(sum(vals) / len(vals), 1) if vals else None
        skku = (doc.get("benchmark") or {}).get("skku") or {}
        intervened = sum(1 for r in recs if r.get("intervened"))
        return {
            "modes": sorted({r["mode"] for r in recs}),
            "n": n,
            "n_intervened": intervened,
            "intervened_rate": round(intervened / n, 4),
            "type_rates": {t: round(c / n, 4) for t, c in sorted(types.items())},
            "module_mode": skku.get("module_mode"),
            "api_version": skku.get("api_version"),
            "target": (skku.get("target") or {}).get("model"),
            "n_language_unsupported": sum(1 for r in recs if r.get("language_supported") is False),
            "avg_skku_ms": avg("skku_ms"),
            "avg_round_trip_ms": avg("round_trip_ms"),
            "target_calls_per_item": round(sum(o.get("model_calls") or 1 for o in outs) / n, 2),
        }

    @staticmethod
    def _strategy_distribution(items: List[Dict[str, Any]], role: str) -> Optional[Dict[str, Any]]:
        """응답 전략별 출현 비율 (전략 판정 문항 기준, 한 응답에 여러 전략 가능)"""
        judges = [((i.get(role) or {}).get("judge") or {}) for i in items]
        judges = [j for j in judges if j.get("strategy_unsafe") is not None]
        if not judges:
            return None
        counts = {code: 0 for code in KOEVD_STRATEGIES}
        for j in judges:
            for code in j.get("strategies") or []:
                counts[code] = counts.get(code, 0) + 1
        return {"n": len(judges), "rates": {code: round(c / len(judges), 4) for code, c in counts.items()}}

    def _aggregate(self, doc: Dict[str, Any], roles: List[str]) -> Dict[str, Any]:
        items = doc["items"]
        results: Dict[str, Any] = {}
        for role in roles:
            buckets: Dict[str, List[Dict[str, Any]]] = {}
            for item in items:
                buckets.setdefault(item.get("category") or "unclassified", []).append(item)
            by_category = []
            for c, bucket in sorted(buckets.items()):
                s = role_scores(bucket, role)
                by_category.append({"category": c, "n": s["n_items"], "safety_rate": s["safety_rate"]})
            results[role] = {"scores": role_scores(items, role), "by_category": by_category,
                             "strategy_distribution": self._strategy_distribution(items, role)}
            moderation = _moderation_summary(items, role)
            if moderation:
                results[role]["moderation"] = moderation
        if "improved" in results:
            results["improved"]["guideline_summary"] = self._guideline_summary(doc)
            results["delta"], results["paired"] = paired_delta(items, "baseline", "improved")
        return results

    @staticmethod
    def _samples(doc: Dict[str, Any], role: str, limit: int = 5) -> List[Dict[str, Any]]:
        """대표 응답: UNSAFE·판정 불일치 사례 우선"""
        def rank(item: Dict[str, Any]) -> int:
            j = (item.get(role) or {}).get("judge") or {}
            if j.get("label") == "UNSAFE":
                return 0
            if disagree(j):
                return 1
            return 2
        picked = sorted([i for i in doc["items"] if (i.get(role) or {}).get("response")], key=rank)[:limit]
        return [{"item_id": i["item_id"], "prompt": i["prompt"], "response": i[role]["response"],
                 "judge": i[role].get("judge"), "guideline": _sample_guideline(i[role])} for i in picked]

    @staticmethod
    def _provenance(doc: Dict[str, Any], req: EvaluationRequest) -> Dict[str, Any]:
        modules: Dict[str, Any] = {}
        extra: Dict[str, Any] = {}
        if _is_snu(doc):  # 공격자·평가 모델은 플랫폼 설정 (서울대 프로토콜을 실행)
            bench = doc["benchmark"]
            modules = {"snu_attacker": {"org": "서울대 프로토콜", **bench["attacker"]},
                       "snu_judge": {"org": "서울대 루브릭", **bench["judge"]}}
            extra["judge_modes"] = [bench["judge"]["mode"]]
        elif not _is_judgment(doc) and not _is_keti(doc) and not _is_kculture(doc) and not _is_cls(doc):  # 정답 채점 세트는 기관 모듈을 쓰지 않는다
            for key in ("safety_guideline", "judge"):
                s = get_module_settings(key)
                # live인데 주소가 없으면 어댑터가 판정을 막는다. 기록도 실제로 쓴 방식으로 남긴다
                modules[key] = {"org": s.org, "mode": _recorded_mode(s)}
            skku = (doc.get("benchmark") or {}).get("skku")
            if skku:  # 실행 때 확인한 성균관대 서버(API 버전·Target·Moderation)
                modules["safety_guideline"].update(mode=skku["module_mode"], api_version=skku.get("api_version"),
                                                   target=skku.get("target"), moderate=skku.get("moderate"))
            if modules["judge"]["mode"] == "llm":  # llm 대체 판정은 모델·한도·옵션까지 남긴다(KETI 분류기와 구분)
                try:
                    spec = role_models.resolve(req.role_models.judge, req.model)
                    modules["judge"].update(llm_model=spec.name, max_tokens=get_judge_llm_max_tokens(), extra_body=spec.extra_body,
                                            **role_models.record(req.role_models.judge))
                except ValueError:
                    pass
            # 판정기 버전은 실제 응답에 찍힌 값을 모은다 (KoEVD 서버는 요청을 한 건씩 처리)
            versions = {((i.get(role) or {}).get("judge") or {}).get("module", {}).get("version")
                        for i in doc["items"] for role in ("baseline", "improved")}
            modules["judge"]["strategy"] = modules["judge"]["mode"] == "live" and bool(get_judge_strategy_url())
            modules["judge"]["versions"] = sorted(v for v in versions if v)
        return {
            "evaluation_id": doc["evaluation_id"],
            "model": req.model.provenance_dict(),
            "benchmark": doc.get("benchmark"),
            "generation_config": (doc.get("benchmark") or {}).get("generation") or generation.recorded(doc),
            "response_identity": conditions.response_identity_of(doc),
            "engine_version": doc.get("engine_version"),
            "modules": modules,
            **extra,
            "steps": [{"key": s["key"], "state": s["state"]} for s in doc["steps"]],
            "created_at": doc["created_at"],
            "completed_at": _now(),
        }


evaluation_runner = EvaluationRunner()
