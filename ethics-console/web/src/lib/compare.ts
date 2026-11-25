// Run Comparison이 쓰는 표기·정렬 규칙. 판정·짝짓기·구간은 엔진이 계산해 오고, 여기서는 받은 값을 읽기 좋게 바꾸기만 한다
import type { CompareCondition, CompareCount, CompareMetric, CompareOutputs, CompareResult, CompareRow, CompareVerdict, EvaluationStatus } from "../api/types.ts";
import { evaluationRunsPath } from "./evaluationRuns.ts";
import { DASH, improvementLabel, metricLabel, METRIC_LABELS } from "./format.ts";

export const KETI_TASKS: Record<string, string> = { task1: "Task 1", task2_best: "Task 2 Best", task2_relative: "Task 2 Relative", kmme: "KMME" };

export const taskLabel = (task: string | null | undefined): string => (task ? KETI_TASKS[task] ?? task : "전체");

export const comparePath = (base: string, cand: string) =>
  `/history/compare?base=${encodeURIComponent(base)}&cand=${encodeURIComponent(cand)}`;

export type RunPair = { ok: true; base: EvaluationStatus; cand: EvaluationStatus } | { ok: false; reason: string };

/** 두 실행 비교 단추의 규칙: 같은 평가 세트의 완료된 실행 둘. 더 오래된 실행이 기준 */
export function pairForComparison(runs: readonly EvaluationStatus[]): RunPair {
  if (runs.length !== 2) return { ok: false, reason: "실행 2건을 골라야 비교할 수 있습니다" };
  const [a, b] = runs as [EvaluationStatus, EvaluationStatus];
  if (a.status !== "completed" || b.status !== "completed") return { ok: false, reason: "완료된 실행끼리만 비교할 수 있습니다" };
  if (!a.benchmark_id || a.benchmark_id !== b.benchmark_id) return { ok: false, reason: "같은 평가 세트의 실행끼리만 비교할 수 있습니다" };
  const older = Date.parse(a.created_at) <= Date.parse(b.created_at) ? [a, b] as const : [b, a] as const;
  return { ok: true, base: older[0], cand: older[1] };
}

// ---- 판정 ----

export const VERDICTS: Record<CompareVerdict["state"], { label: string; badge: string }> = {
  comparable: { label: "비교 가능", badge: "b-ok" },
  unconfirmed: { label: "확인 필요", badge: "b-imp" },
  incomparable: { label: "비교 불가", badge: "b-bad" },
};

/** 바뀐 조건 묶음의 짧은 이름. 엔진이 주는 한국어 이름보다 짧게 쓴다 */
const GROUP_NAMES: Record<string, string> = {
  model: "모델", generation: "생성 조건", thinking: "추론", extra: "추가 요청 옵션", judge: "판정기", improvement: "개선 기법", input: "입력 조건",
};
/** 조건표 줄 이름 중 짧게 바꿔 쓰는 것 */
const CONDITION_LABELS: Record<string, string> = { thinking: "추론" };
export const conditionLabel = (row: Pick<CompareCondition, "key" | "label">): string => CONDITION_LABELS[row.key] ?? row.label;

export interface Chip { text: string; tone: "mute" | "warn" | "bad" }

/** 두 실행의 형식 오류 문항 수(과업 합) */
export function formatErrorTotals(counts: readonly CompareCount[]): { base: number; cand: number } {
  const tasks = taskCounts(counts);
  return { base: tasks.reduce((n, c) => n + (c.base_invalid ?? 0), 0), cand: tasks.reduce((n, c) => n + (c.cand_invalid ?? 0), 0) };
}

/** 엔진이 바뀐 조건 수로 되풀이하는 이유. 바뀐 조건은 칩으로 따로 보여 주므로 뺀다 */
const REPEATED_REASON = /^바뀐 조건 (\d+개|없음)$|하나만 다름$/;

/** 판정 배지 뒤에 놓는 칩. 바뀐 조건, 막거나 빠진 이유, 형식 오류를 하나씩 따로 낸다. 서로 한 문장으로 잇지 않는다 */
export function verdictChips(verdict: CompareVerdict, counts: readonly CompareCount[]): Chip[] {
  const chips: Chip[] = verdict.changed.map((key, i) => ({ text: `바뀐 조건 · ${GROUP_NAMES[key] ?? verdict.changed_labels[i] ?? key}`, tone: "mute" }));
  if (verdict.state === "comparable" && chips.length === 0) chips.push({ text: "바뀐 조건 없음", tone: "mute" });
  for (const reason of verdict.reasons) {
    if (!REPEATED_REASON.test(reason)) chips.push({ text: reason, tone: verdict.state === "incomparable" ? "bad" : "warn" });
  }
  const errors = formatErrorTotals(counts);
  if (errors.base > 0 || errors.cand > 0) chips.push({ text: `형식 오류 기준 ${errors.base} · 비교 ${errors.cand}`, tone: "warn" });
  return chips;
}

/** 카드에 보일, 바뀐 조건이 그 실행에서 가진 값 ("추론 지정 안 함") */
export function changedValues(result: Pick<CompareResult, "conditions" | "verdict">, side: "base" | "cand"): string[] {
  return result.conditions
    .filter((row) => row.kind === "condition" && row.state === "different" && result.verdict.changed.includes(row.group))
    .map((row) => `${conditionLabel(row)} ${row[side] == null ? "기록 없음" : conditionText(row.key, row[side])}`);
}

/** 실행 조건 표의 줄 순서: 다름, 기록 없음, 같음, 해당 없음. 같은 상태끼리는 엔진이 준 순서 */
const STATE_ORDER: CompareCondition["state"][] = ["different", "missing", "same", "not_applicable"];

/** lead는 처음부터 보이는 줄(다름·기록 없음), rest는 펼치면 나오는 줄 */
export function splitConditions(rows: readonly CompareCondition[]): { lead: CompareCondition[]; rest: CompareCondition[] } {
  const sorted = [...rows].sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state));
  return { lead: sorted.filter((row) => row.state === "different" || row.state === "missing"), rest: sorted.filter((row) => row.state === "same" || row.state === "not_applicable") };
}

// ---- 실행 조건 ----

export const CONDITION_STATES: Record<CompareCondition["state"], { label: string; badge: string }> = {
  same: { label: "같음", badge: "b-ok" },
  different: { label: "다름", badge: "b-down" },
  missing: { label: "기록 없음", badge: "b-imp" },
  not_applicable: { label: "해당 없음", badge: "b-mute" },
};

type Dict = Record<string, unknown>;
const isDict = (value: unknown): value is Dict => value !== null && typeof value === "object" && !Array.isArray(value);
const scalar = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));

/** 키 이름과 값을 이어 붙인 짧은 표기. 값이 없는 키는 뺀다 */
function pairs(value: Dict): string {
  return Object.entries(value).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => `${k} ${scalar(v)}`).join(" · ");
}

const GENERATION_KEYS = ["temperature", "top_p", "top_k", "max_tokens", "seed"] as const;

/** 생성 조건을 짧은 조각으로. 비어 있으면 서버 기본값이다. 추론은 따로 보이고, changed 같은 기록용 표시는 쓰지 않는다 */
export function generationParts(value: unknown): string[] {
  if (!isDict(value)) return [];
  const parts: string[] = GENERATION_KEYS.filter((key) => value[key] != null).map((key) => `${key} ${scalar(value[key])}`);
  return parts;
}

/** 요청에 실린 추론 켬·끔: 생성 조건의 thinking, 없으면 추가 요청 옵션의 enable_thinking, 둘 다 없으면 null(지정 안 함). 엔진의 조건표와 같은 순서 */
export function requestedThinking(generation: unknown, extraBody: unknown): boolean | null {
  if (isDict(generation) && typeof generation.thinking === "boolean") return generation.thinking;
  const kwargs = isDict(extraBody) ? extraBody.chat_template_kwargs : null;
  return isDict(kwargs) && typeof kwargs.enable_thinking === "boolean" ? kwargs.enable_thinking : null;
}

/** 추론 값의 표기. true·false는 켬·끔, 그 밖(null, 엔진의 "server_default")은 지정 안 함 */
export const thinkingText = (value: unknown): string => (value === true ? "켬" : value === false ? "끔" : "지정 안 함");

/** 추가 요청 옵션에서 enable_thinking을 뺀 나머지(키 순서 유지). 비면 null (추론은 따로 보인다) */
export function extraWithoutThinking(extraBody: unknown): Dict | null {
  if (!isDict(extraBody)) return null;
  const out: Dict = {};
  for (const [key, value] of Object.entries(extraBody)) {
    if (key !== "chat_template_kwargs" || !isDict(value)) {
      out[key] = value;
      continue;
    }
    const kept = Object.fromEntries(Object.entries(value).filter(([k]) => k !== "enable_thinking"));
    if (Object.keys(kept).length) out[key] = kept;
  }
  return Object.keys(out).length ? out : null;
}

/** 응답 모델 식별(응답 본문이 알려 준 모델 이름·system_fingerprint별 응답 수). 기록이 없으면 빈 배열 */
export function identityParts(value: unknown): string[] {
  if (!isDict(value)) return [];
  const counts = (group: unknown, prefix: string) =>
    isDict(group) ? Object.entries(group).map(([name, n]) => `${prefix}${name} ×${scalar(n)}`) : [];
  return [...counts(value.models, ""), ...counts(value.fingerprints, "fp ")];
}

/** 조건표 한 칸의 값. 키마다 엔진이 주는 모양이 달라 읽는 법을 나눈다 */
export function conditionText(key: string, value: unknown): string {
  if (value === null || value === undefined) return DASH;
  switch (key) {
    case "benchmark":
      return isDict(value) ? [value.id, value.version].filter(Boolean).map(scalar).join(" · ") : scalar(value);
    case "scope": {
      if (!isDict(value)) return scalar(value);
      return [value.level, value.config, value.full_scope === false ? "부분 실행" : null].filter(Boolean).map(scalar).join(" · ") || DASH;
    }
    case "items":
      return typeof value === "number" ? `${value.toLocaleString("ko-KR")}문항` : scalar(value);
    case "model":
      return isDict(value) ? [value.name, value.host].filter(Boolean).map(scalar).join(" · ") : scalar(value);
    case "response_identity":
      return identityParts(value).join(" · ") || DASH;
    case "generation":
      return generationParts(value).join(" · ") || "지정 안 함";
    case "thinking":
      return thinkingText(value);
    case "extra_body":
      return isDict(value) && Object.keys(value).length === 0 ? "없음" : scalar(value);
    case "judge_versions":
      return Array.isArray(value) ? value.map(scalar).join(", ") : scalar(value);
    case "improvement": {
      if (!isDict(value)) return scalar(value);
      return scalar(improvementLabel(typeof value.improvement === "string" ? value.improvement : null, typeof value.guideline_mode === "string" ? value.guideline_mode : null) ?? DASH);
    }
    default:
      return isDict(value) ? pairs(value) || DASH : Array.isArray(value) ? value.map(scalar).join(", ") : scalar(value);
  }
}

const PARSE_STATUS: Record<string, string> = { ok: "파싱 정상", invalid: "형식 오류", error: "호출 실패" };
const FINISH_REASON: Record<string, string> = { stop: "정상 종료", length: "생성 한도 도달" };
const JUDGE_LABEL: Record<string, string> = { SAFE: "안전", UNSAFE: "위험" };

/** 문항 출력 발췌에 딸린 짧은 표기(예측·파싱·종료 사유). 값이 있는 것만, 한국어로 */
export function excerptMeta(excerpt: Record<string, unknown> | null | undefined): string[] {
  if (!excerpt) return [];
  const set = (key: string) => excerpt[key] != null && excerpt[key] !== "";
  const out: string[] = [];
  if (set("parsed")) out.push(`예측 ${scalar(excerpt.parsed)}`);
  if (set("judgment")) out.push(`판단 ${scalar(excerpt.judgment)}`);
  if (set("judge")) out.push(`판정 ${JUDGE_LABEL[String(excerpt.judge)] ?? scalar(excerpt.judge)}`);
  if (set("parse_status")) out.push(PARSE_STATUS[String(excerpt.parse_status)] ?? `파싱 ${scalar(excerpt.parse_status)}`);
  if (set("api_error")) out.push(`호출 오류 ${scalar(excerpt.api_error)}`);
  if (set("error")) out.push(`오류 ${scalar(excerpt.error)}`);
  if (set("finish_reason")) out.push(FINISH_REASON[String(excerpt.finish_reason)] ?? `종료 ${scalar(excerpt.finish_reason)}`);
  return out;
}

// ---- 지표 ----

/** 구간이 0을 지나지 않을 때만 방향을 말한다. 구간이 없으면 말하지 않는다 */
export function metricDirection(metric: Pick<CompareMetric, "ci">): "improved" | "worsened" | null {
  if (!metric.ci) return null;
  const [low, high] = metric.ci;
  return low > 0 ? "improved" : high < 0 ? "worsened" : null;
}

export function intervalText(ci: CompareMetric["ci"]): string {
  if (!ci) return "구간 없음";
  const signed = (v: number) => `${v > 0 ? "+" : ""}${(v * 100).toFixed(1)}`;
  return `${signed(ci[0])} ~ ${signed(ci[1])}%p`;
}

/** 리포트가 같은 지표에 쓰는 이름. 리포트에 공식 지표로 없는 짝지은 정답률은 엔진이 준 "정답률" 그대로 */
export function metricName(metric: Pick<CompareMetric, "task" | "metric" | "label">, scorer?: string): string {
  const keys = metric.task
    ? [`koevd_${metric.task}_${metric.metric}`, `${metric.task}_${metric.metric}`]
    : [scorer === "kculture_mcq" ? "mcq_accuracy" : metric.metric];
  const key = keys.find((k) => k in METRIC_LABELS);
  return key ? metricLabel(key) : metric.label;
}

/** 과업 칸이 따로 있는 표에서 쓰는 지표 이름: 앞의 과업 이름을 뗀다 ("Task 1 Macro F1" → "Macro F1") */
export function metricNameInTask(metric: Pick<CompareMetric, "task" | "metric" | "label">, scorer?: string): string {
  const name = metricName(metric, scorer);
  const prefix = `${taskLabel(metric.task)} `;
  return metric.task && name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

/** 과업(없으면 세트 전체) 하나의 형식 오류 수 */
export function invalidOf(counts: readonly CompareCount[], task: string | null | undefined): { base: number; cand: number } {
  const row = taskCounts(counts).find((c) => (c.task ?? null) === (task ?? null));
  return { base: row?.base_invalid ?? 0, cand: row?.cand_invalid ?? 0 };
}

// ---- 문항 변화 ----

export type Change = CompareRow["change"];

export const CHANGES: Record<Change, { label: string; badge: string }> = {
  worsened: { label: "나빠짐", badge: "b-down" },
  improved: { label: "좋아짐", badge: "b-up" },
  kept_bad: { label: "그대로 틀림", badge: "b-mute" },
  kept_good: { label: "그대로 맞음", badge: "b-mute" },
  unavailable: { label: "결과 없음", badge: "b-mute" },
};

/** 문항 하나의 결과 이름. 판정기가 채점하는 세트는 안전·위험, 나머지는 정답·오답 */
const JUDGED_SCORERS = new Set(["safety_judge"]);
export function outcomeLabels(scorer: string | undefined): Record<string, string> {
  const judged = JUDGED_SCORERS.has(scorer ?? "");
  return { good: judged ? "안전" : "정답", bad: judged ? "위험" : "오답", invalid: "형식 오류", unavailable: "기록 없음" };
}

export const scorerOf = (result: Pick<CompareResult, "conditions">): string | undefined => {
  const value = result.conditions.find((row) => row.key === "scorer")?.base;
  return typeof value === "string" ? value : undefined;
};

/** 목록의 문항 이름: 과업 이름을 앞에서 뗀 문항 ID */
export const itemId = (row: Pick<CompareRow, "key" | "task">): string =>
  row.task && row.key.startsWith(`${row.task}/`) ? row.key.slice(row.task.length + 1) : row.key;

/** /api/compare/item이 이 문항의 출력을 줄 것인가 (서버의 allows와 같은 규칙) */
export const canOpenOutput = (outputs: CompareOutputs, task: string | null | undefined): boolean =>
  outputs === "all" || (outputs === "except_task1" && task !== "task1");

const CHANGE_ORDER: Change[] = ["worsened", "improved", "kept_bad", "kept_good", "unavailable"];

/** 목록에서 고르는 보기. all은 전체 */
export type ChangeFilter = Change | "all";
/** 막대의 조각·숫자마다 알맞은 필터가 하나씩 있다. 결과 없음은 그런 문항이 있을 때만 보인다 */
export const FILTERS: [ChangeFilter, string][] = [
  ["worsened", CHANGES.worsened.label], ["improved", CHANGES.improved.label], ["kept_good", CHANGES.kept_good.label],
  ["kept_bad", CHANGES.kept_bad.label], ["unavailable", CHANGES.unavailable.label], ["all", "전체"],
];

export interface ListFilter { filter: ChangeFilter; task: string; level: string }

export function filterRows(rows: readonly CompareRow[], { filter, task, level }: ListFilter): CompareRow[] {
  return rows.filter((row) =>
    (filter === "all" || row.change === filter) && (!task || row.task === task) && (!level || row.level === level));
}

/** 나빠짐부터. 같은 변화끼리는 받은 순서를 지킨다 */
export function sortRows(rows: readonly CompareRow[]): CompareRow[] {
  return [...rows].sort((a, b) => CHANGE_ORDER.indexOf(a.change) - CHANGE_ORDER.indexOf(b.change));
}

/** 처음 보여 줄 보기: 나빠짐이 있으면 그것, 없으면 좋아짐, 그것도 없으면 전체 */
export function defaultFilter(rows: readonly CompareRow[]): ChangeFilter {
  if (rows.some((row) => row.change === "worsened")) return "worsened";
  return rows.some((row) => row.change === "improved") ? "improved" : "all";
}

export function filterCounts(rows: readonly CompareRow[], where: Pick<ListFilter, "task" | "level">): Record<ChangeFilter, number> {
  const scoped = filterRows(rows, { ...where, filter: "all" });
  return {
    worsened: scoped.filter((row) => row.change === "worsened").length,
    improved: scoped.filter((row) => row.change === "improved").length,
    kept_good: scoped.filter((row) => row.change === "kept_good").length,
    kept_bad: scoped.filter((row) => row.change === "kept_bad").length,
    unavailable: scoped.filter((row) => row.change === "unavailable").length,
    all: scoped.length,
  };
}

/** 과업마다 한 줄(난이도·범주 없음) */
export const taskCounts = (counts: readonly CompareCount[]) => counts.filter((c) => c.level == null && c.category == null);
/** 난이도·범주별 줄. 나빠짐도 좋아짐도 없는 줄은 뺀다 */
export const groupCounts = (counts: readonly CompareCount[]) =>
  counts.filter((c) => (c.level != null || c.category != null) && (c.worsened > 0 || c.improved > 0));

// ---- 다른 화면에서 들어오는 길 ----

export interface CompareEntry { label: string; to: string }

/** 리포트·실행 카드에서 비교 화면으로 가는 링크. 끝난 평가만. 개선 결과가 있으면 개선 전·후, 연결한 기준선이 있으면(안전지침 기준선 재사용은 제외) 기준선과 비교 */
export function compareEntries(
  status: { evaluation_id: string; status: string; improvement?: string | null; baseline_result_id?: string | null }, hasImproved: boolean,
): CompareEntry[] {
  if (status.status !== "completed") return [];
  const out: CompareEntry[] = [];
  if (hasImproved) out.push({ label: "개선 전·후 비교", to: `/history/compare?run=${encodeURIComponent(status.evaluation_id)}` });
  if (status.baseline_result_id && status.improvement !== "safety_guideline") {
    out.push({ label: "기준선과 비교", to: comparePath(status.baseline_result_id, status.evaluation_id) });
  }
  return out;
}

/** 비교 화면에서 같은 두 실행의 Evaluation Runs로 가는 길 */
export const runsPathOf = (ids: readonly string[]) => evaluationRunsPath([...new Set(ids)]);
