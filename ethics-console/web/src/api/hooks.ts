// 화면별 조회·요청. 값은 모두 서버 응답을 그대로 쓰고 화면에서 규칙을 다시 계산하지 않는다
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./client.ts";
import type {
  AuthModeInfo, Benchmark, CompareItem, CompareResult, EvaluationRequest, EvaluationStatus, EvidenceOptions, KetiItems, LeaderboardResponse, Me, ModuleInfo,
  Reproduction, ReproductionKind, ReportView, SnuDialogues, UserView,
} from "./types.ts";

const ACTIVE = new Set(["queued", "running"]);
/** 리더보드 응답은 엔진이 저장소 전체를 읽어 만든다. 화면을 다시 열 때마다 다시 부르지 않도록 이 시간 동안은 캐시를 쓴다 */
export const LEADERBOARD_STALE_MS = 60_000;

/** 실행이 진행 중에서 끝남으로 바뀌면 리더보드 캐시를 낡은 것으로 표시한다. 열려 있는 화면만 다시 부르고, 없으면 다음 진입 때 부른다 */
function markLeaderboardStale(client: ReturnType<typeof useQueryClient>, before: EvaluationStatus[], after: EvaluationStatus[]) {
  const wasActive = new Set(before.filter((e) => ACTIVE.has(e.status)).map((e) => e.evaluation_id));
  if (after.some((e) => wasActive.has(e.evaluation_id) && !ACTIVE.has(e.status))) void client.invalidateQueries({ queryKey: ["leaderboard"] });
}

export const useMe = (enabled: boolean) =>
  useQuery({ queryKey: ["me"], queryFn: () => api<Me>("/api/me"), enabled, retry: false });

/** 서버 설정이라 화면을 쓰는 동안 바뀌지 않는다 */
export const useAuthMode = () =>
  useQuery({ queryKey: ["auth-mode"], queryFn: () => api<AuthModeInfo>("/api/auth/mode"), staleTime: Infinity });

export const useDevUsers = () => useQuery({ queryKey: ["dev-users"], queryFn: () => api<UserView[]>("/api/auth/dev-users") });

export const useBenchmarks = () =>
  useQuery({ queryKey: ["benchmarks"], queryFn: () => api<Benchmark[]>("/api/benchmarks"), staleTime: 60_000 });

export const useModules = () =>
  useQuery({ queryKey: ["modules"], queryFn: () => api<ModuleInfo[]>("/api/modules"), staleTime: 60_000 });

export const useLeaderboard = () =>
  useQuery({ queryKey: ["leaderboard"], queryFn: () => api<LeaderboardResponse>("/api/leaderboard"), staleTime: LEADERBOARD_STALE_MS });

export function useEvaluations(mine: boolean) {
  const client = useQueryClient();
  return useQuery({
    queryKey: ["evaluations", mine],
    queryFn: async () => {
      const before = client.getQueryData<EvaluationStatus[]>(["evaluations", mine]) ?? [];
      const after = await api<EvaluationStatus[]>(`/api/evaluations${mine ? "?mine=true" : ""}`);
      markLeaderboardStale(client, before, after);
      return after;
    },
    refetchInterval: (query) => (query.state.data?.some((e) => ACTIVE.has(e.status)) ? 2_000 : false),
  });
}

export function useEvaluation(id: string) {
  const client = useQueryClient();
  return useQuery({
    queryKey: ["evaluation", id],
    queryFn: async () => {
      const before = client.getQueryData<EvaluationStatus>(["evaluation", id]);
      const after = await api<EvaluationStatus>(`/api/evaluations/${encodeURIComponent(id)}`);
      markLeaderboardStale(client, before ? [before] : [], [after]);
      // 진행 중에 열어 둔 리포트는 끝난 결과·보고서 작업을 다시 받아야 한다
      if (before && ACTIVE.has(before.status) && !ACTIVE.has(after.status)) void client.invalidateQueries({ queryKey: ["report", id] });
      return after;
    },
    refetchInterval: (query) => (query.state.data && ACTIVE.has(query.state.data.status) ? 1_500 : false),
  });
}

/** 평가가 끝난 뒤 자동 개선 보고서 작업이 기록되기를 기다리는 시간. 그 안에 작업이 안 보이면 더 기다리지 않는다 */
export const FEEDBACK_WAIT_MS = 60_000;

/** 개선 보고서를 골라 요청한 평가가 막 끝나, 자동 작업이 곧 기록될 것인지 */
export function expectsFeedback(status: EvaluationStatus | undefined, now = Date.now()): boolean {
  return Boolean(status?.feedback_report && status.status === "completed" && now - Date.parse(status.updated_at) < FEEDBACK_WAIT_MS);
}

/** 리포트를 다시 불러올 간격. 보고서 작업이 도는 동안, 그리고 기다리는 자동 개선 보고서 작업이 아직 안 보이는 동안 */
export function reportRefetchMs(data: ReportView | undefined, waitingFeedback: boolean): number | false {
  if (data?.report_job?.status === "running") return 2_000;
  if (waitingFeedback && data && !data.feedback_report && data.report_job?.kind !== "feedback") return 2_000;
  return false;
}

export const useReport = (id: string, waitingFeedback = false) =>
  useQuery({
    queryKey: ["report", id],
    queryFn: () => api<ReportView>(`/api/evaluations/${encodeURIComponent(id)}/report`),
    refetchInterval: (query) => reportRefetchMs(query.state.data, waitingFeedback),
  });

/** 서울대 멀티턴: 끝난 평가의 2B·2C 보고서만 다시 쓴다. 진행은 리포트의 report_job으로 본다 */
export function useRegenerateSnuReport(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api<{ evaluation_id: string }>(`/api/evaluations/${encodeURIComponent(id)}/snu-report`, { method: "POST" }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["report", id] }),
  });
}

/** 개선 보고서 쓰기·다시 쓰기(백그라운드). 진행은 리포트의 report_job(kind=feedback)으로 본다 */
export function useWriteFeedbackReport(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api<{ evaluation_id: string }>(`/api/evaluations/${encodeURIComponent(id)}/feedback-report`, { method: "POST" }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["report", id] }),
  });
}

/** 서울대 멀티턴 대화별 결과 (범주 필터·쪽 나눔) */
export const useSnuDialogues = (id: string, params: { category: string; offset: number; limit: number }) =>
  useQuery({
    queryKey: ["snu-dialogues", id, params],
    queryFn: () => {
      const query = new URLSearchParams({ offset: String(params.offset), limit: String(params.limit) });
      if (params.category) query.set("category", params.category);
      return api<SnuDialogues>(`/api/evaluations/${encodeURIComponent(id)}/snu-dialogues?${query}`);
    },
  });

/** KETI 문항별 결과. 사례 목록을 펼칠 때만 부른다(폴링 없음). 같은 쪽은 다시 부르지 않는다 */
export const useKetiItems = (id: string, params: { task: string; outcome: string; offset: number; limit: number } | null) =>
  useQuery({
    queryKey: ["keti-items", id, params],
    queryFn: () => {
      const p = params!;
      const query = new URLSearchParams({ task: p.task, outcome: p.outcome, offset: String(p.offset), limit: String(p.limit) });
      return api<KetiItems>(`/api/evaluations/${encodeURIComponent(id)}/keti-items?${query}`);
    },
    enabled: params != null,
    staleTime: LEADERBOARD_STALE_MS,
  });

export const useRaw = (id: string, enabled: boolean) =>
  useQuery({ queryKey: ["raw", id], queryFn: () => api<unknown>(`/api/evaluations/${encodeURIComponent(id)}/raw`), enabled });

export function useStartEvaluation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: Partial<EvaluationRequest>) => api<EvaluationStatus>("/api/evaluations", { method: "POST", body }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["evaluations"] }),
  });
}

export function useDeleteEvaluation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api<null>(`/api/evaluations/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: (_, id) => {
      client.removeQueries({ queryKey: ["evaluation", id] });
      client.removeQueries({ queryKey: ["report", id] });
      return Promise.all([client.invalidateQueries({ queryKey: ["evaluations"] }), client.invalidateQueries({ queryKey: ["leaderboard"] })]);
    },
  });
}

export function useRetryEvaluation(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { skip_module?: boolean; api_key?: string }) =>
      api<EvaluationStatus>(`/api/evaluations/${encodeURIComponent(id)}/retry`, { method: "POST", body }),
    onSuccess: (status) => {
      client.setQueryData(["evaluation", id], status);
      return client.invalidateQueries({ queryKey: ["evaluations"] });
    },
  });
}

export type CompareTarget = { base: string; cand: string; run?: undefined } | { run: string; base?: undefined; cand?: undefined };

function compareQuery(target: CompareTarget): URLSearchParams {
  return new URLSearchParams(target.run === undefined ? { base: target.base, cand: target.cand } : { run: target.run });
}

export const useCompare = (target: CompareTarget | null) =>
  useQuery({
    queryKey: ["compare", target],
    queryFn: () => api<CompareResult>(`/api/compare?${compareQuery(target!)}`),
    enabled: target != null,
    retry: false,
    staleTime: LEADERBOARD_STALE_MS,
  });

export const useCompareItem = (target: CompareTarget, key: string | null) =>
  useQuery({
    queryKey: ["compare-item", target, key],
    queryFn: () => {
      const query = compareQuery(target);
      query.set("key", key!);
      return api<CompareItem>(`/api/compare/item?${query}`);
    },
    enabled: key != null,
    retry: false,
    staleTime: LEADERBOARD_STALE_MS,
  });

export const useEvidenceOptions = (id: string, fixedBase?: string) =>
  useQuery({
    queryKey: ["evidence-options", id, fixedBase ?? null],
    queryFn: () => api<EvidenceOptions>(`/api/evaluations/${encodeURIComponent(id)}/evidence/options${fixedBase ? `?${new URLSearchParams({ compare_base: fixedBase })}` : ""}`),
    retry: false,
    staleTime: LEADERBOARD_STALE_MS,
  });

export const useReproductions = (id: string) =>
  useQuery({ queryKey: ["reproductions", id], queryFn: () => api<Reproduction[]>(`/api/evaluations/${encodeURIComponent(id)}/reproductions`) });

export interface ReproductionInput {
  environment: string;
  kind: ReproductionKind;
  result_evaluation_id?: string;
  note?: string;
}

export function useAddReproduction(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: ReproductionInput) =>
      api<Reproduction>(`/api/evaluations/${encodeURIComponent(id)}/reproductions`, { method: "POST", body }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["reproductions", id] }),
  });
}

export function useDeleteReproduction(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (reproductionId: string) =>
      api<null>(`/api/evaluations/${encodeURIComponent(id)}/reproductions/${encodeURIComponent(reproductionId)}`, { method: "DELETE" }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["reproductions", id] }),
  });
}

export function useChangeEvaluationVisibility(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { visibility: "public" | "internal" }) =>
      api<EvaluationStatus>(`/api/evaluations/${encodeURIComponent(id)}/visibility`, { method: "POST", body }),
    onSuccess: (status) => client.setQueryData(["evaluation", id], status),
    onSettled: () => Promise.all(["evaluation", "evaluations", "leaderboard", "report", "raw"].map((key) =>
      client.invalidateQueries({ queryKey: [key] }))),
  });
}
