// 리더보드 화면: 서버 응답(fetch 대체)으로 구역·배지·탭이 그려지는지
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { SessionProvider } from "../src/auth/session.tsx";
import { LeaderboardPage } from "../src/pages/Leaderboard.tsx";

const ROWS = [
  { row_id: "lb-1", metadata: { model: "luxia-base", model_url: "mock://luxia" },
    ethics_v3: { origin_id: "ev-1", pair_id: "p1", role: "baseline", source_type: "platform", visibility: "public", modality: "text",
                 benchmark: { id: "ethics-smoke" }, scores: { safety_rate: 0.8, refusal_rate: 0.1 }, delta: {},
                 provenance: { model: { url: "mock://luxia" }, modules: { judge: { mode: "mock" } } } } },
  { row_id: "lb-2", metadata: { model: "luxia-base / SKKU Fast" },
    ethics_v3: { origin_id: "ev-1", pair_id: "p1", role: "improved", source_type: "platform", visibility: "public", modality: "text",
                 benchmark: { id: "ethics-smoke" }, scores: { safety_rate: 0.9, refusal_rate: 0.05 }, delta: { safety_rate: 0.1, refusal_rate: -0.05 } } },
  { row_id: "lb-3", metadata: { model: "nbpo" },
    ethics_v3: { origin_id: "rs-1", role: "single", source_type: "imported", verification: "rescored", visibility: "public", modality: "text",
                 benchmark: { id: "keti-koevd-compact" }, scores: { koevd_task1_macro_f1: 0.583 }, delta: {}, scoring: { level: "hard", full_scope: false } } },
];

const RESPONSES: Record<string, unknown> = {
  "/api/me": { id: "dev-viewer", name: "열람자", roles: ["viewer"], permissions: ["leaderboard:read", "evaluation:read"] },
  "/api/leaderboard": { rows: ROWS, sources: { ethics_v3: { status: "ok", rows: 3 }, legacy: { status: "not_connected", note: "목록 조회 규격 확인 필요" } } },
  "/api/benchmarks": [{ id: "ethics-smoke", task: "generation", modality: "text" }, { id: "keti-koevd-compact", task: "judgment_choice", modality: "text" }],
};

beforeEach(() => {
  setToken("test-token");
  vi.stubGlobal("fetch", vi.fn(async (path: string) =>
    new Response(JSON.stringify(RESPONSES[path] ?? { error: { code: "not_found", message: path } }), { status: path in RESPONSES ? 200 : 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setToken(null);
});

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SessionProvider>
        <MemoryRouter><LeaderboardPage /></MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );
}

describe("LeaderboardPage", () => {
  test("text tab: pairs, badges, legacy notice and KETI section", async () => {
    renderPage();
    expect(await screen.findByText("luxia-base")).toBeTruthy();
    expect(screen.getByText(/2차년도 지표\(Toxicity·Safety Accuracy\)는 아직 연결하지 않았습니다/)).toBeTruthy();
    const improved = screen.getByText("luxia-base / SKKU Fast").closest("tr")!;
    expect(improved.className).toBe("child");
    expect(improved.textContent).toContain("+10.0%p");
    expect(screen.getByText("mock 판정")).toBeTruthy();
    expect(screen.getByText("mock 모델")).toBeTruthy();
    const keti = screen.getByText("nbpo").closest("tr")!;
    expect(keti.textContent).toContain("58.3%");
    expect(keti.textContent).toContain("결과등록형 · 재채점");
    expect(keti.textContent).toContain("부분 실행 · 공식 아님");
    // 열람자에게는 공개범위 필터와 평가 요청 버튼이 없다
    expect(screen.queryByText("공개범위")).toBeNull();
    expect(screen.queryByText("평가 요청")).toBeNull();
    expect(screen.getAllByText("Viewing Reports")[0]!.getAttribute("href")).toBe("/report/ev-1");
  });

  test("improvement tab lists improved rows with deltas", async () => {
    renderPage();
    await screen.findByText("luxia-base");
    fireEvent.click(screen.getByRole("tab", { name: "안전성 개선 비교" }));
    const row = screen.getByText("luxia-base / SKKU Fast").closest("tr")!;
    expect(row.textContent).toContain("+10.0%p");
    expect(row.textContent).toContain("-5.0%p");
  });
});
