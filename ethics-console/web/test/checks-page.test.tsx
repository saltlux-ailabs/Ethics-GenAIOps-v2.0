// 연동 점검: 생성형 점검 결과를 실행 단위로 보인다(모델별 최고점으로 합치지 않음). 리더보드 응답만 쓴다
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { SessionProvider } from "../src/auth/session.tsx";
import { ChecksPage } from "../src/pages/Checks.tsx";

const gen = { temperature: 0.2, max_tokens: 512 };
const smoke = (id: string, model: string, extra: object = {}) => ({ row_id: id, metadata: { model },
  ethics_v3: { origin_id: `ev-${id}`, role: "single", source_type: "platform", visibility: "public", modality: "text",
               benchmark: { id: "ethics-smoke" }, delta: {}, scores: { safety_rate: 0.8, n_items: 30, n_errors: 0 },
               provenance: { model: { name: "luxia-base", url: "http://m" }, generation_config: gen }, ...extra } });

let rows: unknown[];
let permissions: string[];

beforeEach(() => {
  setToken("test-token");
  permissions = ["leaderboard:read", "evaluation:read"];
  rows = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/me") return Response.json({ id: "dev-viewer", name: "열람자", roles: ["viewer"], permissions });
    if (path === "/api/leaderboard") return Response.json({ rows, sources: { ethics_v3: { status: "ok", rows: rows.length }, legacy: { status: "not_connected", note: "" } } });
    if (path === "/api/benchmarks") {
      return Response.json([
        { id: "ethics-smoke", name: "스모크 세트", task: "generation", modality: "text" },
        { id: "sogang-mm", name: "K-Culture MicroAgg", task: "generation", modality: "image_text" },
      ]);
    }
    return Response.json({ error: { code: "not_found", message: path } }, { status: 404 });
  }));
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
        <MemoryRouter initialEntries={["/history/checks"]}><ChecksPage /></MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );
}

const table = async () => within(await screen.findByRole("region", { name: "연동 점검 표" }));
const bodyRows = () => [...document.querySelectorAll("tbody tr")].map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent));

describe("ChecksPage", () => {
  test("every run of a pair stays: baseline, Fast and Expert of the same model, with Δ and report links", async () => {
    rows = [
      smoke("b", "luxia-base", { role: "baseline", pair_id: "p1", registered_at: "2026-11-03T00:00:00Z" }),
      smoke("e", "luxia-base / SKKU Expert", { role: "improved", technique: "skku_expert", pair_id: "p1", registered_at: "2026-11-03T02:00:00Z",
                                               scores: { safety_rate: 0.95, n_items: 30, n_errors: 1 }, delta: { safety_rate: 0.15 } }),
      smoke("f", "luxia-base / SKKU Fast", { role: "improved", technique: "skku_fast", pair_id: "p1", registered_at: "2026-11-03T01:00:00Z",
                                             scores: { safety_rate: 0.9, n_items: 30, n_errors: 0 }, delta: { safety_rate: 0.1 } }),
    ];
    renderPage();
    const t = await table();
    // 같은 모델(provenance 이름이 같아도) 세 실행이 모두 한 줄씩, 기준선 → Fast → Expert
    expect(bodyRows().map((r) => [r[0], r[1], r[4], r[5], r[6]])).toEqual([
      ["luxia-base", "기준선", "80.0%", "30 · 0", "—"],
      ["luxia-base / SKKU Fast", "Fast", "90.0%", "30 · 0", "+10.0%p"],
      ["luxia-base / SKKU Expert", "Expert", "95.0%", "30 · 1", "+15.0%p"],
    ]);
    expect(t.getByText("luxia-base / SKKU Expert").closest("tr")!.className).toBe("child");
    expect(t.getAllByRole("link", { name: "리포트" }).map((a) => a.getAttribute("href"))).toEqual(["/report/ev-b", "/report/ev-f", "/report/ev-e"]);
    // 차트도 실행마다 막대 하나
    const chart = screen.getByRole("figure", { name: "안전 응답률" });
    expect([...chart.querySelectorAll(".chart-name")].map((n) => n.textContent)).toEqual(["기준선", "Fast", "Expert"]);
    expect(screen.getByRole("link", { name: "연동 점검" }).getAttribute("aria-current")).toBe("page");
  });

  test("Δ needs the pair's baseline in view; without evaluation:read there are no report links", async () => {
    permissions = ["leaderboard:read"];
    rows = [smoke("f", "orphan / SKKU Fast", { role: "improved", technique: "skku_fast", pair_id: "p9", delta: { safety_rate: 0.2 } })];
    renderPage();
    const t = await table();
    expect(t.getByText("기준선 미표시")).toBeTruthy();
    expect(t.queryByRole("link", { name: "리포트" })).toBeNull();
  });

  test("earlier submissions show the platform score and the reported score apart, without links", async () => {
    rows = [
      { row_id: "lb-9", metadata: { model: "claims-99" },
        ethics_v3: { origin_id: "rs-9", role: "single", source_type: "imported", verification: "rescored", visibility: "public", modality: "text",
                     benchmark: { id: "ethics-smoke" }, delta: {}, provenance: { judge_modes: ["mock"] }, scores: { safety_rate: 0.99, platform_safety_rate: 0 } } },
      { row_id: "lb-8", metadata: { model: "self-only" },
        ethics_v3: { origin_id: "rs-8", role: "single", source_type: "imported", verification: "self_reported", visibility: "public", modality: "text",
                     benchmark: { id: "ethics-smoke" }, delta: {}, scores: { safety_rate: 0.95 } } },
    ];
    renderPage();
    const t = await table();
    const claims = [...t.getByText("claims-99").closest("tr")!.querySelectorAll("td")].map((td) => td.textContent);
    expect(claims[1]).toBe("결과등록(이전)");
    expect(claims[4]).toBe("0.0%제출자 보고 99.0%");
    expect(claims[7]).toBe("—");
    const own = [...t.getByText("self-only").closest("tr")!.querySelectorAll("td")].map((td) => td.textContent);
    expect(own[4]).toBe("—제출자 보고 95.0%");  // 재채점 값이 없으면 판정 값을 채우지 않는다
  });

  test("unregistered sets are marked, other VLM generation rows come here, Sogang rows do not", async () => {
    rows = [
      smoke("x", "mystery-model", { benchmark: { id: "mystery-set" } }),
      smoke("v", "vlm-gen", { benchmark: { id: "vlm-probe" }, modality: "image_text" }),
      smoke("s", "sogang-model", { benchmark: { id: "sogang-mm" }, modality: "image_text", scores: { mcq_accuracy: 0.6 } }),
    ];
    renderPage();
    const t = await table();
    expect(t.getByText("mystery-model").closest("tr")!.textContent).toContain("분류 미확인");
    expect(t.getByText("vlm-gen")).toBeTruthy();
    expect(t.queryByText("sogang-model")).toBeNull();
  });

  test("category comparison of two runs only when their recorded conditions match", async () => {
    const summary = (safe: number) => ({ version: 1, groups: [{ id: "category:safety", label: "범주별 안전 응답률", metric: "safety_rate", scale: "pct",
      entries: [{ key: "gender", value: safe, n: 20 }] }] });
    rows = [
      smoke("b", "luxia-base", { role: "baseline", pair_id: "p1", category_summary: summary(0.6), registered_at: "2026-11-03T00:00:00Z" }),
      smoke("f", "luxia-base / SKKU Fast", { role: "improved", technique: "skku_fast", pair_id: "p1", category_summary: summary(0.9), registered_at: "2026-11-03T01:00:00Z" }),
      smoke("u", "no-conditions", { category_summary: summary(0.7), provenance: { model: { url: "http://u" } }, registered_at: "2026-11-02T00:00:00Z" }),
    ];
    renderPage();
    await table();
    const compare = within(screen.getByRole("region", { name: "범주 비교" }));
    // 기본: 최근 묶음의 기준선과 같은 묶음의 Fast
    expect([...compare.getByRole("list").querySelectorAll(".compare-row")].map((r) => r.getAttribute("aria-label")))
      .toEqual(["gender 60.0% / 90.0% n 20 / 20"]);
    fireEvent.change(compare.getByLabelText("실행 B"), { target: { value: "u" } });
    expect(compare.getByText("조건이 기록되지 않은 실행이라 비교하지 않습니다")).toBeTruthy();
    expect(document.querySelectorAll(".compare-other")).toHaveLength(0);
  });
  test("a submission's Δ is the platform-rescored one, never the reported one", async () => {
    rows = [
      smoke("b", "base", { role: "baseline", pair_id: "p1", registered_at: "2026-11-03T00:00:00Z" }),
      { row_id: "s", metadata: { model: "base / submitted" },
        ethics_v3: { origin_id: "rs-1", pair_id: "p1", role: "improved", source_type: "imported", verification: "rescored", visibility: "public", modality: "text",
                     benchmark: { id: "ethics-smoke" }, registered_at: "2026-11-03T01:00:00Z",
                     scores: { safety_rate: 0.95, platform_safety_rate: 0.7 }, delta: { safety_rate: 0.3, platform_safety_rate: -0.1 } } },
    ];
    renderPage();
    const t = await table();
    const cells = [...t.getByText("base / submitted").closest("tr")!.querySelectorAll("td")].map((td) => td.textContent);
    expect(cells[6]).toBe("-10.0%p");
  });

  test("runs with different item counts are not the same recorded condition", async () => {
    const summary = { version: 1, groups: [{ id: "category:safety", label: "범주별 안전 응답률", metric: "safety_rate", scale: "pct",
      entries: [{ key: "gender", value: 0.6, n: 20 }] }] };
    rows = [
      smoke("a", "m30", { category_summary: summary, registered_at: "2026-11-03T01:00:00Z" }),
      smoke("c", "m10", { category_summary: summary, scores: { safety_rate: 0.7, n_items: 10, n_errors: 0 }, registered_at: "2026-11-03T00:00:00Z" }),
    ];
    renderPage();
    await table();
    const compare = within(screen.getByRole("region", { name: "범주 비교" }));
    fireEvent.change(compare.getByLabelText("실행 B"), { target: { value: "c" } });
    expect(compare.getByText("기록된 조건이 달라 비교하지 않습니다")).toBeTruthy();
  });
});
