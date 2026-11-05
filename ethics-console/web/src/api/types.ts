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
export type LeaderboardRow = Schemas["LeaderboardRow"];
export type SubmissionRecord = Schemas["SubmissionRecord"];
export type ValidationReport = Schemas["ValidationReport"];

export type Role = "viewer" | "requester" | "approver" | "admin";

export interface UserView {
  id: string;
  name: string;
  roles: Role[];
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
  registered_at?: string;
  /** 화면 확인용 더미 행. 실제 평가 결과가 아니다 (데모 시드에서만 만든다) */
  example?: boolean;
  /** 모델 아래 설명을 직접 지정한 행 */
  description?: string | null;
}
