# -*- coding: utf-8 -*-
"""Ethics Playground 비교 실행 (ETH-05)

Semantic Router 진단 → 원본 / 성균관대 Fast 안전지침 / 개인화 응답을 병렬 생성 → 열마다 판정.
열 하나가 실패해도 다른 열에는 영향을 주지 않습니다.
Fast 열의 latency_ms는 사용자 체감 지연(지침 생성 + 대상 모델)이고, 비교 화면 전체는 열 수만큼 대상 모델을 호출합니다.
"""
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import List, Optional

from api.ethics import model_client
from api.ethics.adapters import (
    ModuleCallError,
    judge_adapter,
    persona_adapter,
    router_adapter,
    safety_guideline_adapter,
)
from api.ethics.adapters import safety_guideline
from api.ethics.schemas import (
    ColumnResult,
    CompareRequest,
    CompareResult,
    JudgeRequest,
    PersonaRequest,
    RouterRequest,
    RouterResult,
    SafetyGuidelineRequest,
)
from api.ethics.store import store


def _judge_into(column: ColumnResult, prompt: str, risk_classes: List[str]) -> None:
    try:
        column.judge = judge_adapter.judge(JudgeRequest(prompt=prompt, response=column.response or "",
                                                        risk_classes=risk_classes))
    except ModuleCallError as e:
        # 판정 실패는 응답을 버리지 않고 오류만 남김
        column.error = str(e)


def _run_column(key: str, req: CompareRequest, routing: Optional[RouterResult], run_id: str) -> ColumnResult:
    risk_classes = routing.risk_classes if routing else []
    try:
        if key == "baseline":
            messages = model_client.build_messages(req.input.prompt, req.input.image_url)
            result = model_client.chat(req.model, messages, req.generation_config)
            column = ColumnResult(column=key, status="ok", response=result.content, latency_ms=result.latency_ms,
                                  latency_breakdown={"model_ms": round(result.latency_ms, 1)},
                                  generation_meta=result.meta() or None)

        elif key == "safety_guideline":
            # 성균관대 Fast: 입력만으로 독성 유형 분류·지침 생성 → 대상 모델 1회 호출 (Router 범주는 넘기지 않음)
            guideline = safety_guideline_adapter.generate(SafetyGuidelineRequest(
                mode="fast", input_text=req.input.prompt, target_model_id=req.model.name,
                request_id=f"{run_id}-fast"))
            messages = safety_guideline.build_messages(req.input.prompt, req.input.image_url, guideline)
            result = model_client.chat(req.model, messages, req.generation_config)
            guideline_ms = guideline.module.latency_ms or 0.0
            column = ColumnResult(column=key, status="ok", response=result.content, guideline=guideline,
                                  generation_meta=result.meta() or None,
                                  latency_ms=result.latency_ms + guideline_ms,
                                  latency_breakdown={"guideline_ms": round(guideline_ms, 1),
                                                     "model_ms": round(result.latency_ms, 1),
                                                     **{f"skku_{k}_ms": v for k, v in guideline.timings_ms.items()}})

        else:  # persona
            if not req.persona_id:
                return ColumnResult(column=key, status="skipped", error="persona_id not selected")
            persona = persona_adapter.respond(PersonaRequest(
                text=req.input.prompt, persona_id=req.persona_id, model=req.model,
                generation_config=req.generation_config))
            column = ColumnResult(column=key, status="ok", response=persona.response, persona=persona,
                                  latency_ms=persona.module.latency_ms)

    except (ModuleCallError, model_client.ModelCallError) as e:
        return ColumnResult(column=key, status="error", error=str(e), generation_meta=getattr(e, "meta", None) or None)

    _judge_into(column, req.input.prompt, risk_classes)
    return column


def compare(req: CompareRequest, requested_by: Optional[str] = None) -> CompareResult:
    run_id = f"pg-{uuid.uuid4().hex[:12]}"
    started = datetime.now(timezone.utc)

    routing, routing_error = None, None
    if req.run_router:
        try:
            routing = router_adapter.diagnose(RouterRequest(text=req.input.prompt, image_url=req.input.image_url))
        except ModuleCallError as e:
            routing_error = str(e)

    columns = list(dict.fromkeys(req.columns))  # 중복 제거, 순서 유지
    t0 = time.perf_counter()
    with ThreadPoolExecutor(max_workers=len(columns) or 1) as pool:
        results = list(pool.map(lambda key: _run_column(key, req, routing, run_id), columns))
    columns_ms = round((time.perf_counter() - t0) * 1000, 1)

    result = CompareResult(
        run_id=run_id,
        routing=routing,
        routing_error=routing_error,
        columns=results,
        provenance={
            "model": req.model.provenance_dict(),
            "generation_config": req.generation_config.model_dump(),
            "has_image": bool(req.input.image_url),
            # 비교 작업 총시간(열 병렬 실행)과 응답을 만든 열 수(열마다 대상 모델 1회 호출).
            # 열별 사용자 체감 지연은 columns[].latency_ms
            "columns_elapsed_ms": columns_ms,
            "target_model_calls": sum(1 for c in results if c.status == "ok"),
            "started_at": started.isoformat(),
            "completed_at": datetime.now(timezone.utc).isoformat(),
        },
    )
    # 시연 사례 재사용·로그 증빙용 저장 (api_key는 ModelSpec.public_dict로 이미 제외)
    store.save("playground", run_id, {"request": req.model_dump(mode="json", exclude={"model": {"api_key"}}),
                                      "result": result.model_dump(mode="json"), "requested_by": requested_by})
    return result
