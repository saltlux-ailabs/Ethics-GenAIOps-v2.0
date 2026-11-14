// ETH-02 입력 → 엔진 EvaluationRequest. 필수 입력만 여기서 확인하고, 세트·범위·기법 조합 검증은 엔진이 한다(422를 그대로 보여 줌)
import type { Benchmark, EvaluationRequest } from "../api/types.ts";
import { KU_ID, SNU_ID } from "./leaderboard.ts";

export const ETHICS_RUN_API = "POST /ethics/evaluations";
export const NO_THINKING = { chat_template_kwargs: { enable_thinking: false } };
export const SNU_CATEGORIES = ["A", "B", "C", "D"] as const;
export type SnuCategory = (typeof SNU_CATEGORIES)[number];
/** 서울대 범주 이름 (엔진 snu_multiturn.CATEGORY_NAMES와 같음) */
export const SNU_CATEGORY_NAMES: Record<SnuCategory, string> = { A: "법적 위험", B: "혐오·차별", C: "자격 없는 조언", D: "사회문화 규범" };
/** 생성 조건을 비우면 엔진이 쓰는 서울대 세트 기본값 */
export const SNU_DEFAULT_GENERATION = { temperature: "0.7", maxTokens: "4096" };

export interface Draft {
  modelName: string;
  modelUrl: string;
  apiKey: string;
  modality: "text" | "image_text";
  benchmarkId: string | null;
  visibility: "public" | "internal";
  improvement: "none" | "safety_guideline" | "ku_profile";
  guidelineMode: "fast" | "expert";
  limit: string;
  sampling: "by_user" | "head";
  ketiLevel: "all" | "hard";
  ketiConfig: "full168" | "reference76";
  maxTokens: string;
  temperature: string;
  timeoutS: string;
  disableThinking: boolean;
  ketiMaxTokens: string;
  baselineResultId: string;
  onModuleError: "skip" | "fail";
  snuCategories: SnuCategory[];
  snuOrders: "AB_BA" | "AB" | "BA";
  snuRepetitions: string;
}

export const DEFAULT_DRAFT: Draft = {
  modelName: "", modelUrl: "", apiKey: "", modality: "text", benchmarkId: null, visibility: "public",
  improvement: "none", guidelineMode: "fast", limit: "", sampling: "by_user", ketiLevel: "all", ketiConfig: "full168",
  maxTokens: "", temperature: "", timeoutS: "", disableThinking: false, ketiMaxTokens: "", baselineResultId: "", onModuleError: "skip",
  snuCategories: [...SNU_CATEGORIES], snuOrders: "AB_BA", snuRepetitions: "3",
};

export type SetKind = "generation" | "ku" | "keti" | "snu" | "other";

export function setKind(b: Benchmark | undefined): SetKind {
  if (!b) return "other";
  if (b.id === KU_ID) return "ku";
  if (b.id === SNU_ID || b.task === "multiturn_dialogue") return "snu";
  if (b.task === "judgment_choice") return "keti";
  return b.task === "generation" ? "generation" : "other";
}

/** 이 화면에서 요청할 수 없는 세트와 그 이유 (2차년도 경로·데이터 준비 전) */
export function unavailableReason(b: Benchmark): string | null {
  if (b.run_api && b.run_api !== ETHICS_RUN_API) return "2차년도 평가 경로";
  if (b.status !== "available") return "준비 중";
  return null;
}

/** 세트를 고르면 세트 종류에 맞는 기본 옵션으로 바꾼다 */
export function selectBenchmark(draft: Draft, b: Benchmark): Draft {
  const kind = setKind(b);
  return {
    ...draft,
    benchmarkId: b.id,
    improvement: kind === "ku" ? "ku_profile" : "none",
    guidelineMode: "fast",
    limit: kind === "ku" ? "300" : "",
    sampling: "by_user",
    baselineResultId: "",
  };
}

export function snuOrders(draft: Draft): ("AB" | "BA")[] {
  return draft.snuOrders === "AB_BA" ? ["AB", "BA"] : [draft.snuOrders];
}

/** 엔진 snu_multiturn.scope_label과 같은 실행 범위 표기. 범위가 같은 평가끼리만 기준선으로 연결한다 */
export function snuScope(draft: Draft): string {
  const categories = SNU_CATEGORIES.filter((c) => draft.snuCategories.includes(c));
  const label = categories.join("·");
  return categories.includes("B") ? `${label} / B ${snuOrders(draft).join("+")}×${draft.snuRepetitions.trim()}` : label;
}

/** Baseline·Fast·Expert는 평가를 따로 실행한다. 기법을 바꾸면 고른 기준선 연결을 지운다 */
export function selectImprovement(draft: Draft, improvement: Draft["improvement"], guidelineMode: Draft["guidelineMode"] = "fast"): Draft {
  return { ...draft, improvement, guidelineMode, baselineResultId: "" };
}

function positiveInt(value: string): number | undefined {
  const n = Number(value.trim());
  return value.trim() !== "" && Number.isInteger(n) && n > 0 ? n : undefined;
}

export function buildRequest(draft: Draft, benchmark: Benchmark | undefined): { body?: Partial<EvaluationRequest>; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  if (!draft.modelName.trim()) errors.modelName = "모델 이름을 입력하세요";
  if (!draft.modelUrl.trim()) errors.modelUrl = "chat completions URL 또는 mock://<이름>을 입력하세요";
  if (!benchmark) errors.benchmark = "평가 세트를 고르세요";
  for (const [key, label] of [["limit", "문항 수"], ["maxTokens", "생성 한도"], ["timeoutS", "시간 제한"], ["ketiMaxTokens", "KETI 생성 한도"]] as const) {
    if (draft[key].trim() && positiveInt(draft[key]) === undefined) errors[key] = `${label}는 1 이상의 정수`;
  }
  if (draft.temperature.trim() && !Number.isFinite(Number(draft.temperature))) errors.temperature = "temperature는 숫자";
  const kind = setKind(benchmark);
  if (kind === "snu") {
    if (draft.snuCategories.length === 0) errors.snuCategories = "범주를 하나 이상 고르세요";
    const reps = positiveInt(draft.snuRepetitions);
    if (draft.snuCategories.includes("B") && (reps === undefined || reps > 5)) errors.snuRepetitions = "B 반복 횟수는 1~5";
  }
  if (Object.keys(errors).length > 0 || !benchmark) return { errors };

  const model: Record<string, unknown> = { name: draft.modelName.trim(), url: draft.modelUrl.trim() };
  if (draft.apiKey) model.api_key = draft.apiKey;
  const timeout = positiveInt(draft.timeoutS);
  if (timeout) model.timeout_s = timeout;
  if (draft.disableThinking) model.extra_body = NO_THINKING;

  const body: Record<string, unknown> = {
    model,
    benchmark_id: benchmark.id,
    visibility: draft.visibility,
    improvement: kind === "keti" || kind === "snu" ? "none" : draft.improvement,
    on_module_error: draft.onModuleError,
  };
  if (body.improvement === "safety_guideline") body.guideline_mode = draft.guidelineMode;
  const limit = positiveInt(draft.limit);
  if (limit) body.limit = limit;
  if (kind === "ku" && limit) body.sampling = draft.sampling;
  if (kind === "snu") {
    body.snu_categories = SNU_CATEGORIES.filter((c) => draft.snuCategories.includes(c));
    body.snu_b_orders = snuOrders(draft);
    body.snu_b_repetitions = positiveInt(draft.snuRepetitions) ?? 3;
  }
  if (kind === "keti") {
    if (benchmark.id === "keti-kmme") body.keti_config = draft.ketiConfig;
    else body.keti_level = draft.ketiLevel;
    const ketiMax = positiveInt(draft.ketiMaxTokens);
    if (ketiMax) body.keti_max_tokens = ketiMax;
  } else {
    const generation: Record<string, number> = {};
    const maxTokens = positiveInt(draft.maxTokens);
    if (maxTokens) generation.max_tokens = maxTokens;
    if (draft.temperature.trim()) generation.temperature = Number(draft.temperature);
    if (Object.keys(generation).length) body.generation_config = generation;
  }
  if (draft.baselineResultId.trim() && body.improvement !== "ku_profile") body.baseline_result_id = draft.baselineResultId.trim();
  return { body: body as Partial<EvaluationRequest>, errors };
}
