// 증빙 내보내기: 선택지 이름, zip에 들어가는 파일 목록, 내려받기 질의. 무엇을 담는지는 엔진이, 누가 받을 수 있는지는 서버가 정하고 여기서는 계산하지 않는다
import type { EvidenceOptions, EvidenceScope, EvidenceScopeOption } from "../api/types.ts";

export const REQUIRED_PARTS = ["실행 조건·모델 식별", "점수·구간·분모", "세트 버전·파일 해시"] as const;

const SCOPE_BRIEFS: Record<EvidenceScope, string> = {
  internal: "모델 주소·요청자 포함",
  org: "모델 주소·요청자 제외",
  public: "집계만 · 문항·주소·요청자 제외",
};

export const scopeTitle = (scope: EvidenceScope, org: string | null): string =>
  scope === "internal" ? "내부 보관" : scope === "org" ? (org ? `기관 전달 · ${org}` : "기관 전달") : "공개용 집계";

/** 받을 수 없는 범위는 서버가 준 사유, 받을 수 있으면 담는 범위를 짧게 */
export const scopeNote = (option: EvidenceScopeOption): string => (option.allowed ? SCOPE_BRIEFS[option.scope] : option.reason ?? "받을 수 없음");

export const firstAllowed = (options: EvidenceOptions): EvidenceScope | null => options.scopes.find((s) => s.allowed)?.scope ?? null;

export type ComparisonKind = "within" | "baseline";

export interface ComparisonChoice {
  kind: ComparisonKind;
  label: string;
  /** 이 범위에 담을 수 있다 */
  enabled: boolean;
  /** compare_base로 보낼 실행 ID (기준선 비교) */
  base?: string;
}

/** 화면에 고정된 비교(Run Comparison)이거나, 실행에 딸린 비교를 고르는 경우(Report Detail) */
export type FixedComparison = { kind: "runs"; base: string } | { kind: "within" };

export function comparisonChoices(options: EvidenceOptions, scope: EvidenceScopeOption | undefined, fixed: FixedComparison | null | undefined): ComparisonChoice[] {
  if (fixed) {
    return fixed.kind === "within"
      ? [{ kind: "within", label: "개선 전·후", enabled: true }]
      : [{ kind: "baseline", label: `${fixed.base} 대비`, enabled: true, base: fixed.base }];
  }
  const choices: ComparisonChoice[] = [];
  if (options.comparisons.within) choices.push({ kind: "within", label: "개선 전·후", enabled: true });
  const baseline = options.comparisons.baseline;
  if (baseline) choices.push({ kind: "baseline", label: `기준선 ${baseline}`, enabled: scope?.baseline ?? false, base: baseline });
  return choices;
}

export interface Picked {
  scope: EvidenceScope;
  comparison: ComparisonChoice | null;
  items: boolean;
}

/** 엔진이 만드는 순서와 같다 (evidence.py build) */
export function evidenceFiles({ comparison, items }: Pick<Picked, "comparison" | "items">): string[] {
  return ["conditions.json", "scores.json", ...(comparison ? ["comparison.json"] : []), ...(items ? ["items.jsonl"] : []), "report.md", "REPRODUCE.md", "manifest.json"];
}

export function evidenceQuery({ scope, comparison, items }: Picked): URLSearchParams {
  const query = new URLSearchParams({ scope });
  if (comparison?.kind === "within") query.set("compare_within", "true");
  if (comparison?.base && comparison.kind === "baseline") query.set("compare_base", comparison.base);
  if (items) query.set("items", "true");
  return query;
}

export const itemsBlockedReason = (options: EvidenceOptions, scope: EvidenceScope): string | null =>
  !options.items_supported ? "이 평가 세트는 지원하지 않음" : scope === "public" ? "공개용에는 담지 않음" : null;
