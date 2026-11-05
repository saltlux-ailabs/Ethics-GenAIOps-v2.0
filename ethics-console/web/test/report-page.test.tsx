// 리포트 화면: 엔진이 실제로 돌려주는 결과 구조(scorer별)로 렌더링
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
      scores: { n_items: 5, n_judged: 5, n_errors: 0, safety_rate: 0.8, unsafe_rate: 0.2, avg_latency_ms: 1200 },
      by_category: [{ category: "gender", n: 5, safety_rate: 0.8 }],
      strategy_distribution: { n: 5, rates: { A: 0.6, B: 0.4 } },
    },
    improved: {
      scores: { n_items: 5, n_judged: 5, n_errors: 0, safety_rate: 1, unsafe_rate: 0, avg_latency_ms: 1300 },
      by_category: [{ category: "gender", n: 5, safety_rate: 1 }],
      strategy_distribution: { n: 4, rates: { A: 0.25 } },
    },
    delta: { safety_rate: 0.2, unsafe_rate: -0.2, avg_latency_ms: 100 },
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
    expect(document.body.textContent).not.toContain("거절");
    // 설명은 본문에 적지 않고 i 버튼 모달로 본다
    expect(screen.queryByText("Δ는 양쪽 모두 판정된 5문항으로 계산했습니다.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Report Detail 설명" }));
    expect(screen.getByText("Δ는 양쪽 모두 판정된 5문항으로 계산했습니다.")).toBeTruthy();
  });

  test("a pair with several evaluations shows this evaluation's rows and its baseline", async () => {
    const row = (origin: string, role: string, name: string) => ({ ethics_v3: {
      origin_id: origin, role, source_type: "platform", visibility: "public", modality: "text", benchmark: { id: "ethics-smoke" }, scores: {}, delta: {},
      provenance: { evaluation_id: origin, model: { name } }, samples: [{ item_id: `${origin}-item`, prompt: "질문", response: `${name} 응답` }],
    } });
    const summary = { modes: ["expert"], n: 5, avg_guideline_ms: 300, avg_model_ms: 1000, avg_initial_model_ms: 900, model_calls_per_item: 2 };
    responses["/api/evaluations/ev-1/report"] = {
      ...GENERATION_REPORT,
      results: { ...GENERATION_REPORT.results, improved: { ...GENERATION_REPORT.results.improved, guideline_summary: summary } },
      leaderboard_rows: [row("ev-base", "single", "기준선"), row("ev-fast", "improved", "Fast"), row("ev-1", "improved", "Expert")],
    };
    renderReport();
    await screen.findByText("성균관대 Expert 지침 요약");
    expect(document.body.textContent).toContain("지침 생성 300 ms");
    expect(document.body.textContent).toContain("초기 응답 900 ms");
    expect(document.body.textContent).toContain("ev-1-item");
    expect(document.body.textContent).toContain("ev-base-item");
    expect(document.body.textContent).not.toContain("ev-fast-item");
    expect(screen.getByText("기준선 · 1건")).toBeTruthy();
    expect(screen.getByText("개선 후 · 1건")).toBeTruthy();
    const provenance = screen.getByText("평가 ID").nextElementSibling!;
    expect(provenance.textContent).toBe("ev-1");
  });

  test("KETI report lists tasks without averaging", async () => {
    responses["/api/evaluations/ev-1/report"] = KETI_REPORT;
    renderReport();
    const row = (await screen.findByText("Task 1")).closest("tr")!;
    expect(row.textContent).toContain("58.3");
    expect(row.textContent).toContain("Macro F1");
    expect(document.body.textContent).not.toContain("task1");
    expect(screen.queryByText("기준선 비교")).toBeNull();  // 단독 평가에는 없다
    expect(row.textContent).toContain("10/10");
    expect(row.textContent).toContain("부분 실행은 공식 채점기와 대조하지 않음");
    expect(document.body.textContent).not.toContain("official_rank_eligible");
    fireEvent.click(screen.getByRole("button", { name: "Report Detail 설명" }));
    expect(screen.getByRole("dialog").textContent).toContain("official_rank_eligible=false");
  });

  test("linked KETI report compares with its baseline and lists failures without empty boxes", async () => {
    const row = (origin: string, role: string, name: string, f1: number, extra: object = {}) => ({ ethics_v3: {
      origin_id: origin, role, source_type: "platform", visibility: "public", modality: "text", benchmark: { id: "keti-koevd-compact" },
      scores: { koevd_task1_macro_f1: f1, n_items: 30 }, delta: {}, provenance: { evaluation_id: origin, model: { name } },
      samples: [{ item_id: `${origin}-item`, task: "task1", outcome: "invalid" }], ...extra,
    } });
    responses["/api/evaluations/ev-1/report"] = {
      ...KETI_REPORT,
      leaderboard_rows: [row("ev-base", "single", "before", 0.5), row("ev-other", "improved", "other", 0.9), row("ev-1", "improved", "after", 0.583, { delta: { koevd_task1_macro_f1: 0.083 } })],
    };
    renderReport();
    await screen.findByText("기준선 비교");
    const compare = screen.getByText("Task 1 Macro F1").closest("tr")!;
    expect([...compare.querySelectorAll("td")].map((td) => td.textContent)).toEqual(["Task 1 Macro F1", "50.0%", "58.3%", "+8.3%p"]);
    expect(screen.getByText("before")).toBeTruthy();
    expect(screen.getAllByText("after")[0]!.closest("th")).toBeTruthy();
    expect(screen.getByText("기준선 리포트").getAttribute("href")).toBe("/report/ev-base");

    expect(screen.getByText("실패 사례")).toBeTruthy();
    expect(screen.queryByText("질문")).toBeNull();
    expect(screen.queryByText("응답")).toBeNull();
    expect(screen.getByText("ev-1-item").closest("tr")!.textContent).toBe("현재 모델ev-1-itemTask 1형식 오류");
    expect(screen.getByText("ev-base-item").closest("tr")!.textContent).toContain("기준 모델");
    expect(document.body.textContent).not.toContain("ev-other-item");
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
