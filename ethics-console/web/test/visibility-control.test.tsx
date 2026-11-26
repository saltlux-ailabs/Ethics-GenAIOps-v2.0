import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { SessionProvider } from "../src/auth/session.tsx";
import { EvaluationRunsPage } from "../src/pages/EvaluationHistory.tsx";

let owner: string;
let admin: boolean;
let runState: string;
let visibility: string;
let refuse: boolean;
let writes: unknown[];

beforeEach(() => {
  setToken("test-token");
  owner = "dev-requester";
  admin = false;
  runState = "completed";
  visibility = "internal";
  refuse = false;
  writes = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/me") return Response.json({ id: "dev-requester", roles: [admin ? "admin" : "requester"], permissions: ["evaluation:read", "evaluation:request"] });
    if (path === "/api/benchmarks") return Response.json([]);
    if (path === "/api/evaluations/ev-test/visibility") {
      writes.push(JSON.parse(String(init?.body)));
      if (refuse) return Response.json({ error: { code: "conflict", message: "연결된 기준선 평가를 먼저 공개로 전환하세요" } }, { status: 409 });
      visibility = JSON.parse(String(init?.body)).visibility;
    }
    if (path === "/api/evaluations/ev-test" || path.endsWith("/visibility")) return Response.json({
      evaluation_id: "ev-test", pair_id: "pair-test", status: runState, steps: [],
      created_at: "2026-11-26T00:00:00Z", updated_at: "2026-11-26T00:00:00Z", error: null,
      requested_by: owner, visibility, model_name: "test-model", benchmark_id: "ethics-smoke", improvement: "none",
    });
    if (path.endsWith("/report")) return Response.json({ results: {}, leaderboard_rows: [] });
    return Response.json({});
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setToken(null);
});

function renderRun() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["leaderboard"], { rows: [] });
  render(<QueryClientProvider client={client}><SessionProvider>
    <MemoryRouter initialEntries={["/history/runs?run=ev-test"]}><EvaluationRunsPage /></MemoryRouter>
  </SessionProvider></QueryClientProvider>);
  return client;
}

test("owner confirms a visibility change and connected caches are invalidated", async () => {
  const client = renderRun();
  fireEvent.click(await screen.findByRole("button", { name: "공개로 전환" }));
  expect(screen.getByRole("dialog", { name: "공개 범위 변경" })).toBeTruthy();
  expect(writes).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "공개로 변경" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(writes).toEqual([{ visibility: "public" }]);
  expect(document.querySelector(".run-card-status .badge")?.textContent).toBe("공개");
  expect(client.getQueryState(["leaderboard"])?.isInvalidated).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "내부로 전환" }));
  fireEvent.click(screen.getByRole("button", { name: "내부로 변경" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(writes).toEqual([{ visibility: "public" }, { visibility: "internal" }]);
  expect(document.querySelector(".run-card-status .badge")?.textContent).toBe("내부");
});

test("cancel does not publish and backend conflict stays in the confirmation dialog", async () => {
  renderRun();
  fireEvent.click(await screen.findByRole("button", { name: "공개로 전환" }));
  fireEvent.click(screen.getByRole("button", { name: "취소" }));
  expect(writes).toHaveLength(0);
  refuse = true;
  fireEvent.click(screen.getByRole("button", { name: "공개로 전환" }));
  fireEvent.click(screen.getByRole("button", { name: "공개로 변경" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByRole("dialog").textContent).toContain("기준선 평가를 먼저 공개");
  expect(visibility).toBe("internal");
});

test("other users cannot change visibility and active runs wait for completion", async () => {
  owner = "someone-else";
  renderRun();
  await screen.findByRole("heading", { name: "test-model" });
  expect(screen.queryByRole("button", { name: "공개로 전환" })).toBeNull();
  cleanup();
  owner = "dev-requester";
  runState = "running";
  renderRun();
  expect((await screen.findByRole<HTMLButtonElement>("button", { name: "공개로 전환" })).disabled).toBe(true);
});

test("admin can switch another user's public evaluation to internal", async () => {
  admin = true;
  owner = "someone-else";
  visibility = "public";
  renderRun();
  fireEvent.click(await screen.findByRole("button", { name: "내부로 전환" }));
  fireEvent.click(screen.getByRole("button", { name: "내부로 변경" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(writes).toEqual([{ visibility: "internal" }]);
});
