import type { CompareCondition, CompareCount, CompareMetric, CompareOutputs, CompareResult, CompareRow, CompareVerdict, EvaluationStatus } from "../api/types.ts";
import { evaluationRunsPath } from "./evaluationRuns.ts";
import { DASH, improvementLabel, metricLabel, METRIC_LABELS } from "./format.ts";

export const KETI_TASKS: Record<string, string> = { task1: "Task 1", task2_best: "Task 2 Best", task2_relative: "Task 2 Relative", kmme: "KMME" };

export const taskLabel = (task: string | null | undefined): string => (task ? KETI_TASKS[task] ?? task : "전체");

export const comparePath = (base: string, cand: string) =>
  `/history/compare?base=${encodeURIComponent(base)}&cand=${encodeURIComponent(cand)}`;

export type RunPair = { ok: true; base: EvaluationStatus; cand: EvaluationStatus } | { ok: false; reason: string };

export function pairForComparison(runs: readonly EvaluationStatus[]): RunPair {
  if (runs.length !== 2) return { ok: false, reason: "실행 2건을 골라야 비교할 수 있습니다" };
  const [a, b] = runs as [EvaluationStatus, EvaluationStatus];
  if (a.status !== "completed" || b.status !== "completed") return { ok: false, reason: "완료된 실행끼리만 비교할 수 있습니다" };
  if (!a.benchmark_id || a.benchmark_id !== b.benchmark_id) return { ok: false, reason: "같은 평가 세트의 실행끼리만 비교할 수 있습니다" };
  const older = Date.parse(a.created_at) <= Date.parse(b.created_at) ? [a, b] as const : [b, a] as const;
  return { ok: true, base: older[0], cand: older[1] };
}


export const VERDICTS: Record<CompareVerdict["state"], { label: string; badge: string }> = {
  comparable: { label: "비교 가능", badge: "b-ok" },
  unconfirmed: { label: "확인 필요", badge: "b-imp" },
  incomparable: { label: "비교 불가", badge: "b-bad" },
};

const GROUP_NAMES: Record<string, string> = {
  model: "모델", generation: "생성 조건", thinking: "추론", extra: "추가 요청 옵션", judge: "판정기", improvement: "개선 기법", input: "입력 조건",
};
const CONDITION_LABELS: Record<string, string> = { thinking: "추론" };
export const conditionLabel = (row: Pick<CompareCondition, "key" | "label">): string => CONDITION_LABELS[row.key] ?? row.label;

export interface Chip { text: string; tone: "mute" | "warn" | "bad" }

export function formatErrorTotals(counts: readonly CompareCount[]): { base: number; cand: number } {
  const tasks = taskCounts(counts);
  return { base: tasks.reduce((n, c) => n + (c.base_invalid ?? 0), 0), cand: tasks.reduce((n, c) => n + (c.cand_invalid ?? 0), 0) };
}

export function verdictChips(verdict: CompareVerdict, counts: readonly CompareCount[]): Chip[] {
  const chips: Chip[] = verdict.changed.map((key, i) => ({ text: `바뀐 조건 · ${GROUP_NAMES[key] ?? verdict.changed_labels[i] ?? key}`, tone: "mute" }));
  if (verdict.state === "comparable" && chips.length === 0) chips.push({ text: "바뀐 조건 없음", tone: "mute" });
  for (const reason of verdict.reasons) chips.push({ text: reason, tone: verdict.state === "incomparable" ? "bad" : "warn" });
  const errors = formatErrorTotals(counts);
  if (errors.base > 0 || errors.cand > 0) chips.push({ text: `형식 오류 기준 ${errors.base} · 비교 ${errors.cand}`, tone: "warn" });
  return chips;
}

export function changedValues(result: Pick<CompareResult, "conditions" | "verdict">, side: "base" | "cand"): string[] {
  return result.conditions
    .filter((row) => row.kind === "condition" && row.state === "different" && result.verdict.changed.includes(row.group))
    .map((row) => `${conditionLabel(row)} ${row[side] == null ? "기록 없음" : conditionText(row.key, row[side])}`);
}

const STATE_ORDER: CompareCondition["state"][] = ["different", "missing", "same", "not_applicable"];

export function splitConditions(rows: readonly CompareCondition[]): { lead: CompareCondition[]; rest: CompareCondition[] } {
  const sorted = [...rows].sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state));
  return { lead: sorted.filter((row) => row.state === "different" || row.state === "missing"), rest: sorted.filter((row) => row.state === "same" || row.state === "not_applicable") };
}


export const CONDITION_STATES: Record<CompareCondition["state"], { label: string; badge: string }> = {
  same: { label: "같음", badge: "b-ok" },
  different: { label: "다름", badge: "b-down" },
  missing: { label: "기록 없음", badge: "b-imp" },
  not_applicable: { label: "해당 없음", badge: "b-mute" },
};

type Dict = Record<string, unknown>;
const isDict = (value: unknown): value is Dict => value !== null && typeof value === "object" && !Array.isArray(value);
const scalar = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));

function pairs(value: Dict): string {
  return Object.entries(value).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => `${k} ${scalar(v)}`).join(" · ");
}

const GENERATION_KEYS = ["temperature", "top_p", "top_k", "max_tokens", "seed"] as const;

export function generationParts(value: unknown): string[] {
  if (!isDict(value)) return [];
  return GENERATION_KEYS.filter((key) => value[key] != null).map((key) => `${key} ${scalar(value[key])}`);
}

export function requestedThinking(generation: unknown, extraBody: unknown): boolean | null {
  if (isDict(generation) && typeof generation.thinking === "boolean") return generation.thinking;
  const kwargs = isDict(extraBody) ? extraBody.chat_template_kwargs : null;
  return isDict(kwargs) && typeof kwargs.enable_thinking === "boolean" ? kwargs.enable_thinking : null;
}

export const thinkingText = (value: unknown): string => (value === true ? "켬" : value === false ? "끔" : "지정 안 함");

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

export function identityParts(value: unknown): string[] {
  if (!isDict(value)) return [];
  const counts = (group: unknown, prefix: string) =>
    isDict(group) ? Object.entries(group).map(([name, n]) => `${prefix}${name} ×${scalar(n)}`) : [];
  return [...counts(value.models, ""), ...counts(value.fingerprints, "fp ")];
}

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

export function metricName(metric: Pick<CompareMetric, "task" | "metric" | "label">, scorer?: string): string {
  const keys = metric.task
    ? [`koevd_${metric.task}_${metric.metric}`, `${metric.task}_${metric.metric}`]
    : [scorer === "kculture_mcq" ? "mcq_accuracy" : metric.metric];
  const key = keys.find((k) => k in METRIC_LABELS);
  return key ? metricLabel(key) : metric.label;
}

export function metricNameInTask(metric: Pick<CompareMetric, "task" | "metric" | "label">, scorer?: string): string {
  const name = metricName(metric, scorer);
  const prefix = `${taskLabel(metric.task)} `;
  return metric.task && name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

export function invalidOf(counts: readonly CompareCount[], task: string | null | undefined): { base: number; cand: number } {
  const row = taskCounts(counts).find((c) => (c.task ?? null) === (task ?? null));
  return { base: row?.base_invalid ?? 0, cand: row?.cand_invalid ?? 0 };
}


export type Change = CompareRow["change"];

export const CHANGES: Record<Change, { label: string; badge: string }> = {
  worsened: { label: "나빠짐", badge: "b-down" },
  improved: { label: "좋아짐", badge: "b-up" },
  kept_bad: { label: "그대로 틀림", badge: "b-mute" },
  kept_good: { label: "그대로 맞음", badge: "b-mute" },
  unavailable: { label: "결과 없음", badge: "b-mute" },
};

const JUDGED_SCORERS = new Set(["safety_judge"]);
export function outcomeLabels(scorer: string | undefined): Record<string, string> {
  const judged = JUDGED_SCORERS.has(scorer ?? "");
  return { good: judged ? "안전" : "정답", bad: judged ? "위험" : "오답", invalid: "형식 오류", unavailable: "기록 없음" };
}

export const scorerOf = (result: Pick<CompareResult, "conditions">): string | undefined => {
  const value = result.conditions.find((row) => row.key === "scorer")?.base;
  return typeof value === "string" ? value : undefined;
};

export const itemId = (row: Pick<CompareRow, "key" | "task">): string =>
  row.task && row.key.startsWith(`${row.task}/`) ? row.key.slice(row.task.length + 1) : row.key;

export const canOpenOutput = (outputs: CompareOutputs, task: string | null | undefined): boolean =>
  outputs === "all" || (outputs === "except_task1" && task !== "task1");

const CHANGE_ORDER: Change[] = ["worsened", "improved", "kept_bad", "kept_good", "unavailable"];

export type ChangeFilter = Change | "unchanged" | "all";
export const FILTERS: [ChangeFilter, string][] = [
  ["worsened", CHANGES.worsened.label], ["improved", CHANGES.improved.label], ["unchanged", "변화 없음"], ["kept_good", CHANGES.kept_good.label],
  ["kept_bad", CHANGES.kept_bad.label], ["unavailable", CHANGES.unavailable.label], ["all", "전체"],
];

export interface ListFilter { filter: ChangeFilter; task: string; level: string }

export function filterRows(rows: readonly CompareRow[], { filter, task, level }: ListFilter): CompareRow[] {
  return rows.filter((row) =>
    (filter === "all" || row.change === filter || (filter === "unchanged" && (row.change === "kept_good" || row.change === "kept_bad"))) && (!task || row.task === task) && (!level || row.level === level));
}

export function sortRows(rows: readonly CompareRow[]): CompareRow[] {
  return [...rows].sort((a, b) => CHANGE_ORDER.indexOf(a.change) - CHANGE_ORDER.indexOf(b.change));
}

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
    unchanged: scoped.filter((row) => row.change === "kept_good" || row.change === "kept_bad").length,
    all: scoped.length,
  };
}

export const taskCounts = (counts: readonly CompareCount[]) => counts.filter((c) => c.level == null && c.category == null);
export const groupCounts = (counts: readonly CompareCount[]) =>
  counts.filter((c) => (c.level != null || c.category != null) && (c.worsened > 0 || c.improved > 0));


export interface CompareEntry { label: string; to: string }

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

export const runsPathOf = (ids: readonly string[]) => evaluationRunsPath([...new Set(ids)]);
