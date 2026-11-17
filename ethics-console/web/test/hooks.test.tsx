// 조회 규칙: 리더보드는 다시 열어도 1분 안에는 다시 부르지 않고, 평가가 끝나면 낡은 것으로 표시한다
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { useEvaluation, useLeaderboard } from "../src/api/hooks.ts";

let responses: Record<string, unknown>;
const fetched = () => (fetch as unknown as { mock: { calls: [string][] } }).mock.calls.map(([path]) => path);
const status = (state: string) => ({ evaluation_id: "ev-1", pair_id: "p", status: state, steps: [], created_at: "t", updated_at: "t" });

beforeEach(() => {
  setToken("test-token");
  responses = { "/api/leaderboard": { rows: [], sources: { ethics_v3: { status: "ok", rows: 0 }, legacy: { status: "", note: "" } } } };
  vi.stubGlobal("fetch", vi.fn(async (path: string) => new Response(JSON.stringify(responses[path] ?? {}), { status: path in responses ? 200 : 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setToken(null);
});

function wrapper(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe("query rules", () => {
  test("opening the leaderboard again within a minute reuses the cache", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const first = renderHook(() => useLeaderboard(), { wrapper: wrapper(client) });
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
    first.unmount();
    const second = renderHook(() => useLeaderboard(), { wrapper: wrapper(client) });
    expect(second.result.current.isSuccess).toBe(true);
    expect(fetched().filter((p) => p === "/api/leaderboard")).toHaveLength(1);
  });

  test("an evaluation that finishes marks the leaderboard stale; one still running does not", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["leaderboard"], responses["/api/leaderboard"]);
    responses["/api/evaluations/ev-1"] = status("running");
    const { result } = renderHook(() => useEvaluation("ev-1"), { wrapper: wrapper(client) });
    await waitFor(() => expect(result.current.data?.status).toBe("running"));
    await result.current.refetch();
    expect(client.getQueryState(["leaderboard"])?.isInvalidated).toBe(false);
    responses["/api/evaluations/ev-1"] = status("completed");
    await result.current.refetch();
    expect(client.getQueryState(["leaderboard"])?.isInvalidated).toBe(true);
    // 리더보드를 보는 화면이 없으면 표시만 하고 부르지 않는다
    expect(fetched().filter((p) => p === "/api/leaderboard")).toHaveLength(0);
  });
});
