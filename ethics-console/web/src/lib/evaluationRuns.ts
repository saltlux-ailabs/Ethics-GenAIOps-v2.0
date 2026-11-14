export const EVALUATION_RUNS_PATH = "/history/runs";

export function evaluationRunsSearch(ids: readonly string[]): string {
  const params = new URLSearchParams();
  for (const id of ids) params.append("run", id);
  return ids.length ? `?${params}` : "";
}

export const evaluationRunsPath = (ids: readonly string[]) => EVALUATION_RUNS_PATH + evaluationRunsSearch(ids);
