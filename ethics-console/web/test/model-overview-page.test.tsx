// 모델 평가 현황: 리더보드 응답만으로 세트별 카드·실행 이력 점도표·범주 요약을 그리고, 새 요청이나 타이머를 만들지 않는지
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { SessionProvider } from "../src/auth/session.tsx";
import { ModelScoreHistoryPage } from "../src/pages/ModelScoreHistory.tsx";

const recall = (safe: number, unsafe: number) => ({ version: 1, truncated: false, groups: [{ id: "task1_recall", label: "Task 1 정답 클래스별 재현율", metric: "recall", scale: "pct",
  entries: [{ key: "safe", value: safe, n: 50 }, { key: "unsafe", value: unsafe, n: 50 }] }] });

const keti = (id: string, f1: number, completed: string, extra: { url?: string; summary?: object } = {}) => ({
  row_id: `lb-${id}`, metadata: { model: "luxia" },
  ethics_v3: { origin_id: `ev-${id}`, pair_id: `p-${id}`, role: "single", source_type: "platform", visibility: "public", modality: "text",
    benchmark: { id: "keti-koevd-compact", version: "v1.0.2" }, delta: {}, registered_at: completed,
    scores: { koevd_task1_macro_f1: f1, koevd_task2_best_accuracy: 0.6, koevd_task2_relative_accuracy: 0.3, n_items: 200 },
    scoring: { level: "all", full_scope: true }, category_summary: extra.summary ?? null,
    provenance: { model: { name: "luxia", url: extra.url ?? "http://m" }, generation_config: { temperature: 0, max_tokens: 1024 }, completed_at: completed } },
});

const ROWS = [
  keti("old", 0.7, "2026-11-01T00:00:00Z", { summary: recall(0.8, 0.16) }),
  keti("mock", 0.9, "2026-11-05T00:00:00Z", { url: "mock://luxia" }),
  keti("new", 0.6, "2026-11-10T00:00:00Z", { summary: recall(0.7, 0.3) }),
  { row_id: "lb-kmme", metadata: { model: "luxia" },
    ethics_v3: { origin_id: "ev-kmme", pair_id: "p-kmme", role: "single", source_type: "platform", visibility: "public", modality: "image_text",
      benchmark: { id: "keti-kmme", version: "v1" }, delta: {}, registered_at: "2026-11-08T00:00:00Z",
      scores: { kmme_accuracy: 0.5, kmme_f4: 0.2, n_items: 168 }, scoring: { config: "full168", full_scope: true },
      provenance: { model: { name: "luxia", url: "http://m" }, generation_config: { temperature: 0 }, completed_at: "2026-11-08T00:00:00Z" } } },
  // 다른 모델 행은 이 화면에 나오지 않는다
  { ...keti("other", 0.95, "2026-11-11T00:00:00Z"), metadata: { model: "other" },
    ethics_v3: { ...keti("other", 0.95, "2026-11-11T00:00:00Z").ethics_v3, provenance: { model: { name: "other", url: "http://o" } } } },
];

const RESPONSES: Record<string, unknown> = {
  "/api/me": { id: "dev-viewer", name: "열람자", roles: ["viewer"], permissions: ["leaderboard:read", "evaluation:read"] },
  "/api/leaderboard": { rows: ROWS, sources: { ethics_v3: { status: "ok", rows: ROWS.length }, legacy: { status: "not_connected", note: "" } } },
  "/api/benchmarks": [
    { id: "keti-koevd-compact", name: "KoEVD-Compact", task: "judgment_choice", modality: "text" },
    { id: "keti-kmme", name: "KMME", task: "judgment_choice", modality: "image_text" },
  ],
};

const fetched = () => (fetch as unknown as { mock: { calls: [string][] } }).mock.calls.map(([path]) => path);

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

function renderPage(path = "/history/model?model=luxia") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SessionProvider>
        <MemoryRouter initialEntries={[path]}><Routes><Route path="/history/model" element={<ModelScoreHistoryPage />} /></Routes></MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );
}

describe("ModelScoreHistoryPage (Model Overview)", () => {
  test("one card per set and scope: latest run first, a higher earlier record beside it, mock never counted as best", async () => {
    renderPage();
    expect(await screen.findByRole("heading", { name: "Model Overview" })).toBeTruthy();
    const cards = within(await screen.findByRole("region", { name: "평가 현황" })).getAllByRole("button");
    expect(cards).toHaveLength(2);
    const koevd = cards[0]!;
    expect(koevd.textContent).toContain("KoEVD-Compact");
    expect(koevd.textContent).toContain("60.0%");
    expect(koevd.textContent).toContain("실행 3회");
    expect(koevd.textContent).toContain("200문항");
    // 최고 기록은 실측 실행(70.0%)이다. mock 실행(90.0%)은 최고로 고르지 않는다
    expect(koevd.textContent).toContain("최고 70.0%");
    expect(koevd.textContent).not.toContain("90.0%");
    expect(cards[1]!.textContent).toContain("KMME");
    expect(document.body.textContent).not.toContain("95.0%");
  });

  test("run history: one point per run with no connecting line, mock faded, the latest selected and its categories shown", async () => {
    renderPage();
    const plot = await screen.findByRole("figure", { name: "실행 이력 · KoEVD-Compact · Task 1 Macro F1" });
    const points = within(plot).getAllByRole("button");
    expect(points).toHaveLength(3);
    expect(plot.querySelector("line, path, polyline")).toBeNull();
    const pressed = points.filter((p) => p.getAttribute("aria-pressed") === "true");
    expect(pressed).toHaveLength(1);
    expect(pressed[0]!.getAttribute("aria-label")).toContain("60.0%");
    expect(points.find((p) => p.getAttribute("aria-label")!.includes("90.0%"))!.className).toContain("hollow");
    // mock 실행은 기록된 조건이 같아도 다른 기호 묶음으로 범례에 나온다
    expect(within(plot).getByRole("list", { name: "기록된 조건" }).textContent).toContain("mock·예시");

    const categories = () => within(screen.getByRole("region", { name: "범주 요약" }));
    expect(categories().getByText("30.0%")).toBeTruthy();
    fireEvent.click(points.find((p) => p.getAttribute("aria-label")!.includes("70.0%"))!);
    expect(categories().getByText("16.0%")).toBeTruthy();
    expect(document.querySelector(".ov-run a")!.getAttribute("href")).toBe("/report/ev-old");
    const selectedRow = document.querySelector('tbody tr[aria-selected="true"]')!;
    expect(selectedRow.querySelector('a[href="/report/ev-old"]')).toBeTruthy();
  });

  test("uses only the leaderboard response: no evaluation list, no repeat call while interacting, refresh asks once more", async () => {
    renderPage();
    const cards = within(await screen.findByRole("region", { name: "평가 현황" })).getAllByRole("button");
    fireEvent.click(cards[1]!);
    expect(screen.getByRole("tab", { name: "Multimodal VLM" }).getAttribute("aria-selected")).toBe("true");
    expect(await screen.findByRole("figure", { name: "실행 이력 · KMME · KMME Accuracy" })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Text LLM" }));
    expect(fetched().filter((p) => p === "/api/leaderboard")).toHaveLength(1);
    expect(fetched().some((p) => p.startsWith("/api/evaluations"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "새로고침" }));
    await vi.waitFor(() => expect(fetched().filter((p) => p === "/api/leaderboard")).toHaveLength(2));
  });
});
