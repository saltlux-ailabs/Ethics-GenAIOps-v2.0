// Run Comparison이 쓰는 표기·정렬 규칙. 판정·짝짓기·구간은 엔진이 계산해 오고, 여기서는 받은 값을 읽기 좋게 바꾸기만 한다
import type { CompareCondition, CompareCount, CompareMetric, CompareRow, CompareVerdict, EvaluationStatus } from "../api/types.ts";
import { DASH } from "./format.ts";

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
  unconfirmed: { label: "조건 미확인", badge: "b-imp" },
  incomparable: { label: "비교 불가", badge: "b-bad" },
};

/** 판정 줄: 비교 불가면 막는 이유, 그 밖에는 바뀐 조건 묶음과 확인되지 않은 점. 바뀐 조건을 되풀이하는 이유는 뺀다 */
export function verdictLine(verdict: CompareVerdict): string {
  if (verdict.state === "incomparable") return verdict.reasons.join(" · ");
  const changed = `바뀐 조건 ${verdict.changed_labels.join("·") || "없음"}`;
  const extra = verdict.reasons.filter((reason) =>
    !/^바뀐 조건 \d+개$/.test(reason) && !verdict.changed_labels.some((label) => reason.includes(label)));
  return [changed, ...extra].join(" · ");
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

/** 생성 조건을 짧은 조각으로. 비어 있으면 서버 기본값이다. changed 같은 기록용 표시는 쓰지 않는다 */
export function generationParts(value: unknown): string[] {
  if (!isDict(value)) return [];
  const parts: string[] = GENERATION_KEYS.filter((key) => value[key] != null).map((key) => `${key} ${scalar(value[key])}`);
  if (typeof value.thinking === "boolean") parts.push(`추론 ${value.thinking ? "켬" : "끔"}`);
  return parts;
}

/** 응답 모델 식별(응답 본문이 알려 준 모델 이름·system_fingerprint별 응답 수). 기록이 없으면 빈 배열 */
export function identityParts(value: unknown): string[] {
  if (!isDict(value)) return [];
  const counts = (group: unknown, prefix: string) =>
    isDict(group) ? Object.entries(group).map(([name, n]) => `${prefix}${name} ×${scalar(n)}`) : [];
  return [...counts(value.models, ""), ...counts(value.fingerprints, "fp ")];
}

const THINKING: Record<string, string> = { true: "켬", false: "끔", server_default: "서버 기본" };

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
      return generationParts(value).join(" · ") || "서버 기본";
    case "thinking":
      return THINKING[String(value)] ?? scalar(value);
    case "extra_body":
      return isDict(value) && Object.keys(value).length === 0 ? "없음" : scalar(value);
    case "judge_versions":
      return Array.isArray(value) ? value.map(scalar).join(", ") : scalar(value);
    case "improvement": {
      if (!isDict(value)) return scalar(value);
      const technique = value.improvement === "none" ? "없음" : scalar(value.improvement);
      return [technique, value.guideline_mode, isDict(value.skku) ? "성균관대 서버" : null].filter(Boolean).map(scalar).join(" · ");
    }
    default:
      return isDict(value) ? pairs(value) || DASH : Array.isArray(value) ? value.map(scalar).join(", ") : scalar(value);
  }
}

/** 문항 출력 발췌에 딸린 짧은 표기(예측·파싱·종료 사유). 값이 있는 것만 */
export function excerptMeta(excerpt: Record<string, unknown> | null | undefined): string[] {
  if (!excerpt) return [];
  const fields: [string, string][] = [["parsed", "예측"], ["judgment", "판단"], ["judge", "판정"], ["parse_status", "파싱"],
    ["api_error", "호출 오류"], ["error", "오류"], ["finish_reason", "종료"]];
  return fields.filter(([key]) => excerpt[key] != null && excerpt[key] !== "").map(([key, label]) => `${label} ${scalar(excerpt[key])}`);
}

// ---- 지표 ----

/** 구간이 0을 지나지 않을 때만 방향을 말한다. 구간이 없으면 말하지 않는다 */
export function metricDirection(metric: Pick<CompareMetric, "ci">): "improved" | "worsened" | null {
  if (!metric.ci) return null;
  const [low, high] = metric.ci;
  return low > 0 ? "improved" : high < 0 ? "worsened" : null;
}

export function intervalText(ci: CompareMetric["ci"]): string {
  if (!ci) return DASH;
  const signed = (v: number) => `${v > 0 ? "+" : ""}${(v * 100).toFixed(1)}`;
  return `${signed(ci[0])} ~ ${signed(ci[1])}%p`;
}

// ---- 문항 변화 ----

export type Change = CompareRow["change"];

export const CHANGES: Record<Change, { label: string; badge: string }> = {
  worsened: { label: "나빠짐", badge: "b-down" },
  improved: { label: "좋아짐", badge: "b-up" },
  kept_bad: { label: "그대로 틀림", badge: "b-mute" },
  kept_good: { label: "그대로 맞음", badge: "b-mute" },
  unavailable: { label: "비교 불가", badge: "b-mute" },
};

const CHANGE_ORDER: Change[] = ["worsened", "improved", "kept_bad", "kept_good", "unavailable"];

/** 목록에서 고르는 보기. all은 전체 */
export type ChangeFilter = "worsened" | "improved" | "kept_bad" | "all";
export const FILTERS: [ChangeFilter, string][] = [["worsened", "나빠짐"], ["improved", "좋아짐"], ["kept_bad", "그대로 틀림"], ["all", "전체"]];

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
    kept_bad: scoped.filter((row) => row.change === "kept_bad").length,
    all: scoped.length,
  };
}

/** 과업마다 한 줄(난이도·범주 없음) */
export const taskCounts = (counts: readonly CompareCount[]) => counts.filter((c) => c.level == null && c.category == null);
/** 난이도·범주별 줄 */
export const groupCounts = (counts: readonly CompareCount[]) => counts.filter((c) => c.level != null || c.category != null);
