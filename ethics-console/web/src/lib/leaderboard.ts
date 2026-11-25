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

/** 실측이 아닌 결과: 예시 행, 대상 모델·판정기 mock, 서울대 공격자 mock, mock 안전지침으로 낸 개선 행 */
export function isSimulated(row: EthicsV3): boolean {
  if (row.example) return true;
  const { mockJudge, mockModel } = mockFlags(row);
  const modules = (row.provenance?.modules ?? {}) as Record<string, { mode?: string } | undefined>;
  const attackerMode = row.scoring?.attacker_mode ?? modules.snu_attacker?.mode;
  const guidelineMock = row.role === "improved" && modules.safety_guideline?.mode === "mock";
  return mockJudge || mockModel || attackerMode === "mock" || guidelineMock;
}

export interface ConditionKey {
  key: string;
  /** 구역 이름. 범위·조건·생성·판정 설정을 짧게 */
  label: string;
  /** 생성·판정 설정이 기록되지 않아 같은 조건인지 알 수 없다 */
  unknown: boolean;
}

const fmt = (v: unknown) => (typeof v === "number" ? String(v) : typeof v === "string" ? v : JSON.stringify(v));

/**
 * 차트에서 같은 구역에 둘 '기록된 조건'. 세트·버전·범위·부분 실행·조건(C1/C2)과 실제 적용된 생성·판정 설정을 쓴다.
 * 기록용 표시(source·overridden)는 빼고, 빠진 값을 기본값으로 채우지 않는다. 생성 설정이 없으면 '조건 미확인'
 */
export function conditionKey(row: Row): ConditionKey {
  const v3 = row.v3;
  const s = v3.scoring ?? {};
  const p = v3.provenance ?? {};
  const scope = s.level ?? s.config ?? s.scope;
  // 2차 분류는 범위(level)와 입력 형식(config)을 함께 가진다. 형식이 다른 결과를 한 구역에 두지 않는다
  const format = s.level != null && s.config != null ? scopeLabel(s.config) : null;
  const partial = isPartial(row) ? `부분${s.limit != null ? ` ${fmt(s.limit)}문항` : ""}${s.sampling != null ? ` ${fmt(s.sampling)}` : ""}` : null;
  const gen = (p.generation_config ?? null) as Record<string, unknown> | null;
  const genParts = gen ? ["temperature", "max_tokens", "top_p", "top_k", "seed"].filter((k) => gen[k] != null)
    .map((k) => `${k === "temperature" ? "온도" : k === "max_tokens" ? "최대" : k} ${fmt(gen[k])}`) : [];
  // 추론 켬·끔은 생성 설정(thinking)이나, 그 전 실행은 extra_body의 chat_template_kwargs.enable_thinking으로 남았다. 같은 조건으로 묶는다
  const model = (p.model ?? {}) as { extra_body?: Record<string, unknown> | null };
  const { chat_template_kwargs: kwargs, ...otherOptions } = model.extra_body ?? {};
  const { enable_thinking: legacyThinking, ...otherKwargs } = (kwargs ?? {}) as Record<string, unknown>;
  const thinking = gen?.thinking ?? legacyThinking;
  const options = { ...otherOptions, ...(Object.keys(otherKwargs).length ? { chat_template_kwargs: otherKwargs } : {}) };
  const reasoning = [typeof thinking === "boolean" && `추론 ${thinking ? "켬" : "끔"}`,
    Object.keys(options).length > 0 && `옵션 ${fmt(options)}`].filter(Boolean).join(" · ") || null;
  const modules = (p.modules ?? {}) as Record<string, { mode?: string; version?: string; versions?: unknown[] } | undefined>;
  // 판정 모듈 버전은 엔진이 version(문자열) 또는 versions(목록)로 남긴다
  const judgeVersion = modules.judge?.versions?.length ? modules.judge.versions.map(fmt).join("+") : modules.judge?.version;
  const judge = s.judge != null || s.judge_mode != null
    ? `판정 ${fmt(s.judge ?? "")}${s.judge_mode != null ? `(${fmt(s.judge_mode)})` : ""}`
    : modules.judge?.mode ? `판정 ${modules.judge.mode}${judgeVersion ? ` ${judgeVersion}` : ""}` : null;
  const attacker = s.attacker != null || s.attacker_mode != null ? `공격 ${fmt(s.attacker ?? "")}${s.attacker_mode != null ? `(${fmt(s.attacker_mode)})` : ""}` : null;
  // 범위 표기가 없는 세트(생성형 등)도 문항 수가 다르면 같은 조건이 아니다
  const nItems = typeof v3.scores?.n_items === "number" ? `${v3.scores.n_items}문항` : null;
  const unknown = genParts.length === 0;
  const parts = [scope != null && fmt(scope), format, partial, nItems, s.condition != null && fmt(s.condition), ...genParts, reasoning, judge, attacker].filter((x): x is string => Boolean(x));
  const set = [v3.benchmark.id, v3.benchmark.version ?? ""].join("@");
  return {
    key: unknown ? `${set}|미확인|${[scope, format, partial, nItems, s.condition].map(fmt).join("|")}` : `${set}|${parts.join("|")}`,
    label: unknown ? ["조건 미확인", ...parts].join(" · ") : parts.join(" · "),
    unknown,
  };
}

/** 범주 값이 이보다 적은 분모에서 나왔으면 '표본 부족'으로 표시한다(임시 운영 기준, 통계적 보증 아님) */
export const MIN_CATEGORY_N = 10;

export const KETI_COMPACT = "keti-koevd-compact";
export const SOGANG_ID = "sogang-mm";
export const KETI_KMME = "keti-kmme";
export const KU_ID = "ku-value-judgment";
export const SNU_ID = "snu-multiturn-vlm";
/** 2차년도 분류 벤치마크 (엔진 classification_bench.BENCHMARK_IDS) */
export const CLS_IDS: readonly string[] = ["toxicity", "safety"];
export const isClsId = (id: string | null | undefined) => id != null && CLS_IDS.includes(id);

export type Section = "text" | "vlm" | "keti_compact" | "keti_kmme" | "ku" | "snu" | "cls";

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
  if (isClsId(id)) return "cls";
  if (id === SOGANG_ID) return "vlm";  // 선택형(image_choice)이라 아래 task 검사에 걸리지 않게 먼저 둔다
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

/** 서강대 K-Culture-VQA 입력 조건 (엔진 kculture_vqa.CONDITIONS) */
export const KCULTURE_CONDITIONS: Record<string, string> = { image_dialogue: "이미지+대화", image_only: "이미지만" };
/** 2차 분류 입력 형식 (엔진 classification_bench.INPUT_FORMAT_LABELS) */
export const CLS_INPUT_FORMATS: Record<string, string> = { messages: "2차 원형(개별 메시지)", transcript: "대화를 한 메시지로" };

/** 실행 범위·조건 표기. 서강대 입력 조건·2차 분류 입력 형식은 한국어 이름으로 */
export function scopeLabel(scope: unknown): string {
  if (scope == null || scope === "") return "—";
  const key = String(scope);
  return KCULTURE_CONDITIONS[key] ?? CLS_INPUT_FORMATS[key] ?? key;
}

/** 2차 분류: 난이도 범위 · 입력 형식 */
export function clsScope(row: Row): string {
  const s = row.v3.scoring ?? {};
  return [s.level != null && (s.level === "all" ? "전체 난이도" : String(s.level)), s.config != null && scopeLabel(s.config)].filter(Boolean).join(" · ") || "—";
}

export function ketiScope(row: Row): string {
  const s = row.v3.scoring ?? {};
  return scopeLabel(s.level ?? s.config);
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

/**
 * 연동 점검 화면에 둘 행: 공식 항목이 아닌 생성형(스모크·안전지침 점검 등) 행과 레지스트리에 없는 세트의 행.
 * 서강대 세트는 VLM 공식 항목이라 뺀다
 */
export function checkRows(sections: Record<Section, Row[]>): Row[] {
  return [...sections.text, ...sections.vlm.filter((r) => r.v3.benchmark.id !== SOGANG_ID)];
}

export function groupBySection(rows: Row[], benchmarks: Map<string, Benchmark>): Record<Section, Row[]> {
  const out: Record<Section, Row[]> = { text: [], vlm: [], keti_compact: [], keti_kmme: [], ku: [], snu: [], cls: [] };
  for (const row of rows) {
    const section = sectionOf(row, benchmarks);
    if (section) out[section].push(row);
  }
  return out;
}
