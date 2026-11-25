import type { EvidenceOptions, EvidenceScope, EvidenceScopeOption } from "../api/types.ts";

export const REQUIRED_PARTS = ["실행 조건·모델 식별", "점수·구간·분모", "세트 버전·파일 해시"] as const;

const SCOPE_BRIEFS: Record<EvidenceScope, string> = {
  internal: "모델 주소·요청자 포함",
  org: "모델 주소·요청자 제외",
  public: "집계만 · 문항·주소·요청자 제외",
};

export const scopeTitle = (scope: EvidenceScope, org: string | null): string =>
  scope === "internal" ? "내부 보관" : scope === "org" ? (org ? `기관 전달 · ${org}` : "기관 전달") : "공개용 집계";

export const scopeNote = (option: EvidenceScopeOption): string => (option.allowed ? SCOPE_BRIEFS[option.scope] : option.reason ?? "받을 수 없음");

export const firstAllowed = (options: EvidenceOptions): EvidenceScope | null => options.scopes.find((s) => s.allowed)?.scope ?? null;

export type ComparisonChoice =
  | { kind: "within"; label: string; enabled: boolean }
  | { kind: "baseline"; label: string; enabled: boolean; base: string };

export type ComparisonKind = ComparisonChoice["kind"];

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
  if (baseline) choices.push({ kind: "baseline", label: `기준선 ${baseline}`, enabled: scope?.baselineAllowed ?? false, base: baseline });
  return choices;
}

export interface Picked {
  scope: EvidenceScope;
  comparison: ComparisonChoice | null;
  items: boolean;
}

export function evidenceFiles(options: EvidenceOptions, { comparison, items }: Pick<Picked, "comparison" | "items">): string[] {
  const included = { always: true, comparison: comparison !== null, items };
  return options.files.filter((file) => included[file.when]).map((file) => file.name);
}

export function evidenceQuery({ scope, comparison, items }: Picked): URLSearchParams {
  const query = new URLSearchParams({ scope });
  if (comparison?.kind === "within") query.set("compare_within", "true");
  if (comparison?.kind === "baseline") query.set("compare_base", comparison.base);
  if (items) query.set("items", "true");
  return query;
}

const SCOPE_NAMES: Record<EvidenceScope, string> = { internal: "내부 보관", org: "기관 전달", public: "공개용" };

export const itemsBlockedReason = (options: EvidenceOptions, scope: EvidenceScope): string | null =>
  !options.items_supported ? "이 평가 세트는 지원하지 않음"
    : options.scopes.find((option) => option.scope === scope)?.itemsAllowed ? null : `${SCOPE_NAMES[scope]}에는 담지 않음`;
