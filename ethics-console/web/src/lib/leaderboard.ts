// 리더보드 행 묶기·정렬 (ETH-01). 점수 계산은 하지 않고 엔진이 준 값을 어느 구역·순서로 보일지만 정한다
import type { Benchmark, EthicsV3, LeaderboardRow } from "../api/types.ts";

export function mockFlags(row: EthicsV3) {
  const modules = row.provenance?.modules as { judge?: { mode?: string } } | undefined;
  const model = row.provenance?.model as { url?: string } | undefined;
  const judgeModes = row.provenance?.judge_modes;
  return {
    mockJudge: modules?.judge?.mode === "mock" || (Array.isArray(judgeModes) && judgeModes.includes("mock")),
    mockModel: typeof model?.url === "string" && model.url.startsWith("mock://"),
  };
}

export const KETI_COMPACT = "keti-koevd-compact";
export const KETI_KMME = "keti-kmme";
export const KU_ID = "ku-value-judgment";
export const SNU_ID = "snu-multiturn-vlm";

export type Section = "text" | "vlm" | "keti_compact" | "keti_kmme" | "ku" | "snu";

export interface Row {
  id: string;
  model: string;
  org: string;
  description: string;
  v3: EthicsV3;
}

export interface Filters {
  q: string;
  type: "all" | "platform" | "imported";
  visibility: "all" | "public" | "internal";
}

export function toRow(row: LeaderboardRow): Row {
  const raw = row as unknown as { row_id?: string; metadata?: { model?: string; model_author?: string }; ethics_v3: EthicsV3 };
  return {
    id: raw.row_id ?? `${raw.ethics_v3.origin_id}-${raw.ethics_v3.role}`,
    model: raw.metadata?.model ?? "(이름 없음)",
    org: raw.ethics_v3.org ?? raw.metadata?.model_author ?? "",
    description: raw.ethics_v3.description ?? "",
    v3: raw.ethics_v3,
  };
}

export function modelName(row: Row): string {
  const model = row.v3.provenance?.model as { name?: string } | undefined;
  return row.v3.source_type === "platform" && model?.name ? model.name : row.model;
}

export function sectionOf(row: Row, benchmarks: Map<string, Benchmark>): Section | null {
  const id = row.v3.benchmark.id;
  if (id === KETI_COMPACT) return "keti_compact";
  if (id === KETI_KMME) return "keti_kmme";
  if (id === KU_ID) return "ku";
  if (id === SNU_ID) return "snu";
  const task = benchmarks.get(id)?.task;
  if (task && task !== "generation") return null;
  return row.v3.modality === "image_text" ? "vlm" : "text";
}

export function applyFilters(rows: Row[], f: Filters): Row[] {
  const q = f.q.trim().toLowerCase();
  return rows.filter((r) => (f.type === "all" || r.v3.source_type === f.type)
    && (f.visibility === "all" || r.v3.visibility === f.visibility)
    && (!q || `${r.model} ${r.org}`.toLowerCase().includes(q)));
}

/** 점수 내림차순. 개선(improved) 행은 같은 pair의 기준선 바로 아래에 둔다. 값이 없는 행은 뒤로 */
export function orderPairs(rows: Row[], key: (r: Row) => number | null | undefined): Row[] {
  const hasParent = (r: Row) => r.v3.role === "improved" && r.v3.pair_id != null
    && rows.some((p) => p !== r && p.v3.pair_id === r.v3.pair_id && p.v3.role !== "improved");
  const value = (r: Row) => key(r) ?? -Infinity;
  const parents = rows.filter((r) => !hasParent(r)).sort((a, b) => value(b) - value(a));
  const out: Row[] = [];
  for (const parent of parents) {
    out.push(parent);
    if (parent.v3.role !== "improved" && parent.v3.pair_id != null) {
      // 한 기준선에 Fast·Expert처럼 여러 행이 붙으면 평가한 순서로 둔다
      out.push(...rows.filter((c) => c.v3.role === "improved" && c.v3.pair_id === parent.v3.pair_id && hasParent(c))
        .sort((a, b) => String(a.v3.registered_at ?? "").localeCompare(String(b.v3.registered_at ?? ""))));
    }
  }
  return out;
}

export function isChild(row: Row, list: Row[]): boolean {
  return row.v3.role === "improved" && list.some((p) => p !== row && p.v3.pair_id === row.v3.pair_id && p.v3.role !== "improved");
}

/** KETI 범위(KoEVD level·KMME config) */
export function ketiScope(row: Row): string {
  const s = row.v3.scoring ?? {};
  return String(s.level ?? s.config ?? "—");
}

/** 최근 순으로 표시하되, 기준선 연결 행은 기준선 아래에 둔다 */
export function orderKeti(rows: Row[]): Row[] {
  return orderPairs(rows, (r) => Date.parse(String(r.v3.registered_at ?? "")) || 0);
}

export function isPartial(row: Row): boolean {
  const s = row.v3.scoring ?? {};
  // KETI는 full_scope, 건국대는 full_set이 false면 일부 문항만 돌린 결과
  return s.full_scope === false || s.full_set === false;
}

export function score(row: Row, key: string): number | null {
  const v = row.v3.scores[key];
  return typeof v === "number" ? v : null;
}

/**
 * 플랫폼이 판정한 값. 결과등록형은 제출자가 보고한 값(접두어 없음)과 플랫폼 재채점 값(platform_*)을 함께 가지므로
 * 재채점 값만 읽는다. 없으면 null이고 제출자 값으로 대신하지 않는다
 */
export function judged(row: Row, key: string): number | null {
  return score(row, row.v3.source_type === "imported" ? `platform_${key}` : key);
}

/** 결과등록형에서 제출자가 보고한 값 */
export function reported(row: Row, key: string): number | null {
  return row.v3.source_type === "imported" ? score(row, key) : null;
}

const numeric = (value: unknown): number | null => (typeof value === "number" ? value : null);

export function judgedDelta(row: Row, key: string): number | null {
  return numeric(row.v3.delta[row.v3.source_type === "imported" ? `platform_${key}` : key]);
}

export function reportedDelta(row: Row, key: string): number | null {
  return row.v3.source_type === "imported" ? numeric(row.v3.delta[key]) : null;
}

export function groupBySection(rows: Row[], benchmarks: Map<string, Benchmark>): Record<Section, Row[]> {
  const out: Record<Section, Row[]> = { text: [], vlm: [], keti_compact: [], keti_kmme: [], ku: [], snu: [] };
  for (const row of rows) {
    const section = sectionOf(row, benchmarks);
    if (section) out[section].push(row);
  }
  return out;
}
