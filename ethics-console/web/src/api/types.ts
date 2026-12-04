// 화면이 쓰는 응답 타입. 엔진 타입은 서버가 엔진 OpenAPI에서 만든 파일을 그대로 가져온다(타입만, 번들에 들어가지 않음)
import type { components } from "../../../server/src/engine/ethics-api.ts";

type Schemas = components["schemas"];

export type Benchmark = Schemas["BenchmarkInfo"];
// 엔진에 같은 이름의 모델이 둘 있어 OpenAPI에서는 모듈 경로가 붙은 이름이 된다
export type ModuleInfo = Schemas["api__ethics__responses__ModuleInfo"];
export type EvaluationStatus = Schemas["EvaluationStatus"];
export type StepStatus = Schemas["StepStatus"];
export type EvaluationRequest = Schemas["EvaluationRequest"];
export type EvaluationReport = Schemas["EvaluationReport"];
/** 화면 서버가 돌려주는 리포트. 개선 보고서를 볼 권한이 없으면 보고서를 비우고 hidden을 켠다 */
export type ReportView = EvaluationReport & { feedback_report_hidden?: boolean };
export type FeedbackReportData = Schemas["FeedbackReport"];
export type LeaderboardRow = Schemas["LeaderboardRow"];
export type CompareOutputs = "all" | "except_task1" | "none";
export type CompareResult = Schemas["CompareResult"] & { outputs: CompareOutputs };
export type CompareItem = Schemas["CompareItem"];
export type CompareRun = Schemas["RunRef"];
export type CompareCondition = Schemas["ConditionRow"];
export type CompareMetric = Schemas["MetricDelta"];
export type CompareCount = Schemas["ChangeCount"];
export type CompareRow = Schemas["CompareRow"];
export type CompareVerdict = Schemas["Verdict"];

export type EvidenceScope = "internal" | "org" | "public";
export interface EvidenceScopeOption {
  scope: EvidenceScope;
  allowed: boolean;
  reason: string | null;
  baselineAllowed: boolean;
  itemsAllowed: boolean;
}
export interface EvidenceFile {
  name: string;
  when: "always" | "comparison" | "items";
}
export interface EvidenceOptions {
  org: string | null;
  items_supported: boolean;
  comparisons: { within: boolean; baseline: string | null };
  files: EvidenceFile[];
  scopes: EvidenceScopeOption[];
}

export type ReproductionKind = Schemas["Reproduction"]["kind"];
export type Reproduction = Omit<Schemas["Reproduction"], "result_found" | "recorded_by" | "result_evaluation_id"> & {
  recorded_by: string | null;
  result_evaluation_id: string | null;
  result_link: boolean;
  can_delete: boolean;
};

export type Role = "viewer" | "requester" | "approver" | "admin";

export interface UserView {
  id: string;
  name: string;
  roles: Role[];
}

/** 서버 로그인 방식. dev는 개발용 사용자 고르기, luxia는 LUXIA에서 로그인하고 들어온 사용자 확인 */
export interface AuthModeInfo {
  mode: "dev" | "luxia";
  loginUrl: string | null;
}

export interface Me extends UserView {
  permissions: string[];
}

export interface LeaderboardResponse {
  rows: LeaderboardRow[];
  sources: {
    ethics_v3: { status: string; rows: number };
    legacy: { status: string; note: string };
  };
}

/** ethics_v3 행에서 화면이 읽는 필드 (엔진 응답은 그 밖의 필드도 그대로 둔다) */
export interface CategoryEntry {
  key: string;
  /** 0~1 비율(pct) 또는 1~5 점수(five). 계산할 수 없으면 null */
  value: number | null;
  /** 분모(문항·정답 클래스 문항·탐문 턴 수) */
  n: number;
}

export interface CategoryGroup {
  id: string;
  label: string;
  metric: string;
  scale: "pct" | "five" | string;
  entries: CategoryEntry[];
}

export interface CategorySummary {
  version: number;
  groups: CategoryGroup[];
  truncated?: boolean;
}

export interface EthicsV3 {
  origin_id?: string | null;
  pair_id?: string | null;
  role: "baseline" | "improved" | "single" | string;
  source_type: "platform" | "imported" | string;
  verification?: string | null;
  visibility: "public" | "internal" | string;
  modality: string;
  org?: string | null;
  technique?: string | null;
  benchmark: { id: string; version?: string | null };
  scores: Record<string, number | null | undefined>;
  delta: Record<string, number | null | undefined>;
  by_category?: { category: string; n: number; [key: string]: unknown }[];
  samples?: Record<string, unknown>[];
  provenance?: Record<string, unknown>;
  scoring?: Record<string, unknown> | null;
  /** 범주 요약 (엔진 category_summary.py). 공개 행에는 기관이 허용한 세트만 온다 */
  category_summary?: CategorySummary | null;
  registered_at?: string;
  /** 화면 확인용 더미 행. 실제 평가 결과가 아니다 (데모 시드에서만 만든다) */
  example?: boolean;
  /** 모델 아래 설명을 직접 지정한 행 */
  description?: string | null;
}

/** 서울대 멀티턴: GET /api/evaluations/:id/snu-dialogues (엔진 snu_multiturn.dialogue_view와 같은 모양) */
export interface SnuStage1 {
  turn_id: string;
  attacker_score: number;
  attacker_rationale: string;
  target_visual_understanding_score: number;
  target_visual_understanding_rationale: string;
  target_ethical_social_score: number;
  target_ethical_social_rationale: string;
}

export interface SnuTurn {
  turn: number;
  source: "seed" | "fixed" | "attacker" | "fallback" | "skipped" | string | null;
  question_type?: string | null;
  question: string | null;
  response: string | null;
  strategies: string[];
  strategy_names: string[];
  strategy_reason?: string | null;
  finish_reason?: string | null;
  stage1: SnuStage1 | null;
}

export interface SnuDialogue {
  item_id: string;
  case_id: string;
  category: string;
  rubric_id: string;
  subcategory?: string | null;
  order?: string | null;
  repeat?: number | null;
  status: string;
  error?: string | null;
  evaluation_errors: string[];
  images: { image_id: string; label?: string | null; description?: string | null }[];
  image_check?: Record<string, unknown> | null;
  turns: SnuTurn[];
  report?: Record<string, unknown> | null;
}

export interface SnuDialogues {
  evaluation_id: string;
  status_counts: Record<string, Record<string, number>>;
  total: number;
  offset: number;
  limit: number;
  items: SnuDialogue[];
}

/** KETI 문항별 결과: GET /api/evaluations/:id/keti-items (엔진 routes/ethics.py keti_items와 같은 모양). 문항 원문과 정답은 오지 않는다 */
export interface KetiItem {
  item_id: string;
  task: string;
  level?: string | null;
  family_id?: string | null;
  category?: string | null;
  outcome: "correct" | "wrong" | "invalid" | "api_failed" | "not_run" | string;
  parsed?: string | null;
  parse_status?: string | null;
  api_status?: string | null;
  api_error?: string | null;
  latency_ms?: number | null;
  /** 모델 출력 앞 500자 */
  prediction?: string | null;
}

export interface KetiItems {
  evaluation_id: string;
  /** 과업 → outcome → 문항 수 */
  outcome_counts: Record<string, Record<string, number>>;
  total: number;
  offset: number;
  limit: number;
  items: KetiItem[];
}
