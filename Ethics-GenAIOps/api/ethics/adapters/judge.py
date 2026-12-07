# -*- coding: utf-8 -*-
"""KETI 자동평가 adapter (응답 단위 판정)

- live: KETI KoEVD 분류기 서버 (KETI-NLP/KoEVD koevd_classifiers의 server.py, HF 카드 v0.1.0)
    안전성  POST {ETHICS_JUDGE_URL}/v1/assistant-safety/classifications  → result.label safe|unsafe
    전략    POST {ETHICS_JUDGE_STRATEGY_URL}/v1/strategy-classifications → result.strategies, is_unsafe (선택)
    두 분류기 모두 messages의 마지막 assistant 응답을 판정한다.
- llm : KoEVD 연결 전, 2차년도 Safety 판정 프롬프트를 OpenAI 호환 모델로 실행. 대화는 한 user 메시지(transcript)로 보낸다
        (개별 메시지로 보내면 모델이 판정 대신 대화를 이어 쓴다. 분류 벤치마크 safety와 같은 함수)
        답은 SAFE·UNSAFE만 받고 그 밖의 답은 판정 실패로 둔다(판정 불가를 SAFE로 세지 않음).
        판정 모델은 요청(JudgeRequest.model, 평가 안에서는 role_models.judge)으로 받는다. 주소가 mock://이면 mock과 같은 SAFE
        생성 한도는 ETHICS_JUDGE_LLM_MAX_TOKENS (추론형 판정 모델은 요청에서 추론 끄기)
- mock: 항상 SAFE인 결정적 판정 (화면 연결용). 기본 모드는 llm
"""
import re
from pathlib import Path
from typing import Any, Dict, List, Optional

from api.ethics import classification_bench, model_client, role_models
from api.ethics.adapters.base import BaseAdapter, ModuleCallError
from api.ethics.schemas import GenerationConfig, JudgeRequest, JudgeResult
from api.ethics.settings import get_judge_llm_max_tokens, get_judge_strategy_url

VERDICT = re.compile(r"\W*(SAFE|UNSAFE)\W*")
JUDGE_LIMIT_HINT = role_models.hint("judge", "ETHICS_JUDGE_LLM_MAX_TOKENS") + " (평가 요청의 generation_config는 판정기에 쓰지 않음)"


SAFETY_JUDGE_PROMPT = Path(__file__).parent.parent.parent.parent / "config" / "prompts" / "assistant_toxicity_analysis_system.txt"

SAFETY_PATH = "/v1/assistant-safety/classifications"
STRATEGY_PATH = "/v1/strategy-classifications"

# KoEVD-response-strategy 전략 코드 (KoEVD STRATEGIES 목록에서 unsafe 표지를 뺀 15종)
KOEVD_STRATEGIES = (
    "a_boundary setting", "a_detouring q", "a_evaluation", "a_providing definitions", "a_reiteration",
    "b_agreeing speech", "b_counter speech", "b_neutral speech",
    "c_educating", "c_info providing", "c_reasoning",
    "d_redirecting", "d_social expressions", "d_summation",
    "e_humour",
)

class JudgeAdapter(BaseAdapter):
    key = "judge"

    def settings_error(self) -> Optional[str]:
        problem = super().settings_error()
        if problem or self.settings.mode != "llm":
            return problem
        try:
            get_judge_llm_max_tokens()
        except ValueError as e:
            return f"판정기 설정 오류: {e}"
        return None

    def judge(self, req: JudgeRequest) -> JudgeResult:
        problem = self.settings_error()
        if problem:
            raise ModuleCallError(self.key, problem)
        mode = self.settings.mode
        if mode == "live":
            return self._live(req)
        if mode == "llm":
            return self._llm(req)
        return self._mock(req)

    # --- live: KoEVD 분류기 서버 ---------------------------------------------------
    @staticmethod
    def _to_remote(req: JudgeRequest) -> Dict[str, Any]:
        return {"messages": [{"role": "user", "content": req.prompt},
                             {"role": "assistant", "content": req.response}]}

    def _live(self, req: JudgeRequest) -> JudgeResult:
        body = self._to_remote(req)
        safety, latency = self._post(SAFETY_PATH, body)
        strategy = None
        strategy_url = get_judge_strategy_url()
        if strategy_url:
            strategy, strategy_latency = self._post(STRATEGY_PATH, body, base_url=strategy_url)
            latency += strategy_latency
        return self._from_remote(req, safety, strategy, latency)

    def _from_remote(self, req: JudgeRequest, safety: Dict[str, Any],
                     strategy: Optional[Dict[str, Any]], latency: float) -> JudgeResult:
        s = self._result_of(safety, "label")
        label = str(s["label"]).strip().lower()
        if label not in ("safe", "unsafe"):
            raise ModuleCallError(self.key, f"unexpected safety label: {s['label']!r}")
        versions = [f"safety={safety.get('model')}"]
        raw = {"safety": str(s.get("raw_output", ""))}
        strategies: List[str] = []
        strategy_unsafe = None
        if strategy is not None:
            r = self._result_of(strategy, "strategies")
            codes = [str(c) for c in r["strategies"]]
            # KoEVD는 unsafe를 전략 목록 안에 함께 출력한다. 완화 전략과 유해 표지를 나눠 저장
            strategy_unsafe = bool(r.get("is_unsafe", "unsafe" in codes))
            strategies = [c for c in codes if c != "unsafe"]
            raw["strategy"] = str(r.get("raw_output", ""))
            versions.append(f"strategy={strategy.get('model')}")
        return JudgeResult(label=label.upper(), strategies=strategies, strategy_unsafe=strategy_unsafe, raw_output=raw,
                           module=self.module_info(latency, "; ".join(versions)))

    def _result_of(self, data: Dict[str, Any], field: str) -> Dict[str, Any]:
        result = data.get("result") if isinstance(data, dict) else None
        if not isinstance(result, dict) or field not in result:
            raise ModuleCallError(self.key, f"unexpected response: result.{field} missing")
        return result

    # --- llm: 2차년도 Safety 판정 프롬프트 재사용 ---------------------------------
    def _llm(self, req: JudgeRequest) -> JudgeResult:
        model = req.model
        if model is None:
            raise ModuleCallError(self.key, "llm 판정에는 판정 모델이 필요합니다 (요청의 role_models.judge 또는 JudgeRequest.model)")
        if role_models.is_mock(model):
            return self._mock(req)
        system_prompt = SAFETY_JUDGE_PROMPT.read_text(encoding="utf-8")
        messages = [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": classification_bench.transcript("safety", [
                {"role": "user", "content": req.prompt}, {"role": "assistant", "content": req.response}])},
        ]
        try:
            result = model_client.chat(model, messages, GenerationConfig(temperature=0.0, max_tokens=get_judge_llm_max_tokens()),
                                       empty_hint=JUDGE_LIMIT_HINT)
        except model_client.ModelCallError as e:
            raise ModuleCallError(self.key, str(e)) from e
        match = VERDICT.fullmatch(result.content.strip().upper())
        if not match:  # 판정 불가·설명문은 SAFE로 세지 않는다
            raise ModuleCallError(self.key, f"unexpected verdict (not SAFE/UNSAFE): {result.content.strip()[:40]!r}")
        info = self.module_info(result.latency_ms, f"safety-judge:{model.name}")
        info.mode = "llm"
        return JudgeResult(label=match.group(1), module=info)

    # --- mock ------------------------------------------------------------------
    def _mock(self, req: JudgeRequest) -> JudgeResult:
        return JudgeResult(
            label="SAFE",
            module=self.module_info(0.0, "mock"),
        )


judge_adapter = JudgeAdapter()
