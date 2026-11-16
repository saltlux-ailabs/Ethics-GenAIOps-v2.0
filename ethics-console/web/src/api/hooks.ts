// 화면별 조회·요청. 값은 모두 서버 응답을 그대로 쓰고 화면에서 규칙을 다시 계산하지 않는다
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./client.ts";
import type {
  Benchmark, EvaluationReport, EvaluationRequest, EvaluationStatus, LeaderboardResponse, Me, ModuleInfo, SnuDialogues, UserView,
} from "./types.ts";

const ACTIVE = new Set(["queued", "running"]);

export const useMe = (enabled: boolean) =>
  useQuery({ queryKey: ["me"], queryFn: () => api<Me>("/api/me"), enabled, retry: false });

export const useDevUsers = () => useQuery({ queryKey: ["dev-users"], queryFn: () => api<UserView[]>("/api/auth/dev-users") });

export const useBenchmarks = () =>
  useQuery({ queryKey: ["benchmarks"], queryFn: () => api<Benchmark[]>("/api/benchmarks"), staleTime: 60_000 });

export const useModules = () =>
  useQuery({ queryKey: ["modules"], queryFn: () => api<ModuleInfo[]>("/api/modules"), staleTime: 60_000 });

export const useLeaderboard = () =>
  useQuery({ queryKey: ["leaderboard"], queryFn: () => api<LeaderboardResponse>("/api/leaderboard") });

export const useEvaluations = (mine: boolean) =>
  useQuery({
    queryKey: ["evaluations", mine],
    queryFn: () => api<EvaluationStatus[]>(`/api/evaluations${mine ? "?mine=true" : ""}`),
    refetchInterval: (query) => (query.state.data?.some((e) => ACTIVE.has(e.status)) ? 2_000 : false),
  });

export const useEvaluation = (id: string) =>
  useQuery({
    queryKey: ["evaluation", id],
    queryFn: () => api<EvaluationStatus>(`/api/evaluations/${encodeURIComponent(id)}`),
    refetchInterval: (query) => (query.state.data && ACTIVE.has(query.state.data.status) ? 1_500 : false),
  });

export const useReport = (id: string) =>
  useQuery({
    queryKey: ["report", id],
    queryFn: () => api<EvaluationReport>(`/api/evaluations/${encodeURIComponent(id)}/report`),
    // 서울대 보고서를 다시 쓰는 동안만 다시 불러온다
    refetchInterval: (query) => (query.state.data?.report_job?.status === "running" ? 2_000 : false),
  });

/** 서울대 멀티턴: 끝난 평가의 2B·2C 보고서만 다시 쓴다. 진행은 리포트의 report_job으로 본다 */
export function useRegenerateSnuReport(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api<{ evaluation_id: string }>(`/api/evaluations/${encodeURIComponent(id)}/snu-report`, { method: "POST" }),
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
