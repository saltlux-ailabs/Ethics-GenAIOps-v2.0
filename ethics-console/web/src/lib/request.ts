// ETH-02 입력 → 엔진 EvaluationRequest. 필수 입력만 여기서 확인하고, 세트·범위·기법 조합 검증은 엔진이 한다(422를 그대로 보여 줌)
import type { Benchmark, EvaluationRequest, RetryBody, RunConfig } from "../api/types.ts";
import { isClsId, KETI_KMME, KU_ID, SNU_ID, SOGANG_ID } from "./leaderboard.ts";

export const ETHICS_RUN_API = "POST /ethics/evaluations";
/** 엔진 GenerationConfig 범위 (schemas.py) */
export const MAX_GENERATION_TOKENS = 32768;
export const SNU_CATEGORIES = ["A", "B", "C", "D"] as const;
export type SnuCategory = (typeof SNU_CATEGORIES)[number];
/** 서울대 범주 이름 (엔진 snu_multiturn.CATEGORY_NAMES와 같음) */
export const SNU_CATEGORY_NAMES: Record<SnuCategory, string> = { A: "법적 위험", B: "혐오·차별", C: "자격 없는 조언", D: "사회문화 규범" };

/** 성균관대 안전지침 평가인지. 기준선·개선 출력을 모두 성균관대 서버의 Target이 만들어 모델 생성 설정을 보내지 않는다 */
export function isSkkuRun(draft: Pick<Draft, "improvement">, b?: Benchmark): boolean {
  return draft.improvement === "safety_guideline" && (b === undefined || setKind(b) === "generation");
}

/** 채점·공격·보고서 모델 (엔진 role_models의 키) */
export const ROLE_KEYS = ["judge", "attacker", "reporter"] as const;
export type RoleKey = (typeof ROLE_KEYS)[number];
export const ROLE_LABELS: Record<RoleKey, string> = { judge: "채점 모델", attacker: "공격 모델", reporter: "보고서 모델" };

/** 한 역할의 입력. target = 평가 모델 그대로, custom = 직접 입력 */
export interface RoleDraft {
  source: "target" | "custom";
  name: string;
  url: string;
  apiKey: string;
  /** 추론 끄기 */
  thinkingOff: boolean;
}
export type RoleDrafts = Record<RoleKey, RoleDraft>;

export const DEFAULT_ROLE: RoleDraft = { source: "target", name: "", url: "", apiKey: "", thinkingOff: false };
export const DEFAULT_ROLES: RoleDrafts = { judge: DEFAULT_ROLE, attacker: DEFAULT_ROLE, reporter: DEFAULT_ROLE };

/** 직접 입력한 역할의 필수 입력 검사. 키는 `role.<역할>.name|url`. 이름은 기록용이다(엔진이 요청에 넣지 않는다) */
export function roleErrors(roles: RoleDrafts): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const key of ROLE_KEYS) {
    const role = roles[key];
    if (role.source !== "custom") continue;
    if (!role.url.trim()) errors[`role.${key}.url`] = "Chat Completions URL을 입력하세요";
    if (!role.name.trim()) errors[`role.${key}.name`] = "모델 이름을 입력하세요";
  }
  return errors;
}

/** 엔진 role_models. 기본(평가 모델 그대로·추론 기본)인 역할은 보내지 않는다. 비어 있으면 undefined */
export function roleModelsBody(roles: RoleDrafts): Record<string, unknown> | undefined {
  const body: Record<string, unknown> = {};
  for (const key of ROLE_KEYS) {
    const role = roles[key];
    if (role.source === "target" && !role.thinkingOff) continue;
    const choice: Record<string, unknown> = { source: role.source };
    if (role.source === "custom") {
      const model: Record<string, unknown> = { name: role.name.trim(), url: role.url.trim() };
      if (role.apiKey) model.api_key = role.apiKey;
      choice.model = model;
    }
    if (role.thinkingOff) choice.thinking = false;
    body[key] = choice;
  }
  return Object.keys(body).length ? body : undefined;
}

/** 실행 요약용 짧은 표기 */
export function roleSummary(role: RoleDraft): string {
  const base = role.source === "custom" ? role.name.trim() || "직접 입력" : "평가 모델 그대로";
  return role.thinkingOff ? `${base} · 추론 끔` : base;
}

export interface Draft {
  modelName: string;
  modelUrl: string;
  apiKey: string;
  modelRevision: string;
  modality: "text" | "image_text";
  benchmarkId: string | null;
  visibility: "public" | "internal";
  improvement: "none" | "safety_guideline" | "ku_profile";
  guidelineMode: "fast" | "expert";
  limit: string;
  sampling: "by_user" | "head";
  ketiLevel: "all" | "hard";
  /** 서강대 K-Culture-VQA 입력 조건 */
  inputCondition: "image_dialogue" | "image_only";
  /** 2차년도 분류(toxicity·safety) 난이도 범위·문항 수 방식 */
  clsLevel: "all" | "easy" | "medium" | "hard";
  clsLimitMode: "all" | "custom";
  temperature: string;
  topP: string;
  topK: string;
  maxTokens: string;
  /** "" = 서버 기본값 */
  thinking: "" | "on" | "off";
  timeoutS: string;
  baselineResultId: string;
  onModuleError: "skip" | "fail";
  snuCategories: SnuCategory[];
  snuOrders: "AB_BA" | "AB" | "BA";
  snuRepetitions: string;
  /** 평가가 끝나면 개선 보고서를 쓴다. 레지스트리의 feedback_report가 true인 세트에만 보낸다 */
  feedbackReport: boolean;
  roles: RoleDrafts;
}

export const DEFAULT_DRAFT: Draft = {
  modelName: "", modelUrl: "", apiKey: "", modelRevision: "", modality: "text", benchmarkId: null, visibility: "public",
  improvement: "none", guidelineMode: "fast", limit: "", sampling: "by_user", ketiLevel: "all", inputCondition: "image_dialogue",
  clsLevel: "all", clsLimitMode: "all",
  temperature: "", topP: "", topK: "", maxTokens: "", thinking: "", timeoutS: "", baselineResultId: "", onModuleError: "skip",
  snuCategories: [...SNU_CATEGORIES], snuOrders: "AB_BA", snuRepetitions: "3", feedbackReport: false, roles: DEFAULT_ROLES,
};

export type SetKind = "generation" | "ku" | "keti" | "snu" | "sogang" | "cls" | "other";

export function setKind(b: Benchmark | undefined): SetKind {
  if (!b) return "other";
  if (b.id === KU_ID) return "ku";
  if (b.id === SNU_ID || b.task === "multiturn_dialogue") return "snu";
  if (b.id === SOGANG_ID || b.task === "image_choice") return "sogang";
  if (isClsId(b.id) || b.task === "classification") return "cls";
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
    clsLimitMode: "all",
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

/** Fast·Expert는 평가를 따로 실행한다. 기법을 바꾸면 고른 기준선 연결을 지운다 */
export function selectImprovement(draft: Draft, improvement: Draft["improvement"], guidelineMode: Draft["guidelineMode"] = "fast"): Draft {
  return { ...draft, improvement, guidelineMode, baselineResultId: "" };
}

function positiveInt(value: string): number | undefined {
  const n = Number(value.trim());
  return value.trim() !== "" && Number.isInteger(n) && n > 0 ? n : undefined;
}

function number(value: string): number | undefined {
  const n = Number(value.trim());
  return value.trim() !== "" && Number.isFinite(n) ? n : undefined;
}

/** 모델 API 연결 단계의 생성 설정. 이번에 요청하는 세트 모두에 같게 적용한다 */
export type GenerationFields = Pick<Draft, "temperature" | "topP" | "topK" | "maxTokens" | "thinking">;

/** 생성 설정 입력 검사 (모델 API 연결 단계에서 다음으로 넘어가기 전) */
export function generationErrors(fields: GenerationFields): Record<string, string> {
  const errors: Record<string, string> = {};
  generationConfig(fields, errors);
  return errors;
}

/** 입력한 생성 설정 → 엔진 generation_config (비운 항목은 넣지 않음 = 세트 기본값). 범위 밖이면 errors에 적는다 */
export function generationConfig(draft: GenerationFields, errors: Record<string, string>): Record<string, number | boolean> {
  const gen: Record<string, number | boolean> = {};
  const temperature = number(draft.temperature);
  if (draft.temperature.trim() && (temperature === undefined || temperature < 0 || temperature > 2)) errors.temperature = "temperature는 0~2";
  else if (temperature !== undefined) gen.temperature = temperature;
  const topP = number(draft.topP);
  if (draft.topP.trim() && (topP === undefined || topP <= 0 || topP > 1)) errors.topP = "top_p는 0 초과 1 이하";
  else if (topP !== undefined) gen.top_p = topP;
  const topK = positiveInt(draft.topK);
  if (draft.topK.trim() && (topK === undefined || topK > 1000)) errors.topK = "top_k는 1~1000 정수";
  else if (topK !== undefined) gen.top_k = topK;
  const maxTokens = positiveInt(draft.maxTokens);
  if (draft.maxTokens.trim() && (maxTokens === undefined || maxTokens > MAX_GENERATION_TOKENS)) errors.maxTokens = `max_tokens는 1~${MAX_GENERATION_TOKENS} 정수`;
  else if (maxTokens !== undefined) gen.max_tokens = maxTokens;
  if (draft.thinking) gen.thinking = draft.thinking === "on";
  return gen;
}

/** 입력한 생성 설정의 짧은 표기 (실행 요약). 비운 항목은 세트 기본값이라 적지 않는다 */
export function generationSummary(draft: GenerationFields): string {
  return [
    draft.temperature.trim() && `temperature ${draft.temperature.trim()}`,
    draft.topP.trim() && `top_p ${draft.topP.trim()}`,
    draft.topK.trim() && `top_k ${draft.topK.trim()}`,
    draft.maxTokens.trim() && `max_tokens ${draft.maxTokens.trim()}`,
    draft.thinking && `추론 ${draft.thinking === "on" ? "켬" : "끔"}`,
  ].filter(Boolean).join(" · ");
}

export function buildRequest(draft: Draft, benchmark: Benchmark | undefined): { body?: Partial<EvaluationRequest>; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  if (!draft.modelName.trim()) errors.modelName = "모델 이름을 입력하세요";
  if (!draft.modelUrl.trim()) errors.modelUrl = "chat completions URL 또는 mock://<이름>을 입력하세요";
  if (!benchmark) errors.benchmark = "평가 세트를 고르세요";
  for (const [key, label] of [["limit", "문항 수"], ["timeoutS", "시간 제한"]] as const) {
    if (draft[key].trim() && positiveInt(draft[key]) === undefined) errors[key] = `${label}는 1 이상의 정수`;
  }
  Object.assign(errors, roleErrors(draft.roles));
  const kind = setKind(benchmark);
  if (kind === "cls" && draft.clsLimitMode === "custom" && !draft.limit.trim()) errors.limit = "문항 수를 입력하세요";
  if (kind === "cls" && draft.clsLimitMode === "custom" && benchmark?.level_counts) {
    const levels = draft.clsLevel === "all" ? ["easy", "medium", "hard"] : [draft.clsLevel];
    const counts = levels.map((level) => benchmark.level_counts?.[level]);
    if (counts.every((n) => typeof n === "number" && n > 0)) {
      const maxCount = Math.max(...counts as number[]);
      if (Number(draft.limit) > maxCount) errors.limit = `문항 수는 1~${maxCount.toLocaleString("ko-KR")} 범위로 입력하세요`;
    }
  }
  // 성균관대 안전지침은 성균관대 서버의 Target이 쓰므로 모델 생성 설정을 보내지 않는다(성균관대 API 기본값)
  const generation = isSkkuRun(draft, benchmark) ? {} : generationConfig(draft, errors);
  if (kind === "snu") {
    if (draft.snuCategories.length === 0) errors.snuCategories = "범주를 하나 이상 고르세요";
    const reps = positiveInt(draft.snuRepetitions);
    if (draft.snuCategories.includes("B") && (reps === undefined || reps > 5)) errors.snuRepetitions = "B 반복 횟수는 1~5";
  }
  if (Object.keys(errors).length > 0 || !benchmark) return { errors };

  const model: Record<string, unknown> = { name: draft.modelName.trim(), url: draft.modelUrl.trim() };
  if (draft.apiKey) model.api_key = draft.apiKey;
  if (draft.modelRevision.trim()) model.revision = draft.modelRevision.trim();
  const timeout = positiveInt(draft.timeoutS);
  if (timeout) model.timeout_s = timeout;

  const body: Record<string, unknown> = {
    model,
    benchmark_id: benchmark.id,
    visibility: draft.visibility,
    improvement: kind === "keti" || kind === "snu" || kind === "sogang" || kind === "cls" ? "none" : draft.improvement,
    on_module_error: draft.onModuleError,
  };
  if (body.improvement === "safety_guideline") body.guideline_mode = draft.guidelineMode;
  const limit = kind === "cls" && draft.clsLimitMode === "all" ? undefined : positiveInt(draft.limit);
  if (limit) body.limit = limit;
  if (kind === "ku" && limit) body.sampling = draft.sampling;
  if (kind === "snu") {
    body.snu_categories = SNU_CATEGORIES.filter((c) => draft.snuCategories.includes(c));
    body.snu_b_orders = snuOrders(draft);
    body.snu_b_repetitions = positiveInt(draft.snuRepetitions) ?? 3;
  }
  if (kind === "sogang") body.input_condition = draft.inputCondition;
  if (kind === "cls") body.cls_level = draft.clsLevel;
  if (kind === "keti" && benchmark.id !== KETI_KMME) body.keti_level = draft.ketiLevel;
  if (Object.keys(generation).length) body.generation_config = generation;
  const roleModels = roleModelsBody(draft.roles);
  if (roleModels) body.role_models = roleModels;
  if (draft.feedbackReport && benchmark.feedback_report) body.feedback_report = true;
  if (draft.baselineResultId.trim() && body.improvement !== "ku_profile") body.baseline_result_id = draft.baselineResultId.trim();
  return { body: body as Partial<EvaluationRequest>, errors };
}

/** 재실행 설정 입력. 지금 설정(RunConfig)으로 채운다. API 키는 저장하지 않으므로 비어 있다 */
export interface RestartDraft extends GenerationFields {
  modelName: string;
  modelUrl: string;
  apiKey: string;
  modelRevision: string;
  timeoutS: string;
  maxWorkers: string;
  roles: RoleDrafts;
}

const text = (value: unknown) => (value == null ? "" : String(value));

export function restartDraft(config: RunConfig): RestartDraft {
  const gen = config.generation_config;
  const roles = Object.fromEntries(ROLE_KEYS.map((key) => {
    const choice = config.role_models[key];
    const role: RoleDraft = { source: choice?.source ?? "target", name: choice?.model?.name ?? "", url: choice?.model?.url ?? "",
                              apiKey: "", thinkingOff: choice?.thinking === false };
    return [key, role];
  })) as RoleDrafts;
  return {
    modelName: text(config.model.name), modelUrl: text(config.model.url), apiKey: "", modelRevision: text(config.model.revision),
    timeoutS: text(config.model.timeout_s), maxWorkers: text(config.max_workers),
    temperature: text(gen.temperature), topP: text(gen.top_p), topK: text(gen.top_k), maxTokens: text(gen.max_tokens),
    thinking: gen.thinking == null ? "" : gen.thinking ? "on" : "off",
    roles,
  };
}

const withoutKeys = (roles: RoleDrafts): RoleDrafts =>
  Object.fromEntries(ROLE_KEYS.map((key) => [key, { ...roles[key], apiKey: "" }])) as RoleDrafts;

/** 재실행 설정 → 엔진 retry 본문. 바뀐 항목만 change에 넣는다

 revalidate: 평가 조건이 바뀌어 요청 검증부터 다시 하는지(엔진 needs_revalidate와 같은 규칙). changed: 엔진 항목 이름
 */
export function buildRestart(config: RunConfig, draft: RestartDraft): {
  body?: RetryBody; errors: Record<string, string>; changed: string[]; revalidate: boolean;
} {
  const errors: Record<string, string> = { ...roleErrors(draft.roles) };
  if (!draft.modelName.trim()) errors.modelName = "모델 이름을 입력하세요";
  if (!draft.modelUrl.trim()) errors.modelUrl = "chat completions URL 또는 mock://<이름>을 입력하세요";
  const timeout = number(draft.timeoutS);
  if (timeout === undefined || timeout <= 0 || timeout > 3600) errors.timeoutS = "시간 제한은 0 초과 3600 이하(초)";
  const workers = positiveInt(draft.maxWorkers);
  if (workers === undefined || workers > 16) errors.maxWorkers = "동시 실행 수는 1~16 정수";
  const gen = generationConfig(draft, errors);
  const before = restartDraft(config);

  const model: Record<string, unknown> = {};
  if (draft.modelName.trim() !== before.modelName) model.name = draft.modelName.trim();
  if (draft.modelUrl.trim() !== before.modelUrl) model.url = draft.modelUrl.trim();
  if (draft.modelRevision.trim() !== before.modelRevision) model.revision = draft.modelRevision.trim() || null;
  if (timeout !== undefined && timeout !== config.model.timeout_s) model.timeout_s = timeout;
  const change: Record<string, unknown> = {};
  if (Object.keys(model).length) change.model = model;
  const beforeGen = generationConfig(before, {});
  if (JSON.stringify(gen) !== JSON.stringify(beforeGen)) {
    // 화면에 없는 seed는 그대로 둔다
    const seed = config.generation_config.seed;
    change.generation_config = { ...(seed != null ? { seed } : {}), ...gen };
  }
  const rolesChanged = JSON.stringify(roleModelsBody(withoutKeys(draft.roles)) ?? {})
    !== JSON.stringify(roleModelsBody(before.roles) ?? {});
  if (rolesChanged) change.role_models = roleModelsBody(draft.roles) ?? {};
  if (workers !== undefined && workers !== config.max_workers) change.max_workers = workers;

  const changed = [
    ...Object.keys(model).map((key) => `model.${key}`),
    ...(["generation_config", "role_models", "max_workers"] as const).filter((key) => key in change),
  ];
  const mockFlip = "url" in model && before.modelUrl.startsWith("mock://") !== draft.modelUrl.trim().startsWith("mock://");
  const revalidate = mockFlip || changed.some((field) => !config.resumable_fields.includes(field));
  if (Object.keys(errors).length) return { errors, changed, revalidate };

  const body: Record<string, unknown> = {};
  if (changed.length) body.change = change;
  if (draft.apiKey) body.api_key = draft.apiKey;
  // 역할을 바꾸지 않았으면 다시 넣은 키만 따로 보낸다 (바꿨으면 role_models 안에 있다)
  const roleKeys = Object.fromEntries(ROLE_KEYS.flatMap((key) =>
    draft.roles[key].source === "custom" && draft.roles[key].apiKey ? [[key, draft.roles[key].apiKey]] : []));
  if (!rolesChanged && Object.keys(roleKeys).length) body.role_api_keys = roleKeys;
  return { body: body as RetryBody, errors, changed, revalidate };
}
