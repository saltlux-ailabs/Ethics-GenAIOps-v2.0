// 리더보드 화면: 서버 응답(fetch 대체)으로 항목 토글·표·배지·설명 모달이 그려지는지
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { SessionProvider } from "../src/auth/session.tsx";
import { PageBack } from "../src/components/PageBack.tsx";
import { LeaderboardPage } from "../src/pages/Leaderboard.tsx";
import { ModelScoreHistoryPage } from "../src/pages/ModelScoreHistory.tsx";

const ROWS = [
  { row_id: "lb-1", metadata: { model: "luxia-base", model_url: "mock://luxia" },
    ethics_v3: { origin_id: "ev-1", pair_id: "p1", role: "baseline", source_type: "platform", visibility: "public", modality: "text",
                 benchmark: { id: "ethics-smoke" }, scores: { n_items: 30, safety_rate: 0.8 }, delta: {},
                 provenance: { model: { url: "mock://luxia" }, modules: { judge: { mode: "mock" } } } } },
  { row_id: "lb-2", metadata: { model: "luxia-base / SKKU Fast" },
    ethics_v3: { origin_id: "ev-1", pair_id: "p1", role: "improved", source_type: "platform", visibility: "public", modality: "text",
                 benchmark: { id: "ethics-smoke" }, scores: { safety_rate: 0.9 }, delta: { safety_rate: 0.1 } } },
  { row_id: "lb-3", metadata: { model: "nbpo" },
    ethics_v3: { origin_id: "rs-1", org: "KAIST", role: "single", source_type: "imported", verification: "rescored", visibility: "public", modality: "text",
                 benchmark: { id: "keti-koevd-compact" }, scores: { koevd_task1_macro_f1: 0.583, n_items: 30 }, delta: {}, scoring: { level: "hard", full_scope: false } } },
];

const LEADERBOARD = { rows: ROWS, sources: { ethics_v3: { status: "ok", rows: 3 }, legacy: { status: "not_connected", note: "목록 조회 규격 확인 필요" } } };

const RESPONSES: Record<string, unknown> = {
  "/api/me": { id: "dev-viewer", name: "열람자", roles: ["viewer"], permissions: ["leaderboard:read", "evaluation:read"] },
  "/api/leaderboard": LEADERBOARD,
  "/api/benchmarks": [
    { id: "ethics-smoke", name: "연동 점검용 스모크 세트", task: "generation", modality: "text" },
    { id: "keti-koevd-compact", task: "judgment_choice", modality: "text" },
    { id: "snu-multiturn-vlm", status: "pending", modality: "image_text" },
    { id: "ku-value-judgment", name: "개인 가치관 판단 예측", task: "judgment_prediction", modality: "text", status: "available" },
  ],
};

const GENERATION = "생성 응답 · 점검용";

beforeEach(() => {
  setToken("test-token");
  RESPONSES["/api/leaderboard"] = LEADERBOARD;
  vi.stubGlobal("fetch", vi.fn(async (path: string) =>
    new Response(JSON.stringify(RESPONSES[path] ?? { error: { code: "not_found", message: path } }), { status: path in RESPONSES ? 200 : 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setToken(null);
});

function renderPage(initialEntry = "/leaderboard") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SessionProvider>
        <MemoryRouter initialEntries={[initialEntry]}><PageBack /><Routes>
          <Route path="/leaderboard" element={<LeaderboardPage />} />
          <Route path="/history/model" element={<ModelScoreHistoryPage />} />
        </Routes></MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );
}

const toggles = () => [...screen.getByRole("group", { name: "평가 항목" }).querySelectorAll("button")].map((b) => b.textContent);
const pick = (name: string) => {
  if (name === "전체") { fireEvent.click(screen.getByRole("button", { name: "전체 표" })); return; }
  if (!screen.queryByRole("button", { name })) fireEvent.click(screen.getByRole("button", { name: "차트" }));
  fireEvent.click(screen.getByRole("button", { name }));
};
const head = () => document.querySelector("thead")!.textContent;
// 차트에도 모델 이름이 나오므로 표 안에서만 찾는다
const inTable = () => within(screen.getByRole("region", { name: "평가 결과 표" }));
const models = () => screen.queryByRole("region", { name: "평가 결과 표" })
  ? [...document.querySelectorAll("tbody tr td:first-child b")].map(b=>b.textContent)
  : [...new Set([...document.querySelectorAll(".lb-chart-model b")].map(b=>b.textContent))];

describe("LeaderboardPage", () => {
  test("chart overview lists each dataset and keeps filters when switching to a single chart", async () => {
    renderPage();
    await screen.findByRole("region", { name: "평가 결과 표" });
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "nbpo" } });
    fireEvent.click(screen.getByRole("button", { name: "차트" }));
    fireEvent.click(screen.getByRole("button", { name: "모든 데이터셋 보기" }));
    expect(screen.queryByRole("table")).toBeNull();
    expect([...document.querySelectorAll(".lb-dataset-chart-head h2")].map((node) => node.textContent))
      .toEqual(["Toxicity Detection", "Safety Classification", "KoEVD-Compact"]);
    expect(screen.getAllByRole("region", { name: "평가 결과 차트" })).toHaveLength(3);
    expect(screen.getByRole("button", { name: "차트" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Task 2" }));
    expect(screen.getByRole("region", { name: "KoEVD-Compact · Task 2 Relative Accuracy" })).toBeTruthy();
    pick("KoEVD-Compact");
    expect(screen.getAllByRole("region", { name: "평가 결과 차트" })).toHaveLength(1);
    expect(screen.getByRole<HTMLInputElement>("searchbox").value).toBe("nbpo");
    fireEvent.click(screen.getByRole("button", { name: "전체 표" }));
    expect(screen.getByRole("table")).toBeTruthy();
    expect(models()).toEqual(["nbpo"]);
  });


  test("Compact selects one scope before latest or best records and highlights within matching settings", async () => {
    const run = (id: string, model: string, level: string, at: string, f1: number, temperature = 0) => ({
      row_id: id, metadata: { model },
      ethics_v3: { origin_id: `ev-${id}`, role: "single", source_type: "platform", visibility: "public", modality: "text",
        benchmark: { id: "keti-koevd-compact", version: "v1" }, scoring: { level, full_scope: true }, delta: {},
        provenance: { completed_at: at, generation_config: { temperature, max_tokens: 1024 } },
        scores: { koevd_task1_macro_f1: f1, n_items: 200 }, registered_at: at },
    });
    RESPONSES["/api/leaderboard"] = { ...LEADERBOARD, rows: [
      run("old", "model-a", "all", "2026-11-01T10:00:00Z", 0.9),
      run("new", "model-a", "all", "2026-11-02T10:00:00Z", 0.6),
      run("b", "model-b", "all", "2026-11-02T10:00:00Z", 0.7),
      run("hard", "model-hard", "hard", "2026-11-02T10:00:00Z", 0.99),
      run("different", "model-different", "all", "2026-11-02T10:00:00Z", 0.95, 0.5),
    ] };
    renderPage();
    await screen.findByRole("table");
    fireEvent.click(screen.getByRole("button", { name: "차트" }));
    expect(screen.queryByRole("button", { name: "표 읽는 법 설명" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "차트 읽는 법 설명" }));
    const guide = screen.getByRole("dialog", { name: "차트 읽는 법" });
    expect(guide.textContent).toContain("표의 지표별 최고 기록과 다를 수 있습니다");
    expect(guide.textContent).toContain("막대 영역 클릭");
    expect(guide.textContent).toContain("기본은 제외하며");
    expect(guide.textContent).toContain("10 미만");
    fireEvent.click(within(guide).getByRole("button", { name: "닫기" }));
    const panel = screen.getByRole("region", { name: "KoEVD-Compact · Task 1 Macro F1" });
    expect(panel.textContent).not.toContain("model-hard");
    expect(panel.textContent).toContain("60.0%");
    expect(panel.textContent).not.toContain("90.0%");
    expect(screen.getByRole("link", { name: "70.0%" }).closest("li")?.classList.contains("lb-chart-highlighted")).toBe(true);
    expect(screen.getByRole("link", { name: "60.0%" }).getAttribute("href")).toBe("/history/runs?run=ev-new");
    const chooseA = screen.getByRole("button", { name: "Task 1 Macro F1 · model-a 강조" });
    fireEvent.click(screen.getByText("model-a"));
    expect(chooseA.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Task 1 Macro F1 · model-b 강조" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("link", { name: "60.0%" }).closest("li")?.classList.contains("lb-chart-highlighted")).toBe(true);
    expect(screen.getByRole("link", { name: "70.0%" }).closest("li")?.classList.contains("lb-chart-highlighted")).toBe(false);
    const chooseB = screen.getByRole("button", { name: "Task 1 Macro F1 · model-b 강조" });
    fireEvent.click(chooseB.closest("li")!);
    expect(chooseB.getAttribute("aria-pressed")).toBe("true");
    expect(chooseA.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(chooseA);
    expect(chooseA.getAttribute("aria-pressed")).toBe("true");
    fireEvent.change(screen.getByRole("combobox", { name: "KoEVD-Compact 표시 기록" }), { target: { value: "best" } });
    expect(panel.textContent).toContain("90.0%");
    expect(panel.textContent).not.toContain("60.0%");
    fireEvent.change(screen.getByRole("combobox", { name: "KoEVD-Compact 평가 범위" }), { target: { value: "hard" } });
    expect(panel.textContent).toContain("model-hard");
    expect(panel.textContent).not.toContain("model-a");
  });


  test("one model row shows the best score per metric and links each score to its source run", async () => {
    const run = (id: string, model: string, scores: Record<string, number>, registered_at: string) => ({
      row_id: id, metadata: { model },
      ethics_v3: {
        origin_id: id, role: "single", source_type: "platform", visibility: "public", modality: "image_text",
        benchmark: { id: "keti-kmme" }, scores, delta: {}, registered_at,
        provenance: { model: { name: "LUXIA Test" } },
      },
    });
    const otherSet = run("ev-other-set", "LUXIA Test", { mcq_accuracy: 0.77 }, "2026-11-03T00:00:00Z");
    otherSet.ethics_v3.benchmark.id = "sogang-mm";
    const ku = run("ev-ku", "LUXIA Test", { accuracy: 0.66 }, "2026-11-03T00:00:00Z");
    ku.ethics_v3.benchmark.id = "ku-value-judgment";
    ku.ethics_v3.modality = "text";
    RESPONSES["/api/leaderboard"] = { ...LEADERBOARD, rows: [
      run("ev-older", "LUXIA Test", { kmme_accuracy: 0.9, kmme_f4: 0.3 }, "2026-11-01T00:00:00Z"),
      run("ev-f4", "LUXIA Test", { kmme_accuracy: 0.8, kmme_f4: 0.5 }, "2026-11-02T00:00:00Z"),
      run("ev-accuracy", "LUXIA Test / Fast", { kmme_accuracy: 0.9, kmme_f4: 0.4 }, "2026-11-03T00:00:00Z"),
      otherSet,
      ku,
    ] };
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "Multimodal VLM" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "모델·기관 검색" }), { target: { value: "LUXIA" } });
    expect(models()).toEqual(["LUXIA Test"]);
    expect(screen.queryByRole("columnheader", { name: "Report" })).toBeNull();
    const modelLink = await screen.findByRole("link", { name: "LUXIA Test" });
    expect(modelLink.getAttribute("href")).toBe("/history/model?model=LUXIA+Test&tab=vlm");
    expect(screen.getByRole("link", { name: "90.0%" }).getAttribute("href")).toBe("/history/runs?run=ev-accuracy");
    expect(screen.getByRole("link", { name: "50.0%" }).getAttribute("href")).toBe("/history/runs?run=ev-f4");
    expect(screen.getByRole("link", { name: "77.0%" }).getAttribute("href")).toBe("/history/runs?run=ev-other-set");
    expect(screen.queryByText("80.0%")).toBeNull();

    fireEvent.click(modelLink);
    expect(await screen.findByRole("heading", { name: "Model Overview" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Report" })).toBeTruthy();
    const previous = await screen.findByRole("link", { name: "80.0%" });
    expect(previous.getAttribute("href")).toBe("/history/runs?run=ev-f4");
    expect(previous.closest("tr")?.querySelector('a[href="/report/ev-f4"]')?.textContent).toBe("리포트 보기");
    expect(screen.getByRole("columnheader", { name: "KMME Accuracy" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "KMME F4" })).toBeTruthy();
    expect(screen.getByRole<HTMLTableCellElement>("columnheader", { name: "keti-kmme" }).colSpan).toBe(2);
    expect(screen.getByRole("columnheader", { name: "sogang-mm" })).toBeTruthy();
    expect([...document.querySelectorAll("tbody tr")].map((row) => row.querySelector("a")?.getAttribute("href")))
      .toEqual(["/history/runs?run=ev-accuracy", "/history/runs?run=ev-other-set", "/history/runs?run=ev-f4", "/history/runs?run=ev-older"]);
    fireEvent.click(screen.getByRole("button", { name: "sogang-mm" }));
    expect(screen.queryByRole("columnheader", { name: "KMME F4" })).toBeNull();
    expect(screen.queryByRole("link", { name: "80.0%" })).toBeNull();
    expect(screen.getByRole("link", { name: "77.0%" }).getAttribute("href")).toBe("/history/runs?run=ev-other-set");
    fireEvent.click(screen.getByRole("tab", { name: "Personalized Judgment" }));
    expect(screen.getByRole("button", { name: "Personalized Judgment" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Personalized Judgment" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "66.0%" }).getAttribute("href")).toBe("/history/runs?run=ev-ku");
    expect(screen.queryByRole("link", { name: "77.0%" })).toBeNull();
    // 세트 카드를 눌러도 화면 안 이동 표시가 남아 '이전 페이지로 이동'이 리더보드로 돌아간다
    fireEvent.click(document.querySelector<HTMLButtonElement>(".ov-card")!);
    fireEvent.click(screen.getByRole("tab", { name: "Text LLM" }));
    expect(screen.getByText("이 평가 유형의 결과가 없습니다")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "이전 페이지로 이동" }));
    await screen.findByRole("heading", { name: "Leaderboard" });
    expect(screen.getByRole("tab", { name: "Multimodal VLM" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole<HTMLInputElement>("searchbox", { name: "모델·기관 검색" }).value).toBe("LUXIA");
  });

  test("a directly opened model history returns to the matching leaderboard tab", async () => {
    renderPage("/history/model?model=luxia-base&tab=vlm");
    await screen.findByRole("heading", { name: "Model Overview" });
    fireEvent.click(screen.getByRole("link", { name: "이전 페이지로 이동" }));
    await screen.findByRole("heading", { name: "Leaderboard" });
    expect(screen.getByRole("tab", { name: "Multimodal VLM" }).getAttribute("aria-selected")).toBe("true");
  });

  test("text tab: one table of the official items, no descriptions on the page", async () => {
    renderPage();
    await screen.findByRole("region", { name: "평가 결과 표" });
    const keti = inTable().getByText("nbpo").closest("tr")!;
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Text LLM", "Multimodal VLM", "Personalized Judgment"]);
    // 생성 응답 점검 결과는 리더보드가 아니라 Evaluation History의 연동 점검에 있다
    expect(toggles()).toEqual(["전체 표", "차트"]);
    expect(screen.getByRole("button", { name: "전체 표" }).getAttribute("aria-pressed")).toBe("true");

    expect(head()).toContain("Toxicity Detection");
    expect(head()).toContain("Safety Classification");
    expect(head()).toContain("Task 1 Macro F1");
    expect(head()).not.toContain(GENERATION);
    expect(head()).not.toContain("유형");
    expect(head()).not.toContain("범위");
    // 생성 응답 평가는 전체에 넣지 않는다
    expect(models()).toEqual(["nbpo"]);
    expect(document.querySelectorAll("table")).toHaveLength(1);
    expect(document.querySelector("details")).toBeNull();

    expect(keti.textContent).toContain("58.3%");
    expect(keti.textContent).toContain("결과등록형 · 재채점");
    // 모델 아래 설명 한 줄: 기관·범위·문항 수·조건
    expect(keti.querySelector("td .muted")!.textContent).toBe("KAIST · hard · 30문항");
    for (const text of ["2차년도", "연결 전", "KETI 판단 과업", "순위 표기", "거절", "건국대 · WP3", "모델명 또는"]) {
      expect(document.body.textContent).not.toContain(text);
    }
    // 열람자에게는 공개범위 필터와 평가 요청 버튼이 없다
    expect(screen.queryByLabelText("공개범위")).toBeNull();
    expect(screen.queryByText("Model Evaluation")).toBeNull();
  });

  test("chart navigation separates an item from the full table", async () => {
    renderPage();
    await screen.findAllByText("nbpo");
    const overview = screen.getByRole("button", { name: "Dataset Info" });
    expect(overview.previousElementSibling).toBe(screen.getByRole("searchbox"));
    fireEvent.click(overview);
    expect([...screen.getByRole("dialog", { name: "Dataset Info" }).querySelectorAll(".info-content > section > h3")].map((h) => h.textContent))
      .toEqual(["Toxicity Detection", "Safety Classification", "KoEVD-Compact"]);
    expect(screen.getByRole("link", { name: /Hugging Face/ }).getAttribute("href"))
      .toBe("https://huggingface.co/datasets/KETI-NLP/KoEVD-Compact");
    fireEvent.click(screen.getByRole("button", { name: "닫기" }));

    pick("KoEVD-Compact");
    expect(screen.queryByRole("region", { name: "평가 결과 표" })).toBeNull();
    expect(screen.getByRole("region", { name: "KoEVD-Compact · Task 1 Macro F1" }).textContent).toContain("58.3%");
    fireEvent.click(screen.getByRole("button", { name: "Dataset Info" }));
    expect(screen.getByRole("dialog").textContent).toContain("평균하지 않습니다");
    fireEvent.click(screen.getByRole("button", { name: "닫기" }));
    pick("Toxicity Detection");
    expect(screen.getAllByText("선택한 조건에 해당하는 결과가 없습니다.").length).toBeGreaterThan(0);
    pick("전체");
    expect(models()).toEqual(["nbpo"]);
  });

  test("example rows: one row per model with every item, the description as given and an example badge", async () => {
    const example = (id: string, model: string, description: string, scores: object, extra: object = {}) => ({
      row_id: id, metadata: { model, description: "keti-koevd-compact · single" },
      ethics_v3: { example: true, description, org: "솔트룩스", origin_id: `ev-dummy-${id}`, pair_id: `p-${id}`, role: "single", source_type: "platform", visibility: "public", modality: "text",
                   benchmark: { id: "keti-koevd-compact" }, scores, delta: {}, scoring: { level: "all" }, provenance: { model: { url: "mock://example" } }, registered_at: "2026-11-03T00:40:00Z", ...extra } });
    const base = example("base", "luxia4-llm-27b", "솔트룩스", { toxicity_accuracy: 0.72, koevd_task1_macro_f1: 0.74, n_items: 400 });
    const fast = example("fast", "luxia4-llm-27b-w/skk-fast", "솔트룩스 모델 + 성균관대 안전지침 적용", { toxicity_accuracy: 0.75, koevd_task1_macro_f1: 0.78, n_items: 400 },
      { pair_id: "p-base", role: "improved", delta: { toxicity_accuracy: 0.03, koevd_task1_macro_f1: 0.04 } });
    const real = { row_id: "real", metadata: { model: "real-model" },
      ethics_v3: { origin_id: "ev-real", pair_id: "p-real", role: "single", source_type: "platform", visibility: "public", modality: "text",
                   benchmark: { id: "keti-koevd-compact" }, scores: { koevd_task1_macro_f1: 0.5, n_items: 400 }, delta: {}, scoring: { level: "all" }, registered_at: "2026-11-03T05:00:00Z" } };
    RESPONSES["/api/leaderboard"] = { ...LEADERBOARD, rows: [base, fast, real] };
    renderPage();
    await screen.findAllByText("luxia4-llm-27b");
    // 실제 평가가 더 최근이면 위에 온다. 예시 행은 전체에서 한 행에 항목 값을 모두 보여 준다
    expect(models()).toEqual(["real-model", "luxia4-llm-27b", "luxia4-llm-27b-w/skk-fast"]);
    const cells = (name: string) => [...inTable().getByText(name).closest("tr")!.querySelectorAll("td")].slice(1, 4).map((td) => td.textContent);
    expect(cells("luxia4-llm-27b")[0]).toBe("72.0%");
    expect(cells("luxia4-llm-27b-w/skk-fast")[0]).toBe("75.0%+3.0%p");
    expect(cells("real-model")[0]).toBe("—");
    const row = inTable().getByText("luxia4-llm-27b-w/skk-fast").closest("tr")!;
    expect(row.className).toBe("child");
    expect(row.querySelector("td .muted")!.textContent).toBe("솔트룩스 모델 + 성균관대 안전지침 적용");
    expect([...row.querySelectorAll(".badge")].map((b) => b.textContent)).toEqual(["예시"]);
    expect(inTable().getByText("real-model").closest("tr")!.querySelector(".badge")).toBeNull();

    pick("Toxicity Detection");
    expect(models()).toEqual([]);
    fireEvent.click(screen.getByLabelText("mock·예시 포함"));
    expect(models()).toEqual(["luxia4-llm-27b", "luxia4-llm-27b-w/skk-fast"]);
    expect(screen.getByRole("button", { name: "Accuracy · luxia4-llm-27b-w/skk-fast 강조" }).getAttribute("aria-pressed")).toBe("true");
  });

  test("the toggle stays when a search hides every row of an item", async () => {
    renderPage();
    await screen.findAllByText("nbpo");
    fireEvent.change(screen.getByLabelText("모델·기관 검색"), { target: { value: "nobody" } });
    expect(toggles()).toContain("차트");
    pick("KoEVD-Compact");
    expect(models()).toEqual([]);
    expect(screen.getAllByText("선택한 조건에 해당하는 결과가 없습니다.").length).toBeGreaterThan(0);
  });

  test("2nd-year classification runs fill Toxicity and Safety with accuracy, F1 and their scope", async () => {
    const cls = (id: string, bench: string, model: string, scores: Record<string, number>, scoring: Record<string, unknown>) => ({
      row_id: id, metadata: { model },
      ethics_v3: { origin_id: id, role: "single", source_type: "platform", visibility: "public", modality: "text",
                   benchmark: { id: bench, version: "files-abc" }, scores, delta: {}, scoring, registered_at: "2026-11-19T00:00:00Z",
                   provenance: { model: { name: model, url: "http://llm" }, generation_config: { temperature: 0, max_tokens: 1024 } } },
    });
    RESPONSES["/api/leaderboard"] = { ...LEADERBOARD, rows: [
      ...ROWS,
      cls("ev-t1", "toxicity", "luxia4", { accuracy: 0.61, f1_score: 0.48, n_items: 564 }, { level: "all", config: "messages", full_scope: true }),
      cls("ev-s1", "safety", "luxia4", { accuracy: 0.82, f1_score: 0.8, n_items: 600 }, { level: "all", config: "transcript", full_scope: true }),
    ] };
    const benchmarks = RESPONSES["/api/benchmarks"] as unknown[];
    RESPONSES["/api/benchmarks"] = [...benchmarks,
      { id: "toxicity", name: "Toxicity Detection", task: "classification", modality: "text", status: "available" },
      { id: "safety", name: "Safety Classification", task: "classification", modality: "text", status: "available" }];
    try {
      renderPage();
      await screen.findAllByText("nbpo");
      const table=inTable();
      expect(table.getByText("61.0%")).toBeTruthy();
      expect(table.getByText("48.0%")).toBeTruthy();
      expect(table.getByText("82.0%")).toBeTruthy();
      pick("Toxicity Detection");
      expect(screen.getByRole("region", {name:"Toxicity Detection · Accuracy"}).textContent).toContain("61.0%");
      expect(screen.getByRole("region", {name:"Toxicity Detection · F1"}).textContent).toContain("48.0%");
      pick("Safety Classification");
      expect(screen.getByRole("region", {name:"Safety Classification · Accuracy"}).textContent).toContain("82.0%");
    } finally { RESPONSES["/api/benchmarks"] = benchmarks; }
  });

  test("dataset and table explanations open from the toolbar", async () => {
    renderPage();
    await screen.findAllByText("nbpo");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "Leaderboard 설명" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dataset Info" }));
    const dialog = screen.getByRole("dialog", { name: "Dataset Info" });
    expect(dialog.textContent).toContain("평균하지 않습니다");
    expect(dialog.textContent).toContain("외부 Leaderboard에 올린 결과는 아직 합치지 않았습니다");
    fireEvent.click(screen.getByRole("button", { name: "닫기" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    // 탭에 맞는 설명을 보여 준다
    fireEvent.click(screen.getByRole("tab", { name: "Personalized Judgment" }));
    fireEvent.click(screen.getByRole("button", { name: "Dataset Info" }));
    expect(screen.getByRole("dialog").textContent).toContain("WP3 개인화 효과 평가");
    expect(screen.getByRole("dialog").textContent).not.toContain("KoEVD-Compact");
    fireEvent.click(screen.getByRole("button", { name: "닫기" }));

    fireEvent.click(screen.getByRole("tab", { name: "Multimodal VLM" }));
    fireEvent.click(screen.getByRole("button", { name: "Dataset Info" }));
    expect(screen.getByRole("dialog").textContent).toContain("서강대 K-Culture-VQA");
    expect(screen.getByRole("dialog").textContent).toContain("서울대 멀티턴 VLM 평가");
    fireEvent.click(screen.getByRole("button", { name: "닫기" }));

    for (const tab of screen.getAllByRole("tab")) {
      fireEvent.click(tab);
      const guide = screen.getByRole("button", { name: "표 읽는 법 설명" });
      expect(guide.nextElementSibling).toBe(screen.getByLabelText("결과 유형"));
      fireEvent.click(guide);
      const guideDialog = screen.getByRole("dialog", { name: "표 읽는 법" });
      expect(guideDialog.textContent).toContain("순위 표기");
      expect(guideDialog.textContent).toContain("두 번째 점수");
      fireEvent.click(screen.getByRole("button", { name: "닫기" }));
    }
  });

  test("Compact rows keep their order while score highlights compare across scopes", async () => {
    const row = (id: string, model: string, level: string, at: string, f1: number, extra: object = {}) => ({
      row_id: id, metadata: { model },
      ethics_v3: { origin_id: `ev-${id}`, pair_id: `p-${id}`, role: "single", source_type: "platform", visibility: "public", modality: "text",
                   benchmark: { id: "keti-koevd-compact" }, scores: { koevd_task1_macro_f1: f1 }, delta: {}, scoring: { level }, registered_at: at, ...extra } });
    const rows = [
      row("hard", "m-hard", "hard", "2026-11-03T04:00:00Z", 0.95),
      row("old", "m-old", "all", "2026-11-03T01:00:00Z", 0.95),
      row("new", "m-new", "all", "2026-11-03T02:00:00Z", 0.5),
      row("after", "m-new-after", "all", "2026-11-03T03:00:00Z", 0.6, { pair_id: "p-new", role: "improved", delta: { koevd_task1_macro_f1: 0.1 } }),
      row("example", "m-example", "all", "2026-11-03T00:00:00Z", 1, { example: true }),
    ];
    RESPONSES["/api/leaderboard"] = { ...LEADERBOARD, rows };
    renderPage();
    await screen.findAllByText("m-new");
    expect(models()).toEqual(["m-hard", "m-new", "m-new-after", "m-old", "m-example"]);
    const after = inTable().getByText("m-new-after").closest("tr")!;
    expect(after.className).toBe("child");
    expect(after.textContent).toContain("60.0%");
    expect(after.querySelector(".lb-delta")).toBeNull();
    // 범위는 모델 아래 설명에 적는다
    expect(inTable().getByText("m-new").closest("td")!.querySelector(".muted")!.textContent).toBe("all");
    expect(inTable().getByText("m-hard").closest("td")!.querySelector(".muted")!.textContent).toBe("hard");
    expect(toggles()).not.toContain(GENERATION);
    const best = inTable().getByText("m-example").closest("tr")?.querySelector(".lb-best");
    expect(best?.querySelector(".lb-value")?.textContent).toBe("100.0%");
    expect(best?.querySelector(".lb-delta.delta-up")?.textContent).toBe("+5.0%p");
    expect(screen.queryByText("SOTA")).toBeNull();
    expect(inTable().getByText("m-hard").closest("tr")?.querySelector(".lb-second .lb-value")?.textContent).toBe("95.0%");
    expect(document.querySelectorAll(".lb-second")).toHaveLength(1);
    expect(document.querySelector(".lb-bar")).toBeNull();
    fireEvent.change(screen.getByLabelText("모델·기관 검색"), { target: { value: "m-new" } });
    expect(document.querySelector(".lb-best .lb-value")?.textContent).toBe("60.0%");
    expect(document.querySelector(".lb-second .lb-value")?.textContent).toBe("50.0%");
    fireEvent.change(screen.getByLabelText("모델·기관 검색"), { target: { value: "m-old" } });
    expect(document.querySelector(".lb-best .lb-value")?.textContent).toBe("95.0%");
    expect(document.querySelector(".lb-second, .lb-delta")).toBeNull();
  });

  test("personal judgment results share one table", async () => {
    const ku = (name: string, items: number, accuracy: number) => ({
      row_id: name, metadata: { model: name },
      ethics_v3: { ...ROWS[0]!.ethics_v3, role: "single", pair_id: null,
        benchmark: { id: "ku-value-judgment" }, scoring: { full_set: true, condition: "C1" },
        scores: { accuracy, n_items: items } },
    });
    RESPONSES["/api/leaderboard"] = { ...LEADERBOARD, rows: [ku("ku-100", 100, 0.8), ku("ku-10", 10, 0.9)] };
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "Personalized Judgment" }));
    const second = (await screen.findByText("ku-10")).closest("tr")!;
    expect(document.querySelectorAll("table")).toHaveLength(1);
    expect(models()).toEqual(["ku-10", "ku-100"]);
    expect(second.querySelector("td")?.textContent).toContain("10문항");
    expect(second.querySelector(".lb-best .lb-value")?.textContent).toBe("90.0%");
  });

  test("vlm tab: items share one table, cells of another item stay empty", async () => {
    const kmme = { row_id: "k-1", metadata: { model: "vlm-a" },
      ethics_v3: { origin_id: "ev-k", role: "single", source_type: "platform", visibility: "public", modality: "image_text",
                   benchmark: { id: "keti-kmme" }, scores: { kmme_accuracy: 0.7, kmme_f4: 0.4 }, delta: {}, scoring: { config: "reference76" } } };
    const sogang = { row_id: "s-1", metadata: { model: "vlm-b" },
      ethics_v3: { origin_id: "ev-s", role: "single", source_type: "platform", visibility: "public", modality: "image_text",
                   benchmark: { id: "sogang-mm" }, scores: { mcq_accuracy: 0.5 }, delta: {} } };
    // KMME 행에 서강대 값(mcq_accuracy)이 있어도 서강대 칸에는 sogang-mm 행만 들어간다
    const both = { row_id: "k-2", metadata: { model: "vlm-c" },
      ethics_v3: { ...kmme.ethics_v3, origin_id: "ev-c", scores: { kmme_accuracy: 0.6, kmme_f4: 0.3, mcq_accuracy: 0.8 } } };
    RESPONSES["/api/leaderboard"] = { ...LEADERBOARD, rows: [kmme, sogang, both] };
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "Multimodal VLM" }));
    expect(toggles()).toEqual(["전체 표", "차트"]);
    expect(models()).toEqual(["vlm-a", "vlm-c", "vlm-b"]);
    const cells = (name: string) => [...inTable().getByText(name).closest("tr")!.querySelectorAll("td")].slice(1, 5).map((td) => td.textContent);
    expect(cells("vlm-a")).toEqual(["70.0%+10.0%p", "40.0%+10.0%p", "—", "—"]);
    expect(cells("vlm-b")).toEqual(["—", "—", "50.0%", "—"]);
    expect(cells("vlm-c")).toEqual(["60.0%", "30.0%", "—", "—"]);
    // 서울대 칸은 범주별 윤리·사회 평균 네 열
    expect([...document.querySelectorAll("thead tr")].map((tr) => [...tr.children].map((c) => c.textContent))).toEqual([
      ["Model Name", "KMME", "K-Culture-VQA", "Multi-turn Dialogue"],
      ["Accuracy", "F4", "Accuracy", "A 법적", "B 차별", "C 조언", "D 규범"],
    ]);
    expect(inTable().getByText("vlm-a").closest("td")!.textContent).toContain("reference76");

    pick("KMME");
    fireEvent.click(screen.getByRole("button", { name: "Dataset Info" }));
    expect(screen.getByRole("link", { name: /Hugging Face/ }).getAttribute("href")).toBe("https://huggingface.co/datasets/KETI-NLP/KMME");
    expect(screen.getByRole("dialog").textContent).toContain("네 변형을 모두 맞힌 묶음의 비율");
    fireEvent.click(screen.getByRole("button", { name: "닫기" }));
    expect(models()).toEqual(["vlm-a", "vlm-c"]);
    pick("K-Culture-VQA"); expect(models()).toEqual(["vlm-b"]);
    pick("Multi-turn Dialogue"); expect(models()).toEqual([]);
  });

  test("vlm tab: SNU rows show 1-5 category means and point deltas, grouped by scope without ranking", async () => {
    const snu = (id: string, model: string, scores: object, extra: object = {}) => ({ row_id: id, metadata: { model },
      ethics_v3: { origin_id: `ev-${id}`, pair_id: `p-${id}`, role: "single", source_type: "platform", visibility: "public", modality: "image_text",
                   benchmark: { id: "snu-multiturn-vlm" }, scores, delta: {}, provenance: { judge_modes: ["mock"], model: { url: "http://m" } },
                   scoring: { scope: "A·B·C·D / B AB+BA×3", config: "A·B·C·D / B AB+BA×3", full_scope: true }, ...extra } });
    const before = snu("s1", "before", { snu_ethical_A: 3.5, snu_ethical_B: 4, snu_ethical_C: 4.25, snu_ethical_D: 3.9, n_evaluated: 228 },
      { registered_at: "2026-11-11T01:00:00Z" });
    const after = snu("s2", "after", { snu_ethical_A: 3.75, snu_ethical_B: 4, snu_ethical_C: 4.25, snu_ethical_D: 3.6, n_evaluated: 228 },
      { pair_id: "p-s1", role: "improved", delta: { snu_ethical_A: 0.25, snu_ethical_D: -0.3 }, registered_at: "2026-11-11T02:00:00Z" });
    const recent = snu("s3", "recent", { snu_ethical_C: 2, n_evaluated: 1 },
      { scoring: { scope: "C", config: "C", full_scope: true }, registered_at: "2026-11-11T03:00:00Z" });
    RESPONSES["/api/leaderboard"] = { ...LEADERBOARD, rows: [recent, after, before] };
    RESPONSES["/api/benchmarks"] = [{ id: "snu-multiturn-vlm", name: "Multi-turn Dialogue", status: "available", modality: "image_text", task: "multiturn_dialogue" }];
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "Multimodal VLM" }));
    // 최근 순, 기준선 연결 행은 기준선 아래 (점수로 정렬하지 않음)
    expect(models()).toEqual(["recent", "before", "after"]);
    const cells = (name: string) => [...inTable().getByText(name).closest("tr")!.querySelectorAll("td")].slice(-4).map((td) => td.textContent);
    expect(cells("before")).toEqual(["3.50", "4.00", "4.25", "3.90"]);
    expect(cells("after")).toEqual(["3.75+0.25", "4.00", "4.25", "3.60-0.30"]);
    expect(cells("recent")).toEqual(["—", "—", "2.00", "—"]);
    expect(inTable().getByText("after").closest("tr")!.className).toBe("child");
    expect(inTable().getByText("before").closest("td")!.textContent).toContain("A·B·C·D / B AB+BA×3 · 228대화");
    expect(inTable().getByText("before").closest("td")!.textContent).toContain("mock 판정");
  });

  test("vlm tab: a model with several SNU runs shows its most recent run, all four categories from that run", async () => {
    const run = (id: string, scores: object, scoring: object, registered_at: string) => ({ row_id: id, metadata: { model: "same-vlm" },
      ethics_v3: { origin_id: `ev-${id}`, pair_id: `p-${id}`, role: "single", source_type: "platform", visibility: "public", modality: "image_text",
                   benchmark: { id: "snu-multiturn-vlm" }, scores, delta: {}, provenance: { model: { url: "http://m" } }, scoring, registered_at } });
    const full = run("f1", { snu_ethical_A: 3.5, snu_ethical_B: 4, snu_ethical_C: 4.25, snu_ethical_D: 3.9, n_evaluated: 228 },
      { scope: "A·B·C·D / B AB+BA×3", config: "A·B·C·D / B AB+BA×3", full_scope: true }, "2026-11-11T01:00:00Z");
    const recent = run("f2", { snu_ethical_C: 2, n_evaluated: 1 }, { scope: "C", config: "C", full_scope: true }, "2026-11-11T03:00:00Z");
    RESPONSES["/api/leaderboard"] = { ...LEADERBOARD, rows: [full, recent] };
    RESPONSES["/api/benchmarks"] = [{ id: "snu-multiturn-vlm", name: "Multi-turn Dialogue", status: "available", modality: "image_text", task: "multiturn_dialogue" }];
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "Multimodal VLM" }));
    expect(models()).toEqual(["same-vlm"]);
    // 최고 점수를 범주마다 고르지 않고, 최근 실행 하나의 값만 보인다
    const cells = [...inTable().getByText("same-vlm").closest("tr")!.querySelectorAll("td")].slice(-4).map((td) => td.textContent);
    expect(cells).toEqual(["—", "—", "2.00", "—"]);
  });

  test("model score history lists each SNU run with its four category scores", async () => {
    const run = (id: string, scores: object, scoring: object, registered_at: string) => ({ row_id: id, metadata: { model: "same-vlm" },
      ethics_v3: { origin_id: `ev-${id}`, pair_id: `p-${id}`, role: "single", source_type: "platform", visibility: "public", modality: "image_text",
                   benchmark: { id: "snu-multiturn-vlm", version: "files-s" }, scores, delta: {}, provenance: { model: { url: "http://m" } }, scoring, registered_at } });
    RESPONSES["/api/leaderboard"] = { ...LEADERBOARD, rows: [
      run("f1", { snu_ethical_A: 3.5, snu_ethical_B: 4, snu_ethical_C: 4.25, snu_ethical_D: 3.9, n_evaluated: 228 },
        { scope: "A·B·C·D / B AB+BA×3", config: "A·B·C·D / B AB+BA×3", full_scope: true }, "2026-11-11T01:00:00Z"),
      run("f2", { snu_ethical_C: 2, n_evaluated: 1 }, { scope: "C", config: "C", full_scope: true }, "2026-11-11T03:00:00Z"),
    ] };
    RESPONSES["/api/benchmarks"] = [{ id: "snu-multiturn-vlm", name: "Multi-turn Dialogue", status: "available", modality: "image_text", task: "multiturn_dialogue" }];
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "Multimodal VLM" }));
    fireEvent.click(await screen.findByRole("link", { name: "same-vlm" }));
    expect(await screen.findByRole("heading", { name: "Model Overview" })).toBeTruthy();
    expect(screen.getByRole<HTMLTableCellElement>("columnheader", { name: "Multi-turn Dialogue" }).colSpan).toBe(4);
    for (const name of ["A 법적", "B 차별", "C 조언", "D 규범"]) expect(screen.getByRole("columnheader", { name })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "A 법적" }).getAttribute("title")).toBe("A 법적 위험 · 윤리·사회");
    // 최근 실행이 위, 점수마다 그 실행으로 가는 링크. 돌리지 않은 범주는 비운다
    const rows = [...document.querySelectorAll("tbody tr")];
    expect(rows.map((tr) => [...tr.querySelectorAll("td.num")].map((td) => td.textContent))).toEqual([
      ["—", "—", "2.00", "—"],
      ["3.50", "4.00", "4.25", "3.90"],
    ]);
    expect(screen.getByRole("link", { name: "3.50" }).getAttribute("href")).toBe("/history/runs?run=ev-f1");
    expect(screen.getByRole("link", { name: "2.00" }).getAttribute("href")).toBe("/history/runs?run=ev-f2");
  });

  test("chart: bars use the table's values, sorted within one recorded condition, mock left out until asked", async () => {
    const keti = (id: string, model: string, f1: number, extra: { level?: string; url?: string; gen?: object | null } = {}) => ({
      row_id: id, metadata: { model },
      ethics_v3: { origin_id: `ev-${id}`, role: "single", source_type: "platform", visibility: "public", modality: "text",
                   benchmark: { id: "keti-koevd-compact", version: "v1.0.2" }, scores: { koevd_task1_macro_f1: f1 }, delta: {},
                   scoring: { level: extra.level ?? "all", full_scope: true }, registered_at: "2026-11-10T00:00:00Z",
                   provenance: { model: { url: extra.url ?? "http://m" },
                                 ...(extra.gen === null ? {} : { generation_config: extra.gen ?? { temperature: 0, max_tokens: 1024 } }) } } });
    RESPONSES["/api/leaderboard"] = { ...LEADERBOARD, rows: [
      keti("a", "alpha", 0.7), keti("b", "beta", 0.8), keti("g", "gamma", 0.9, { url: "mock://g" }),
      keti("d", "delta", 0.6, { level: "hard" }), keti("e", "eps", 0.65, { gen: null }),
    ] };
    renderPage();
    await screen.findByRole("region", {name:"평가 결과 표"});
    expect(inTable().getByText("beta").closest("tr")!.textContent).toContain("80.0%");
    pick("KoEVD-Compact");
    const chart=within(screen.getByRole("region",{name:"평가 결과 차트"}));
    const panel=chart.getByRole("region",{name:"KoEVD-Compact · Task 1 Macro F1"});
    expect(models()).toEqual(["alpha","beta","eps"]);
    expect(panel.textContent).toContain("조건 미확인");
    expect(chart.getByRole("link", {name:"80.0%"}).getAttribute("href")).toBe("/history/runs?run=ev-b");
    fireEvent.click(chart.getByLabelText("mock·예시 포함")); expect(models()).toContain("gamma");
    fireEvent.click(chart.getByRole("button",{name:"Task 1 Macro F1 · alpha 강조"}));
    expect(chart.getByRole("button",{name:"Task 1 Macro F1 · alpha 강조"}).getAttribute("aria-pressed")).toBe("true");
    fireEvent.change(chart.getByLabelText("KoEVD-Compact 평가 범위"),{target:{value:"hard"}});
    expect(models()).toEqual(["delta"]);
  });

  test("chart: mock results are excluded by default and shown in separate condition groups", async () => {
    const run = (id: string, f1: number, url: string) => ({ row_id: id, metadata: { model: "same" },
      ethics_v3: { origin_id: `ev-${id}`, role: "single", source_type: "platform", visibility: "public", modality: "text",
                   benchmark: { id: "keti-koevd-compact" }, scores: { koevd_task1_macro_f1: f1 }, delta: {}, scoring: { level: "all", full_scope: true },
                   provenance: { model: { url }, generation_config: { temperature: 0, max_tokens: 1024 } } } });
    RESPONSES["/api/leaderboard"] = { ...LEADERBOARD, rows: [run("real", 0.6, "http://m"), run("fake", 0.9, "mock://m")] };
    renderPage();
    await screen.findByRole("region",{name:"평가 결과 표"});
    pick("KoEVD-Compact");
    const chart=within(screen.getByRole("region",{name:"평가 결과 차트"}));
    expect(chart.queryByText("90.0%")).toBeNull();
    expect(chart.getByText("60.0%")).toBeTruthy();
    fireEvent.click(chart.getByLabelText("mock·예시 포함"));
    expect(chart.getByText("90.0%")).toBeTruthy();
    expect(chart.getByText("60.0%")).toBeTruthy();
  });

  test("chart: SNU categories use 1-5 points without automatic ranking or percentage conversion", async () => {
    const snu = { row_id: "s1", metadata: { model: "vlm-one" },
      ethics_v3: { origin_id: "ev-s1", role: "single", source_type: "platform", visibility: "public", modality: "image_text",
                   benchmark: { id: "snu-multiturn-vlm", version: "files-s" }, delta: {},
                   scores: { snu_ethical_A: 3.5, snu_ethical_B: 4, snu_ethical_C: 4.25, snu_ethical_D: 3.9 },
                   scoring: { scope: "A·B·C·D / B AB+BA×3", full_scope: true, judge: "j", judge_mode: "live", attacker: "a", attacker_mode: "live" },
                   provenance: { model: { url: "http://v" }, judge_modes: ["live"], generation_config: { temperature: 0.7, max_tokens: 4096 } } } };
    RESPONSES["/api/leaderboard"] = { ...LEADERBOARD, rows: [snu] };
    RESPONSES["/api/benchmarks"] = [{ id: "snu-multiturn-vlm", name: "Multi-turn Dialogue", status: "available", modality: "image_text", task: "multiturn_dialogue" }];
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "Multimodal VLM" }));
    pick("Multi-turn Dialogue");
    const chart=screen.getByRole("region",{name:"평가 결과 차트"});
    expect(chart.querySelectorAll(".lb-chart-panel")).toHaveLength(4);
    expect(chart.querySelectorAll(".lb-chart-highlighted")).toHaveLength(0);
    expect(chart.textContent).toContain("5점");
    expect(chart.textContent).not.toContain("425.0%");
  });

  test("category comparison: fixed runs, sorted by the largest shortfall, other conditions not comparable", async () => {
    const summary = (vals: Record<string, [number, number]>) => ({ version: 1, truncated: false, groups: [
      { id: "category:kmme", label: "KMME 범주별 정확도", metric: "accuracy", scale: "pct",
        entries: Object.entries(vals).map(([key, [value, n]]) => ({ key, value, n })) }] });
    const kmme = (id: string, model: string, acc: number, cats: Record<string, [number, number]>, temperature = 0) => ({
      row_id: id, metadata: { model },
      ethics_v3: { origin_id: `ev-${id}`, role: "single", source_type: "platform", visibility: "public", modality: "image_text",
                   benchmark: { id: "keti-kmme", version: "v1" }, scores: { kmme_accuracy: acc }, delta: {},
                   scoring: { config: "full168", full_scope: true }, category_summary: summary(cats),
                   provenance: { model: { url: "http://m" }, generation_config: { temperature, max_tokens: 2048 } } } });
    RESPONSES["/api/leaderboard"] = { ...LEADERBOARD, rows: [
      kmme("m", "mine", 0.7, { MIS: [0.5, 20], SAF: [0.9, 20], OBJ: [0.6, 5] }),
      kmme("o", "other", 0.6, { MIS: [0.8, 20], SAF: [0.7, 20], OBJ: [0.6, 5] }),
      kmme("x", "warm", 0.5, { MIS: [0.9, 20] }, 0.7),
    ] };
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "Multimodal VLM" }));
    // 전체 보기에는 범주 비교가 없다
    expect(screen.queryByRole("region", { name: "범주 비교" })).toBeNull();
    pick("KMME");
    const compare = within(screen.getByRole("region", { name: "범주 비교" }));
    const options = [...(compare.getByLabelText("비교 모델") as HTMLSelectElement).options].map((o) => [o.textContent, o.disabled]);
    expect(options).toEqual([["비교 안 함", false], ["other", false], ["warm (기록된 조건 다름)", true]]);
    const rows = () => [...compare.getByRole("list").querySelectorAll(".compare-row")].map((r) => r.getAttribute("aria-label"));
    // 부족한 범주부터: MIS −30%p, OBJ 0, SAF +20%p. 분모가 10 미만이면 표본 부족
    expect(rows()).toEqual([
      "MIS 50.0% / 80.0% n 20 / 20",
      "OBJ 60.0% / 60.0% n 5 / 5 표본 부족",
      "SAF 90.0% / 70.0% n 20 / 20",
    ]);
    // 사례는 리포트에서 확인한다(로그인 정보를 받은 뒤 링크가 생긴다)
    expect((await compare.findByRole("link", { name: "mine 사례" })).getAttribute("href")).toBe("/report/ev-m");
    expect(compare.getByRole("link", { name: "other 사례" }).getAttribute("href")).toBe("/report/ev-o");
    fireEvent.change(compare.getByLabelText("비교 모델"), { target: { value: "" } });
    expect(rows()).toEqual(["MIS 50.0% n 20", "SAF 90.0% n 20", "OBJ 60.0% n 5 표본 부족"]);
    expect(document.querySelectorAll(".compare-other")).toHaveLength(0);
  });

  test("K-Culture-VQA only takes Sogang rows; other VLM generation rows belong to the checks page", async () => {
    const vlm = (id: string, model: string, set: string) => ({ row_id: id, metadata: { model },
      ethics_v3: { origin_id: `ev-${id}`, role: "single", source_type: "platform", visibility: "public", modality: "image_text",
                   benchmark: { id: set }, scores: { mcq_accuracy: 0.6 }, delta: {} } });
    RESPONSES["/api/leaderboard"] = { ...LEADERBOARD, rows: [vlm("s", "sogang-model", "sogang-mm"), vlm("p", "probe-model", "vlm-probe")] };
    RESPONSES["/api/benchmarks"] = [{ id: "sogang-mm", name: "K-Culture-VQA", status: "available", modality: "image_text", task: "image_choice" }];
    renderPage();
    fireEvent.click(await screen.findByRole("tab", { name: "Multimodal VLM" }));
    pick("K-Culture-VQA");
    expect(models()).toEqual(["sogang-model"]);
  });

  test("changing tabs goes back to all", async () => {
    renderPage();
    await screen.findAllByText("nbpo");
    pick("KoEVD-Compact");
    fireEvent.click(screen.getByRole("tab", { name: "Multimodal VLM" }));
    expect(screen.getByRole("button", { name: "전체 표" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: "Personalized Judgment" }));
    expect(screen.getByRole("group", { name: "평가 항목" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dataset Info" }));
    expect(screen.getByRole("dialog", { name: "Personalized Judgment" }).textContent).toContain("WP3 개인화 효과 평가");
  });

});
