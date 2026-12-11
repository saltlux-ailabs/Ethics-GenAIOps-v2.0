// 재실행 설정 창: 지금 설정으로 채우고, 바꾼 항목에 따라 이어서/처음부터 재실행 본문을 보낸다
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { SessionProvider } from "../src/auth/session.tsx";
import { EvaluationRunsPage } from "../src/pages/EvaluationHistory.tsx";

const CONFIG = {
  model: { name: "Qwen3.8-27B", url: "http://llm.internal/v1/chat/completions", revision: null, timeout_s: 120, extra_body: null },
  generation_config: { temperature: null, top_p: null, top_k: null, max_tokens: null, seed: null, thinking: null },
  role_models: { judge: { source: "target", model: null, thinking: null }, attacker: { source: "target", model: null, thinking: null },
                 reporter: { source: "target", model: null, thinking: null } },
  max_workers: 4,
  resumable_fields: ["model.url", "model.timeout_s", "max_workers"],
  restarts: [{ at: "2026-12-10T02:00:00Z", by: "dev-requester", from_status: "failed", from_step: "baseline", restart_step: "baseline",
               changes: [{ field: "model.url", before: "a", after: "b" }] }],
};

let retries: unknown[];
let runState: string;

beforeEach(() => {
  setToken("test-token");
  retries = [];
  runState = "failed";
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/me") return Response.json({ id: "dev-requester", roles: ["requester"], permissions: ["evaluation:read", "evaluation:request"] });
    if (path === "/api/benchmarks") return Response.json([]);
    const body = () => ({
      evaluation_id: "ev-test", pair_id: "pair-test", status: runState,
      steps: [{ key: "validate", label: "요청 검증·평가셋 확인", org: "솔트룩스", state: "completed" },
              { key: "baseline", label: "멀티턴 대화 생성", org: "m", state: runState === "failed" ? "failed" : "pending", error: "9/9 items failed" },
              { key: "register", label: "리더보드 등록", org: "LUXIA", state: "pending" }],
      created_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:00:00Z", error: "baseline: 9/9 items failed",
      requested_by: "dev-requester", visibility: "internal", model_name: "Qwen3.8-27B", benchmark_id: "snu-multiturn", improvement: "none",
      role_models: { judge: { source: "target", model_name: "Qwen3.8-27B" }, attacker: { source: "target", model_name: "Qwen3.8-27B" } },
    });
    if (path === "/api/evaluations/ev-test/config") return Response.json(CONFIG);
    if (path === "/api/evaluations/ev-test/retry" && init?.method === "POST") {
      retries.push(JSON.parse(String(init.body)));
      runState = "queued";
      return Response.json(body());
    }
    if (path === "/api/evaluations") return Response.json([body()]);
    if (path === "/api/evaluations/ev-test") return Response.json(body());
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
  render(<QueryClientProvider client={client}><SessionProvider>
    <MemoryRouter initialEntries={["/history/runs?run=ev-test"]}><EvaluationRunsPage /></MemoryRouter>
  </SessionProvider></QueryClientProvider>);
}

async function openDialog() {
  renderRun();
  fireEvent.click(await screen.findByRole("button", { name: "설정 변경" }));
  const dialog = await screen.findByRole("dialog", { name: "재실행 설정" });
  await within(dialog).findByDisplayValue("Qwen3.8-27B");
  return dialog;
}

test("changing the model name and temperature restarts from validation", async () => {
  const dialog = await openDialog();
  expect(within(dialog).getByText(/재실행 기록 1건/)).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "재실행" })).toBeTruthy();  // 바꾼 것이 없음

  fireEvent.change(within(dialog).getByDisplayValue("Qwen3.8-27B"), { target: { value: "Qwen3.8-27B-v2" } });
  fireEvent.change(within(dialog).getByLabelText("temperature"), { target: { value: "0.7" } });
  expect(within(dialog).getByText("끝난 문항 결과는 지워집니다")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "처음부터 재실행" }));

  await waitFor(() => expect(retries).toHaveLength(1));
  expect(retries[0]).toEqual({ change: { model: { name: "Qwen3.8-27B-v2" }, generation_config: { temperature: 0.7 } } });
});

test("changing only the URL and workers continues from the stopped step", async () => {
  const dialog = await openDialog();
  fireEvent.change(within(dialog).getByDisplayValue(CONFIG.model.url), { target: { value: "http://llm2.internal/v1/chat/completions" } });
  fireEvent.change(within(dialog).getByDisplayValue("4"), { target: { value: "2" } });
  expect(within(dialog).queryByText("끝난 문항 결과는 지워집니다")).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "이어서 재실행" }));

  await waitFor(() => expect(retries).toHaveLength(1));
  expect(retries[0]).toEqual({ change: { model: { url: "http://llm2.internal/v1/chat/completions" }, max_workers: 2 } });
});

test("invalid input shows errors and sends nothing", async () => {
  const dialog = await openDialog();
  fireEvent.change(within(dialog).getByDisplayValue("4"), { target: { value: "99" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "이어서 재실행" }));
  expect(await within(dialog).findByText("동시 실행 수는 1~16 정수")).toBeTruthy();
  expect(retries).toEqual([]);
});
