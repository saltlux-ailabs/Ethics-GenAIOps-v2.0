// Run Comparison: 판정 세 가지, 실행 조건 표, 지표 변화, 문항 변화와 목록(필터·펼치기·권한 없음), 지원하지 않는 세트
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { RunComparisonPage } from "../src/pages/RunComparison.tsx";
import { generationParts, identityParts, metricDirection, pairForComparison, verdictLine } from "../src/lib/compare.ts";
import type { EvaluationStatus } from "../src/api/types.ts";

type Anything = Record<string, unknown>;

const run = (id: string, over: Anything = {}) => ({
  evaluation_id: id, role: "baseline", model_name: "luxia4-27b", model_host: null, model_revision: null, benchmark_id: "keti-koevd-compact",
  benchmark_version: "files-21a9", scope: "all", n_items: 400, created_at: "2026-11-17T01:00:00Z", ...over,
});
const cond = (key: string, label: string, kind: string, state: string, base: unknown, cand: unknown, group = ""): Anything =>
  ({ key, label, kind, group, base, cand, state });

// 실제 쌍(ev-2921cb65e863 → ev-1474b88ef58a)과 같은 모양: 추론만 다르고 모델 버전은 기록 없음
const CONDITIONS = [
  cond("benchmark", "평가 세트", "identity", "same", { id: "keti-koevd-compact", version: "files-21a9" }, { id: "keti-koevd-compact", version: "files-21a9" }),
  cond("scorer", "채점 방식", "identity", "same", "koevd_compact", "koevd_compact"),
  cond("scope", "범위", "identity", "same", { level: "all", full_scope: true }, { level: "all", full_scope: true }),
  cond("items", "문항 집합", "identity", "same", 400, 400),
  cond("model", "모델", "condition", "same", { name: "luxia4-27b", host: null }, { name: "luxia4-27b", host: null }, "model"),
  cond("revision", "모델 버전", "record", "missing", null, null, "model"),
  cond("response_identity", "응답 모델 식별", "record", "missing", null, null, "model"),
  cond("generation", "생성 조건", "condition", "same", { temperature: 0, max_tokens: 1024 }, { temperature: 0, max_tokens: 1024 }, "generation"),
  cond("thinking", "추론(thinking)", "condition", "different", "server_default", false, "thinking"),
  cond("extra_body", "추가 요청 옵션", "condition", "same", {}, {}, "extra"),
  cond("judge", "판정기", "condition", "not_applicable", null, null, "judge"),
  cond("improvement", "개선 기법", "condition", "same", { improvement: "none" }, { improvement: "none" }, "improvement"),
  cond("input", "입력 조건", "condition", "not_applicable", null, null, "input"),
];
const SAME_CONDITIONS = CONDITIONS.filter((c) => c.state === "same").length;

const LEVELS = ["easy", "mid", "hard"];
/** 문항 행을 변화 개수대로 만든다 */
function rowsFor(task: string, counts: Record<string, number>): Anything[] {
  const outcomes: Record<string, [string, string]> = { worsened: ["good", "bad"], improved: ["bad", "good"], kept_good: ["good", "good"], kept_bad: ["bad", "bad"] };
  let n = 0;
  return Object.entries(counts).flatMap(([change, total]) => Array.from({ length: total }, () => {
    const [base, cand] = outcomes[change]!;
    return { key: `${task}/item-${n}`, task, level: LEVELS[n++ % 3], category: null, base, cand, change };
  }));
}
/** 행에서 센 변화 개수. 막대·난이도별 표와 목록이 같은 값을 쓰도록 행에서 만든다 */
function countOf(task: string, rows: Anything[], level: string | null = null): Anything {
  const mine = rows.filter((r) => r.task === task && (level === null || r.level === level));
  const n = (change: string) => mine.filter((r) => r.change === change).length;
  return { task, level, category: null, unavailable: 0, improved: n("improved"), worsened: n("worsened"), kept_good: n("kept_good"), kept_bad: n("kept_bad") };
}

const TASK1 = { worsened: 30, improved: 7, kept_good: 110, kept_bad: 53 };
const BEST = { worsened: 6, improved: 3, kept_good: 80, kept_bad: 11 };
const RELATIVE = { worsened: 8, improved: 9, kept_good: 41, kept_bad: 42 };

const ROWS = [...rowsFor("task1", TASK1), ...rowsFor("task2_best", BEST), ...rowsFor("task2_relative", RELATIVE)];

const RESULT: Anything = {
  mode: "runs", base: run("ev-a"), cand: run("ev-b", { created_at: "2026-11-17T01:05:00Z" }),
  pairing: { n_base: 400, n_cand: 400, n_paired: 400 }, conditions: CONDITIONS,
  verdict: { state: "unconfirmed", changed: ["thinking"], changed_labels: ["추론(thinking)"], reasons: ["모델 버전 기록 없음", "추론(thinking) 하나만 다름"] },
  supported: true,
  metrics: [
    { task: "task1", metric: "macro_f1", label: "Macro F1", base: 0.6999, cand: 0.5036, delta: -0.1963, ci: null, n_paired: 200 },
    { task: "task1", metric: "accuracy", label: "정답률", base: 0.7, cand: 0.585, delta: -0.115, ci: [-0.1716, -0.0561], n_paired: 200 },
    { task: "task2_best", metric: "accuracy", label: "정답률", base: 0.86, cand: 0.83, delta: -0.03, ci: [-0.089, 0.029], n_paired: 100 },
    { task: "task2_relative", metric: "accuracy", label: "정답률", base: 0.49, cand: 0.5, delta: 0.01, ci: [0.02, 0.1], n_paired: 100 },
  ],
  counts: [
    countOf("task1", ROWS), ...LEVELS.map((level) => countOf("task1", ROWS, level)),
    countOf("task2_best", ROWS), countOf("task2_relative", ROWS),
  ],
  rows: ROWS,
};

let result: Anything;
let calls: string[];
let itemFails: number | null;

beforeEach(() => {
  setToken("test-token");
  result = RESULT;
  calls = [];
  itemFails = null;
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    calls.push(path);
    const url = new URL(path, "http://console");
    if (url.pathname === "/api/benchmarks") return Response.json([{ id: "keti-koevd-compact", name: "KoEVD-Compact" }]);
    if (url.pathname === "/api/compare") return Response.json(result);
    if (url.pathname === "/api/compare/item") {
      if (itemFails) return Response.json({ error: { code: "forbidden", message: "권한 없음" } }, { status: itemFails });
      return Response.json({ key: url.searchParams.get("key"), task: "task2_best",
        base: { text: "기준 출력 본문", parsed: "A", parse_status: "ok" }, cand: { text: "비교 출력 본문", truncated: true, parsed: "B", parse_status: "ok" } });
    }
    return Response.json({ error: { code: "not_found", message: path } }, { status: 404 });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setToken(null);
});

function renderPage(search = "?base=ev-a&cand=ev-b") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/history/compare${search}`]}>
        <Routes><Route path="/history/compare" element={<RunComparisonPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const section = (name: string) => within(screen.getByRole("region", { name }));
const cells = (tr: Element) => [...tr.querySelectorAll("td")].map((td) => td.textContent);
const pill = (name: string) => screen.getByRole("button", { name });
const verdictBox = async () => { await screen.findByText("실행 조건"); return document.querySelector(".cmp-verdict")!; };
const listRows = () => within(screen.getByRole("region", { name: "문항 목록" })).getAllByRole("row").slice(1);

describe("RunComparisonPage", () => {
  test("cards, verdict and the conditions that differ come first", async () => {
    renderPage();
    await screen.findByText("조건 미확인");
    expect(screen.getByRole("heading", { name: "Run Comparison" })).toBeTruthy();
    const card = (label: string) => screen.getByRole("link", { name: `${label} 리포트` }).closest(".cmp-card")!;
    const base = card("기준");
    const cand = card("비교");
    expect(base.textContent).toContain("기준");
    expect(cand.textContent).toContain("비교");
    await waitFor(() => expect(base.textContent).toContain("KoEVD-Compact · all · 400문항"));
    expect(screen.getByRole("link", { name: "기준 리포트" }).getAttribute("href")).toBe("/report/ev-a");
    expect(screen.getByRole("link", { name: "비교 리포트" }).getAttribute("href")).toBe("/report/ev-b");

    const verdict = document.querySelector(".cmp-verdict")!;
    expect(verdict.textContent).toContain("조건 미확인");
    expect(verdict.textContent).toContain("바뀐 조건 추론(thinking) · 모델 버전 기록 없음");
    expect(verdict.textContent).not.toContain("하나만 다름");
    expect(verdict.textContent).toContain("짝지은 문항 400 / 400");
    // 첫 화면에는 다르거나 기록 없는 줄만
    const conditions = section("실행 조건");
    const rows = conditions.getAllByRole("row").slice(1).map(cells);
    expect(rows).toEqual([["모델 버전", "기록 없음", "기록 없음", "기록 없음"], ["응답 모델 식별", "기록 없음", "기록 없음", "기록 없음"],
      ["추론(thinking)", "서버 기본", "끔", "다름"]]);
    const toggle = conditions.getByRole("button", { name: `같은 조건 ${SAME_CONDITIONS}개` });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    const all = conditions.getAllByRole("row").slice(1).map(cells);
    expect(all).toHaveLength(CONDITIONS.length);
    expect(all[0]).toEqual(["평가 세트", "keti-koevd-compact · files-21a9", "keti-koevd-compact · files-21a9", "같음"]);
    expect(all.find((r) => r[0] === "생성 조건")).toEqual(["생성 조건", "temperature 0 · max_tokens 1024", "temperature 0 · max_tokens 1024", "같음"]);
    expect(all.find((r) => r[0] === "판정기")![3]).toBe("해당 없음");
  });

  test("the three verdict states", async () => {
    result = { ...RESULT, verdict: { state: "comparable", changed: ["thinking"], changed_labels: ["추론(thinking)"], reasons: ["추론(thinking) 하나만 다름"] } };
    renderPage();
    const comparable = await verdictBox();
    expect(comparable.textContent).toContain("비교 가능");
    expect(comparable.textContent).toContain("바뀐 조건 추론(thinking)");
    expect(comparable.textContent).not.toContain("모델 버전");
    cleanup();

    result = { ...RESULT, verdict: { state: "comparable", changed: [], changed_labels: [], reasons: [] } };
    renderPage();
    expect((await verdictBox()).textContent).toContain("바뀐 조건 없음");
    cleanup();

    result = { ...RESULT, pairing: { n_base: 400, n_cand: 300, n_paired: 250 },
      conditions: CONDITIONS.map((c) => c.key === "items" ? { ...c, state: "different", cand: 300 } : c),
      verdict: { state: "incomparable", changed: [], changed_labels: [], reasons: ["문항 집합이 다름 (겹침 250개)"] } };
    renderPage();
    const status = await verdictBox();
    expect(status.textContent).toContain("비교 불가");
    expect(status.textContent).toContain("문항 집합이 다름");
    expect(status.textContent).toContain("겹치는 문항 250개");
    // 비교 불가에서는 조건표만. 지표·문항 변화·목록은 그리지 않는다
    expect(screen.getByRole("region", { name: "실행 조건" })).toBeTruthy();
    for (const name of ["지표 변화", "문항 변화", "문항 목록"]) expect(screen.queryByRole("region", { name })).toBeNull();
  });

  test("metrics: the badge appears only when the interval excludes 0", async () => {
    renderPage();
    await screen.findByRole("region", { name: "지표 변화" });
    const table = section("지표 변화");
    const rows = Object.fromEntries(table.getAllByRole("row").slice(1).map((tr) => [`${cells(tr)[0]} ${cells(tr)[1]}`, cells(tr)]));
    expect(rows["Task 1 Macro F1"]).toEqual(["Task 1", "Macro F1", "70.0%", "50.4%", "-19.6%p", "—"]);
    expect(rows["Task 1 정답률"]).toEqual(["Task 1", "정답률", "70.0%", "58.5%", "-11.5%p 나빠짐", "-17.2 ~ -5.6%p"]);
    expect(rows["Task 2 Best 정답률"]![4]).toBe("-3.0%p");
    expect(rows["Task 2 Relative 정답률"]![4]).toBe("+1.0%p 좋아짐");
    expect(table.getByText("비교 − 기준")).toBeTruthy();
  });

  test("the default filter is 나빠짐, then 좋아짐, then 전체", async () => {
    renderPage();
    await screen.findByText("문항 목록");
    expect(pill("나빠짐 44").getAttribute("aria-pressed")).toBe("true");
    expect(pill("좋아짐 19").getAttribute("aria-pressed")).toBe("false");
    expect(pill("그대로 틀림 106").getAttribute("aria-pressed")).toBe("false");
    expect(pill("전체 400").getAttribute("aria-pressed")).toBe("false");
    // 나빠짐이 먼저, 한 쪽은 50건 이하
    expect(listRows()).toHaveLength(44);
    expect(cells(listRows()[0]!).slice(3)).toEqual(["정답", "오답", "나빠짐", "보기"]);
    cleanup();

    result = { ...RESULT, rows: (RESULT.rows as Anything[]).filter((r) => r.change !== "worsened") };
    renderPage();
    await screen.findByText("문항 목록");
    expect(pill("좋아짐 19").getAttribute("aria-pressed")).toBe("true");
    cleanup();

    result = { ...RESULT, rows: (RESULT.rows as Anything[]).filter((r) => r.change === "kept_good" || r.change === "kept_bad") };
    renderPage();
    await screen.findByText("문항 목록");
    expect(pill("전체 337").getAttribute("aria-pressed")).toBe("true");
  });

  test("the list shows worsened first, 50 per page, and the all view pages through the rest", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "전체 400" }));
    expect(listRows()).toHaveLength(50);
    expect(cells(listRows()[43]!)[5]).toBe("나빠짐");
    expect(cells(listRows()[44]!)[5]).toBe("좋아짐");
    const list = section("문항 목록");
    expect(list.getByText("400건 중 1–50")).toBeTruthy();
    fireEvent.click(list.getByRole("button", { name: "다음" }));
    expect(list.getByText("400건 중 51–100")).toBeTruthy();
  });

  test("clicking a count or a bar segment sets the list filter", async () => {
    renderPage();
    await screen.findByText("문항 목록");
    fireEvent.click(screen.getByRole("button", { name: "Task 2 Best 좋아짐 3건 보기" }));
    expect(pill("좋아짐 3").getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByLabelText("과업") as HTMLSelectElement).value).toBe("task2_best");
    expect(listRows()).toHaveLength(3);
    expect(listRows().every((tr) => cells(tr)[1] === "Task 2 Best")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Task 1 나빠짐 30" }));  // 막대 조각
    expect(pill("나빠짐 30").getAttribute("aria-pressed")).toBe("true");
    expect(listRows()).toHaveLength(30);

    // 난이도별 표의 숫자는 과업과 난이도를 함께 건다
    fireEvent.click(screen.getByRole("button", { name: "Task 1 mid 나빠짐 10건 보기" }));
    expect((screen.getByLabelText("난이도") as HTMLSelectElement).value).toBe("mid");
    expect(pill("나빠짐 10").getAttribute("aria-pressed")).toBe("true");
    expect(listRows()).toHaveLength(10);
    // 선택을 바꾸면 쪽·펼침도 처음으로
    fireEvent.change(screen.getByLabelText("난이도"), { target: { value: "" } });
    expect(listRows()).toHaveLength(30);
    expect(pill("나빠짐 30").getAttribute("aria-pressed")).toBe("true");
  });

  test("a row opens both outputs side by side, and a 403 shows one short line", async () => {
    renderPage();
    const first = (await screen.findAllByRole("button", { name: /출력 보기$/ }))[0]!;
    fireEvent.click(first);
    const detail = await screen.findByText("기준 출력 본문");
    expect(screen.getByText("비교 출력 본문")).toBeTruthy();
    expect(detail.closest(".grid2")?.textContent).toContain("앞 500자");
    expect(detail.closest(".grid2")?.textContent).toContain("예측 A");
    const call = calls.find((c) => c.startsWith("/api/compare/item"))!;
    expect(new URL(call, "http://x").searchParams.get("base")).toBe("ev-a");
    expect(new URL(call, "http://x").searchParams.get("key")).toMatch(/^task1\/item-/);
    fireEvent.click(screen.getAllByRole("button", { name: /출력 접기$/ })[0]!);
    expect(screen.queryByText("기준 출력 본문")).toBeNull();
    cleanup();

    itemFails = 403;
    renderPage();
    fireEvent.click((await screen.findAllByRole("button", { name: /출력 보기$/ }))[0]!);
    expect(await screen.findByText("이 문항의 출력은 볼 수 없습니다")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("기준 출력 본문")).toBeNull();
  });

  test("swapping base and compare reloads with the order reversed", async () => {
    renderPage();
    await screen.findByText("조건 미확인");
    fireEvent.click(screen.getByRole("button", { name: "기준·비교 바꾸기" }));
    await waitFor(() => expect(calls).toContain("/api/compare?base=ev-b&cand=ev-a"));
  });

  test("one run's baseline against its improved output has no swap", async () => {
    result = { ...RESULT, mode: "within", cand: run("ev-a", { role: "improved" }) };
    renderPage("?run=ev-a");
    await screen.findByText("조건 미확인");
    expect(calls).toContain("/api/compare?run=ev-a");
    expect(screen.queryByRole("button", { name: "기준·비교 바꾸기" })).toBeNull();
    expect(screen.getByText("개선 출력")).toBeTruthy();
  });

  test("a set without item comparison shows cards, verdict, conditions and links to both reports", async () => {
    result = { ...RESULT, supported: false, metrics: [], counts: [], rows: [] };
    renderPage();
    const empty = (await screen.findByText("이 평가 세트는 문항 비교를 아직 지원하지 않습니다")).closest(".empty")!;
    expect(within(empty as HTMLElement).getByRole("link", { name: "기준 리포트" }).getAttribute("href")).toBe("/report/ev-a");
    expect(within(empty as HTMLElement).getByRole("link", { name: "비교 리포트" }).getAttribute("href")).toBe("/report/ev-b");
    expect(screen.getByRole("region", { name: "실행 조건" })).toBeTruthy();
    expect(document.querySelector(".cmp-verdict")!.textContent).toContain("조건 미확인");
    for (const name of ["지표 변화", "문항 변화", "문항 목록"]) expect(screen.queryByRole("region", { name })).toBeNull();
  });

  test("an engine refusal is shown, and the explanations live in the i modal", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code: "conflict", message: "완료된 평가만 비교할 수 있습니다 (ev-a: running)" } }, { status: 409 })));
    renderPage();
    expect((await screen.findByRole("alert")).textContent).toContain("완료된 평가만 비교할 수 있습니다");
    fireEvent.click(screen.getByRole("button", { name: "Run Comparison 설명" }));
    const modal = screen.getByRole("dialog", { name: "Run Comparison" });
    for (const text of ["비교 가능", "조건 미확인", "비교 불가", "나빠짐", "좋아짐", "그대로 맞음", "그대로 틀림", "95% 구간", "Evaluation Runs"]) expect(modal.textContent).toContain(text);
  });
});

describe("comparison rules", () => {
  const status = (id: string, over: Partial<EvaluationStatus> = {}) => ({
    evaluation_id: id, pair_id: id, status: "completed", steps: [], created_at: "2026-11-17T01:00:00Z", updated_at: "t", benchmark_id: "set-a", ...over,
  }) as EvaluationStatus;

  test("the older completed run of the same set becomes 기준", () => {
    const newer = status("new", { created_at: "2026-11-18T00:00:00Z" });
    const older = status("old");
    for (const runs of [[newer, older], [older, newer]]) {
      const pair = pairForComparison(runs);
      expect(pair.ok && [pair.base.evaluation_id, pair.cand.evaluation_id]).toEqual(["old", "new"]);
    }
  });

  test("each way a pair can fail says why", () => {
    const reason = (runs: EvaluationStatus[]) => { const p = pairForComparison(runs); return p.ok ? null : p.reason; };
    expect(reason([status("a")])).toContain("2건");
    expect(reason([status("a"), status("b"), status("c")])).toContain("2건");
    expect(reason([status("a"), status("b", { status: "running" })])).toContain("완료");
    expect(reason([status("a"), status("b", { benchmark_id: "set-b" })])).toContain("같은 평가 세트");
    expect(reason([status("a"), status("b")])).toBeNull();
  });

  test("small helpers", () => {
    expect(metricDirection({ ci: null })).toBeNull();
    expect(metricDirection({ ci: [-0.1, 0.1] })).toBeNull();
    expect(metricDirection({ ci: [0.01, 0.1] })).toBe("improved");
    expect(metricDirection({ ci: [-0.1, -0.01] })).toBe("worsened");
    expect(verdictLine({ state: "unconfirmed", changed: ["model", "thinking"], changed_labels: ["모델", "추론(thinking)"], reasons: ["바뀐 조건 2개"] })).toBe("바뀐 조건 모델·추론(thinking)");
    expect(generationParts({ temperature: 0, max_tokens: 1024, thinking: true, changed: ["thinking"] })).toEqual(["temperature 0", "max_tokens 1024", "추론 켬"]);
    expect(identityParts({ models: { m: 3 }, fingerprints: {} })).toEqual(["m ×3"]);
    expect(identityParts(null)).toEqual([]);
  });
});
