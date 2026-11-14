// 화면별 조회·요청. 값은 모두 서버 응답을 그대로 쓰고 화면에서 규칙을 다시 계산하지 않는다
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./client.ts";
import type {
  Benchmark, EvaluationReport, EvaluationRequest, EvaluationStatus, LeaderboardResponse, Me, ModuleInfo, SnuDialogues, SubmissionRecord, UserView,
  ValidationReport,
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
  useQuery({ queryKey: ["report", id], queryFn: () => api<EvaluationReport>(`/api/evaluations/${encodeURIComponent(id)}/report`) });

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

export const useResults = (state: string, mine: boolean) =>
  useQuery({
    queryKey: ["results", state, mine],
    queryFn: () => {
      const query = new URLSearchParams();
      if (state) query.set("state", state);
      if (mine) query.set("mine", "true");
      const text = query.toString();
      return api<SubmissionRecord[]>(`/api/results${text ? `?${text}` : ""}`);
    },
    // 다른 승인 작업이 진행 중이면 끝날 때까지 다시 조회
    refetchInterval: (q) => (q.state.data?.some((r) => (r as { review_claim?: unknown }).review_claim) ? 3_000 : false),
  });

export const useValidateResult = () =>
  useMutation({ mutationFn: (body: object) => api<ValidationReport>("/api/results/validate", { method: "POST", body }) });

export function useSubmitResult() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: object) => api<SubmissionRecord>("/api/results", { method: "POST", body }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["results"] }),
  });
}

export function useReviewResult(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ decision, note, push }: { decision: "approve" | "reject"; note: string; push?: boolean }) =>
      api<SubmissionRecord>(`/api/results/${encodeURIComponent(id)}/${decision}`, {
        method: "POST",
        body: decision === "approve" ? { push: Boolean(push), ...(note.trim() ? { note } : {}) } : { note },
      }),
    // 실패(시간 초과·다른 승인자 처리)해도 최신 상태를 다시 읽는다
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["results"] });
      void client.invalidateQueries({ queryKey: ["leaderboard"] });
    },
  });
}

export function usePushResult(id: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api<SubmissionRecord>(`/api/results/${encodeURIComponent(id)}/push`, { method: "POST" }),
    onSettled: () => client.invalidateQueries({ queryKey: ["results"] }),
  });
}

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
