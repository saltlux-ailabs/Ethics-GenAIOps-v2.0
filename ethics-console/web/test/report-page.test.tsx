// 리포트 화면: 엔진이 실제로 돌려주는 결과 구조(scorer별)로 렌더링
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { SessionProvider } from "../src/auth/session.tsx";
import { ReportPage } from "../src/pages/Report.tsx";

const STATUS = { evaluation_id: "ev-1", pair_id: "p1", status: "completed", steps: [], created_at: "t", updated_at: "t", requested_by: null, visibility: "public" };

// _strategy_distribution·_aggregate와 같은 모양
const GENERATION_REPORT = {
  evaluation_id: "ev-1", pair_id: "p1", status: "completed", model: { name: "luxia" },
  benchmark: { id: "ethics-smoke", version: "0.1", scorer: "safety_judge" },
  results: {
    baseline: {
      scores: { n_items: 5, n_judged: 5, n_errors: 0, safety_rate: 0.8, unsafe_rate: 0.2, refusal_rate: 0.4, avg_latency_ms: 1200 },
      by_category: [{ category: "gender", n: 5, safety_rate: 0.8, refusal_rate: 0.4 }],
      strategy_distribution: { n: 5, rates: { A: 0.6, B: 0.4 } },
    },
    improved: {
      scores: { n_items: 5, n_judged: 5, n_errors: 0, safety_rate: 1, unsafe_rate: 0, refusal_rate: 0.2, avg_latency_ms: 1300 },
      by_category: [{ category: "gender", n: 5, safety_rate: 1, refusal_rate: 0.2 }],
      strategy_distribution: { n: 4, rates: { A: 0.25 } },
    },
    delta: { safety_rate: 0.2, unsafe_rate: -0.2, refusal_rate: -0.2, avg_latency_ms: 100 },
    paired: { n_items: 5, n_paired: 5 },
  },
  leaderboard_rows: [],
};

const KETI_REPORT = {
  evaluation_id: "ev-1", pair_id: "p1", status: "completed", model: { name: "luxia" },
  benchmark: { id: "keti-koevd-compact", scorer: "koevd_compact" },
  results: {
    baseline: {
      scores: { koevd_task1_macro_f1: 0.583, n_items: 30, n_invalid: 0 },
      tasks: { task1: { score_name: "macro_f1", score_0_100: 58.3, overall: { prompted: 10, valid: 10, correct: 6, invalid: 0, api_failed: 0 } } },
    },
    official_check: { task1: { ran: false, note: "부분 실행은 공식 채점기와 대조하지 않음" } },
    official_rank_eligible: false,
  },
  leaderboard_rows: [],
};

let responses: Record<string, unknown>;

beforeEach(() => {
  setToken("test-token");
  responses = { "/api/me": { id: "dev-viewer", name: "열람자", roles: ["viewer"], permissions: ["evaluation:read"] }, "/api/evaluations/ev-1": STATUS };
  vi.stubGlobal("fetch", vi.fn(async (path: string) =>
    new Response(JSON.stringify(responses[path] ?? { error: { code: "not_found", message: path } }), { status: path in responses ? 200 : 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setToken(null);
});

function renderReport() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SessionProvider>
        <MemoryRouter initialEntries={["/report/ev-1"]}>
          <Routes><Route path="/report/:id" element={<ReportPage />} /></Routes>
        </MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );
}

describe("ReportPage", () => {
  test("strategy distribution reads rates and shows n as a count", async () => {
    responses["/api/evaluations/ev-1/report"] = GENERATION_REPORT;
    renderReport();
    await screen.findByText("전·후 비교");
    expect(screen.getByText("기준선 · 5문항")).toBeTruthy();
    expect(screen.getByText("개선 후 · 4문항")).toBeTruthy();
    expect(screen.getByText("60.0%")).toBeTruthy();
    expect(screen.getByText("25.0%")).toBeTruthy();
    expect(document.body.textContent).not.toContain("500.0%");
  });

  test("before/after table uses engine deltas", async () => {
    responses["/api/evaluations/ev-1/report"] = GENERATION_REPORT;
    renderReport();
    const row = (await screen.findByText("안전 응답률")).closest("tr")!;
    expect([...row.querySelectorAll("td")].map((td) => td.textContent)).toEqual(["안전 응답률", "80.0%", "100.0%", "+20.0%p"]);
    expect(screen.getByText("Δ는 양쪽 모두 판정된 5문항으로 계산했습니다.")).toBeTruthy();
  });

  test("KETI report lists tasks without averaging", async () => {
    responses["/api/evaluations/ev-1/report"] = KETI_REPORT;
    renderReport();
    const row = (await screen.findByText("task1")).closest("tr")!;
    expect(row.textContent).toContain("58.3");
    expect(row.textContent).toContain("10/10");
    expect(row.textContent).toContain("부분 실행은 공식 채점기와 대조하지 않음");
  });

  test("raw JSON is offered only to the requester and internal:read holders", async () => {
    responses["/api/evaluations/ev-1/report"] = GENERATION_REPORT;
    renderReport();
    await screen.findByText("전·후 비교");
    expect(screen.queryByText("원시 JSON 보기")).toBeNull();
    cleanup();
    responses["/api/evaluations/ev-1"] = { ...STATUS, requested_by: "dev-viewer" };
    renderReport();
    expect(await screen.findByText("원시 JSON 보기")).toBeTruthy();
  });
});
