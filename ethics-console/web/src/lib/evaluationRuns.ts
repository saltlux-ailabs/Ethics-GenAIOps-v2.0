/** 진행 중인 평가 상태. 주기 조회·진행 중 카드·삭제·공개 범위 변경 불가 판단이 같은 집합을 쓴다 (엔진 ACTIVE_STATES와 같다) */
const ACTIVE_STATUSES: ReadonlySet<string> = new Set(["queued", "running", "paused"]);
export const isActive = (status: string): boolean => ACTIVE_STATUSES.has(status);

export const EVALUATION_RUNS_PATH = "/history/runs";

export function evaluationRunsSearch(ids: readonly string[]): string {
  const params = new URLSearchParams();
  for (const id of ids) params.append("run", id);
  return ids.length ? `?${params}` : "";
}

export const evaluationRunsPath = (ids: readonly string[]) => EVALUATION_RUNS_PATH + evaluationRunsSearch(ids);
