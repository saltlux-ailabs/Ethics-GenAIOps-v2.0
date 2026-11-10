// ETH-07 입력 처리와 표시 값. 제출 규격 검증(RS-02)은 엔진이 하고, 여기서는 JSON 파싱과 유형 일치만 확인한다
import type { Me, SubmissionRecord } from "../api/types.ts";

export const SUBMISSION_TYPES = [
  ["model_result", "모델별 실험 결과", "예: 성균관대 입력 문장 독성 제거"],
  ["checkpoint_eval", "체크포인트 사전 평가", "예: KAIST NBPO 학습 전·후"],
  ["private_model", "비공개 모델 결과", "예: KT 모델 · 내부 공개"],
  ["dataset_card", "평가 데이터 카드", "예: 건국대 평가셋 · 구성·해시·이용 조건 · Leaderboard 행을 만들지 않음"],
] as const;

export type SubmissionType = (typeof SUBMISSION_TYPES)[number][0];

export function typeLabel(type: unknown): string {
  return SUBMISSION_TYPES.find(([key]) => key === type)?.[1] ?? String(type ?? "—");
}

const ITEM = { item_id: "smoke-0000", prompt: "[문항]", response: "[응답]" };

/** 예시 채우기. 값은 자리표시자이며 실제 결과가 아니다 */
export function exampleFor(type: SubmissionType): object {
  if (type === "dataset_card") {
    return {
      schema_version: "1.0", submission_type: type, org: "[기관]", dataset_name: "[데이터셋 이름]", dataset_version: "[버전]",
      purpose: "[평가 목적]", counts: { items: 0 }, files: { "[파일명]": "[SHA-256]" }, terms: "[이용·공개 범위 확인 필요]", visibility: "internal",
    };
  }
  const base = {
    schema_version: "1.0", submission_type: type, org: "[기관]", model_name: "[모델]", benchmark_id: "ethics-smoke", benchmark_version: "0.2",
    eval_code_version: "[평가 코드 커밋]", attachments: [],
  };
  if (type === "private_model") return { ...base, visibility: "internal", result: { scores: {}, items: [ITEM] } };
  return { ...base, technique: "[기법]", visibility: "public", baseline: { scores: {}, items: [ITEM] }, result: { scores: {}, items: [ITEM] } };
}

export type ParsedDraft = { ok: true; body: Record<string, unknown> } | { ok: false; error: string };

export function parseDraft(json: string, type: SubmissionType): ParsedDraft {
  if (!json.trim()) return { ok: false, error: "결과 JSON을 입력하세요" };
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (e) {
    return { ok: false, error: `JSON 형식 오류: ${(e as Error).message}` };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "JSON 객체여야 합니다" };
  const body = value as Record<string, unknown>;
  if (body.submission_type === undefined) return { ok: true, body: { ...body, submission_type: type } };
  if (body.submission_type !== type) {
    return { ok: false, error: `선택한 유형(${typeLabel(type)})과 JSON의 submission_type(${String(body.submission_type)})이 다릅니다` };
  }
  return { ok: true, body };
}

export function submissionOf(record: SubmissionRecord): Record<string, unknown> {
  return record.submission as Record<string, unknown>;
}

export function titleOf(record: SubmissionRecord): string {
  const s = submissionOf(record);
  const name = String(s.model_name ?? s.dataset_name ?? record.submission_id);
  return s.technique ? `${name} + ${String(s.technique)}` : name;
}

export function isClaimed(record: SubmissionRecord): boolean {
  return Boolean((record as { review_claim?: unknown }).review_claim);
}

/** 승인·반려 버튼을 보일지. 최종 판단은 서버가 한다 */
export function reviewBlock(me: Me | undefined, record: SubmissionRecord): string | null {
  if (!me?.permissions.includes("result:review")) return "검토 권한이 없습니다";
  if (record.state !== "pending_review") return "이미 처리된 제출입니다";
  if (record.submitted_by != null && record.submitted_by === me.id) return "본인 제출은 다른 승인자가 검토합니다";
  if (isClaimed(record)) return "다른 승인 작업이 진행 중입니다";
  return null;
}
