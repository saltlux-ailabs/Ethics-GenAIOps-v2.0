// Run Comparison: 판정 세 가지, 실행 조건 표, 지표 변화, 문항 변화와 목록(필터·펼치기·권한 없음), 지원하지 않는 세트
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { RunComparisonPage } from "../src/pages/RunComparison.tsx";
import { compareEntries, extraWithoutThinking, generationParts, identityParts, intervalText, metricDirection, metricName, pairForComparison, requestedThinking, thinkingText } from "../src/lib/compare.ts";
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
// 처음에는 다름·기록 없음 줄만 보이고, 나머지(같음·해당 없음)는 펼치면 나온다
const REST_CONDITIONS = CONDITIONS.filter((c) => c.state === "same" || c.state === "not_applicable").length;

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
function countOf(task: string, rows: Anything[], level: string | null = null, invalid: [number, number] = [0, 0]): Anything {
  const mine = rows.filter((r) => r.task === task && (level === null || r.level === level));
  const n = (change: string) => mine.filter((r) => r.change === change).length;
  return { task, level, category: null, unavailable: 0, improved: n("improved"), worsened: n("worsened"), kept_good: n("kept_good"), kept_bad: n("kept_bad"),
    base_invalid: invalid[0], cand_invalid: invalid[1] };
}

const TASK1 = { worsened: 30, improved: 7, kept_good: 110, kept_bad: 53 };
const BEST = { worsened: 6, improved: 3, kept_good: 80, kept_bad: 11 };
const RELATIVE = { worsened: 8, improved: 9, kept_good: 41, kept_bad: 42 };

const ROWS = [...rowsFor("task1", TASK1), ...rowsFor("task2_best", BEST), ...rowsFor("task2_relative", RELATIVE)];

const RESULT: Anything = {
  mode: "runs", base: run("ev-a"), cand: run("ev-b", { created_at: "2026-11-17T01:05:00Z" }),
  pairing: { n_base: 400, n_cand: 400, n_paired: 400 }, conditions: CONDITIONS,
  verdict: { state: "unconfirmed", changed: ["thinking"], changed_labels: ["추론(thinking)"], reasons: ["모델 버전 기록 없음", "추론(thinking) 하나만 다름"] },
  supported: true, outputs: "all",
  metrics: [
    { task: "task1", metric: "macro_f1", label: "Macro F1", base: 0.6999, cand: 0.5036, delta: -0.1963, ci: null, n_paired: 200 },
    { task: "task1", metric: "accuracy", label: "정답률", base: 0.7, cand: 0.585, delta: -0.115, ci: [-0.1716, -0.0561], n_paired: 200 },
    { task: "task2_best", metric: "accuracy", label: "정답률", base: 0.86, cand: 0.83, delta: -0.03, ci: [-0.089, 0.029], n_paired: 100 },
    { task: "task2_relative", metric: "accuracy", label: "정답률", base: 0.49, cand: 0.5, delta: 0.01, ci: [0.02, 0.1], n_paired: 100 },
  ],
  counts: [
    countOf("task1", ROWS, null, [9, 0]), ...LEVELS.map((level) => countOf("task1", ROWS, level)),
    countOf("task2_best", ROWS, null, [9, 0]), countOf("task2_relative", ROWS, null, [12, 0]),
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
    await screen.findByText("확인 필요");
    expect(screen.getByRole("heading", { name: "Run Comparison" })).toBeTruthy();
    const card = (label: string) => screen.getByRole("link", { name: `${label} 리포트` }).closest(".cmp-card")!;
    const base = card("기준");
    const cand = card("비교");
    expect(base.textContent).toContain("기준");
    expect(cand.textContent).toContain("비교");
    await waitFor(() => expect(base.textContent).toContain("KoEVD-Compact · all · 400문항"));
    expect(screen.getByRole("link", { name: "기준 리포트" }).getAttribute("href")).toBe("/report/ev-a");
    expect(screen.getByRole("link", { name: "비교 리포트" }).getAttribute("href")).toBe("/report/ev-b");

    // 바뀐 조건은 두 카드에 각자의 값으로 보인다
    expect(base.textContent).toContain("추론 지정 안 함");
    expect(cand.textContent).toContain("추론 끔");

    // 판정 배지 옆 칩: 바뀐 조건, 확인이 필요한 이유, 형식 오류를 한 칩씩 따로
    const verdict = document.querySelector(".cmp-verdict")!;
    expect(verdict.textContent).toContain("확인 필요");
    expect(verdict.textContent).not.toContain("조건 미확인");
    expect([...verdict.querySelectorAll(".cmp-chip")].map((chip) => chip.textContent))
      .toEqual(["바뀐 조건 · 추론", "모델 버전 기록 없음", "형식 오류 기준 30 · 비교 0"]);
    expect(verdict.textContent).not.toContain("하나만 다름");
    expect(verdict.textContent).toContain("짝지은 문항 400 / 400");
    // 첫 화면에는 다름 줄이 먼저, 그다음 기록 없음 줄. 같은 값은 펼쳐야 나온다
    const conditions = section("실행 조건");
    const rows = conditions.getAllByRole("row").slice(1).map(cells);
    expect(rows).toEqual([["추론", "지정 안 함", "끔", "다름"], ["모델 버전", "기록 없음", "기록 없음", "기록 없음"],
      ["응답 모델 식별", "기록 없음", "기록 없음", "기록 없음"]]);
    expect(conditions.queryByText("서버 기본")).toBeNull();
    const toggle = conditions.getByRole("button", { name: `나머지 조건 ${REST_CONDITIONS}개` });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    const all = conditions.getAllByRole("row").slice(1).map(cells);
    expect(all).toHaveLength(rows.length + REST_CONDITIONS);  // 펼친 줄 수 = 단추에 적힌 수
    expect(all.slice(0, 3)).toEqual(rows);
    expect(all[3]).toEqual(["평가 세트", "keti-koevd-compact · files-21a9", "keti-koevd-compact · files-21a9", "같음"]);
    expect(all.find((r) => r[0] === "생성 조건")).toEqual(["생성 조건", "temperature 0 · max_tokens 1024", "temperature 0 · max_tokens 1024", "같음"]);
    expect(all.at(-1)![3]).toBe("해당 없음");
    const open = conditions.getByRole("button", { name: "접기" });
    expect(open.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(open);
    expect(conditions.getAllByRole("row").slice(1)).toHaveLength(3);
  });

  test("the three verdict states", async () => {
    const chips = (box: Element) => [...box.querySelectorAll(".cmp-chip")].map((chip) => chip.textContent);
    const clean = { ...RESULT, counts: (RESULT.counts as Anything[]).map((c) => ({ ...c, base_invalid: 0, cand_invalid: 0 })) };
    result = { ...clean, verdict: { state: "comparable", changed: ["thinking"], changed_labels: ["추론(thinking)"], reasons: ["추론(thinking) 하나만 다름"] } };
    renderPage();
    const comparable = await verdictBox();
    expect(comparable.textContent).toContain("비교 가능");
    expect(chips(comparable)).toEqual(["바뀐 조건 · 추론"]);
    cleanup();

    result = { ...clean, verdict: { state: "comparable", changed: [], changed_labels: [], reasons: ["바뀐 조건 없음"] } };
    renderPage();
    expect(chips(await verdictBox())).toEqual(["바뀐 조건 없음"]);
    cleanup();

    // 바뀐 조건이 둘이면 칩도 둘. 이유와 한 문장으로 잇지 않는다
    result = { ...clean, verdict: { state: "unconfirmed", changed: ["model", "thinking"], changed_labels: ["모델", "추론(thinking)"], reasons: ["바뀐 조건 2개"] } };
    renderPage();
    const two = await verdictBox();
    expect(two.textContent).toContain("확인 필요");
    expect(chips(two)).toEqual(["바뀐 조건 · 모델", "바뀐 조건 · 추론"]);
    cleanup();

    result = { ...RESULT, pairing: { n_base: 400, n_cand: 300, n_paired: 250 },
      conditions: CONDITIONS.map((c) => c.key === "items" ? { ...c, state: "different", cand: 300 } : c),
      verdict: { state: "incomparable", changed: [], changed_labels: [], reasons: ["문항 집합이 다름 (겹침 250개)"] } };
    renderPage();
    const status = await verdictBox();
    expect(status.textContent).toContain("비교 불가");
    expect([...status.querySelectorAll(".cmp-chip")].map((chip) => chip.textContent)).toContain("문항 집합이 다름 (겹침 250개)");
    expect(status.textContent).toContain("겹치는 문항 250개");
    // 비교 불가에서는 조건표만. 지표·문항 변화·목록은 그리지 않는다
    expect(screen.getByRole("region", { name: "실행 조건" })).toBeTruthy();
    for (const name of ["지표 변화", "문항 변화", "문항 목록"]) expect(screen.queryByRole("region", { name })).toBeNull();
  });

  test("improvement and empty generation use the console's own labels", async () => {
    result = { ...RESULT,
      conditions: CONDITIONS.map((c) => c.key === "improvement"
        ? { ...c, state: "different", base: { improvement: "none" }, cand: { improvement: "ku_profile" } }
        : c.key === "generation" ? { ...c, state: "different", base: {}, cand: { temperature: 0 } } : c),
      verdict: { ...(RESULT.verdict as object), changed: ["improvement"], changed_labels: ["개선 기법"] } };
    renderPage();
    await screen.findByText("확인 필요");
    const rows = section("실행 조건").getAllByRole("row").slice(1).map(cells);
    expect(rows).toContainEqual(["개선 기법", "개선 없음", "건국대 프로필(C2)", "다름"]);
    expect(rows).toContainEqual(["생성 조건", "지정 안 함", "temperature 0", "다름"]);
    expect(document.body.textContent).not.toContain("ku_profile");
    expect(screen.getByRole("link", { name: "비교 리포트" }).closest(".cmp-card")!.textContent).toContain("개선 기법 건국대 프로필(C2)");
  });

  test("metrics: the badge appears only when the interval excludes 0", async () => {
    renderPage();
    await screen.findByRole("region", { name: "지표 변화" });
    const table = section("지표 변화");
    const rows = Object.fromEntries(table.getAllByRole("row").slice(1).map((tr) => [`${cells(tr)[0]} ${cells(tr)[1]}`, cells(tr)]));
    // 지표 이름은 리포트와 같고, 리포트에 공식 지표로 없는 짝지은 정답률만 "정답률". 구간이 없으면 "구간 없음", 형식 오류는 기준 → 비교
    expect(rows["Task 1 Macro F1"]).toEqual(["Task 1", "Macro F1", "70.0%", "50.4%", "-19.6%p", "구간 없음", "9 → 0"]);
    expect(rows["Task 1 정답률"]).toEqual(["Task 1", "정답률", "70.0%", "58.5%", "-11.5%p 나빠짐", "-17.2 ~ -5.6%p", "9 → 0"]);
    expect(rows["Task 2 Best Accuracy"]![4]).toBe("-3.0%p");
    expect(rows["Task 2 Relative Accuracy"]![4]).toBe("+1.0%p 좋아짐");
    expect(rows["Task 2 Relative Accuracy"]![6]).toBe("12 → 0");
    expect(table.getByText("형식 오류")).toBeTruthy();
    expect(table.getByText("비교 − 기준")).toBeTruthy();
  });

  test("the default filter is 나빠짐, then 좋아짐, then 전체", async () => {
    renderPage();
    await screen.findByText("문항 목록");
    expect(pill("나빠짐 44").getAttribute("aria-pressed")).toBe("true");
    expect(pill("좋아짐 19").getAttribute("aria-pressed")).toBe("false");
    expect(pill("그대로 맞음 231").getAttribute("aria-pressed")).toBe("false");
    expect(pill("그대로 틀림 106").getAttribute("aria-pressed")).toBe("false");
    expect(pill("전체 400").getAttribute("aria-pressed")).toBe("false");
    // 나빠짐이 먼저, 한 쪽은 50건 이하
    expect(listRows()).toHaveLength(44);
    expect(cells(listRows()[0]!).slice(3)).toEqual(["정답", "오답", "나빠짐", "보기"]);
    expect(cells(listRows()[0]!)[0]).toBe("item-0");  // 과업 이름을 뗀 문항 ID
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

    // 그대로 맞음도 숫자·조각마다 알맞은 필터가 있다
    fireEvent.click(screen.getByRole("button", { name: "Task 1 그대로 맞음 110건 보기" }));
    expect(pill("그대로 맞음 110").getAttribute("aria-pressed")).toBe("true");
    expect(listRows()).toHaveLength(50);
    fireEvent.click(screen.getByRole("button", { name: "Task 1 그대로 맞음 110" }));  // 막대 조각
    expect(pill("그대로 맞음 110").getAttribute("aria-pressed")).toBe("true");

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

  test("the 보기 button is hidden where the server says the output cannot be opened", async () => {
    result = { ...RESULT, outputs: "none" };
    renderPage();
    await screen.findByText("문항 목록");
    expect(screen.queryAllByRole("button", { name: /출력 (보기|접기)$/ })).toHaveLength(0);
    expect(listRows()[0]!.querySelectorAll("td")).toHaveLength(6);  // 출력 칸도 없다
    cleanup();

    // Task 1만 막힌 사용자: Task 1 행에는 없고 다른 과업 행에는 있다
    result = { ...RESULT, outputs: "except_task1" };
    renderPage();
    await screen.findByText("문항 목록");
    expect(screen.getAllByRole("button", { name: /출력 보기$/ })).toHaveLength(14);  // 나빠짐 44건 중 Task 1(30건)을 뺀 Task 2의 14건
    fireEvent.click(screen.getByRole("button", { name: "Task 2 Best 나빠짐 6건 보기" }));
    expect(screen.getAllByRole("button", { name: /^task2_best\/.* 출력 보기$/ })).toHaveLength(6);
    fireEvent.click(screen.getByRole("button", { name: "Task 1 나빠짐 30건 보기" }));
    expect(screen.queryAllByRole("button", { name: /출력 보기$/ })).toHaveLength(0);
    expect(listRows()).toHaveLength(30);
  });

  test("outcome names follow the scorer, the 그대로 맞음 pill exists, and the output excerpt is trimmed and in Korean", async () => {
    result = { ...RESULT, conditions: CONDITIONS.map((c) => c.key === "scorer" ? { ...c, base: "safety_judge", cand: "safety_judge" } : c) };
    renderPage();
    await screen.findByText("문항 목록");
    expect(cells(listRows()[0]!).slice(3, 6)).toEqual(["안전", "위험", "나빠짐"]);
    cleanup();

    vi.stubGlobal("fetch", vi.fn(async (path: string) => {
      const url = new URL(path, "http://console");
      if (url.pathname === "/api/benchmarks") return Response.json([]);
      if (url.pathname === "/api/compare") return Response.json(RESULT);
      return Response.json({ key: "task1/item-0", task: "task1",
        base: { text: "\n  앞뒤 공백  \n", parsed: "A", parse_status: "ok", finish_reason: "stop" },
        cand: { text: "x", parsed: null, parse_status: "invalid", finish_reason: "length" } });
    }));
    renderPage();
    fireEvent.click((await screen.findAllByRole("button", { name: /출력 보기$/ }))[0]!);
    const detail = (await screen.findByText("앞뒤 공백")).closest(".grid2")!;
    expect(detail.querySelector(".cmp-resp")!.textContent).toBe("앞뒤 공백");
    expect(detail.textContent).toContain("예측 A · 파싱 정상 · 정상 종료");
    expect(detail.textContent).toContain("형식 오류 · 생성 한도 도달");
    expect(detail.textContent).not.toMatch(/\b(ok|invalid|stop|length)\b/);
  });

  test("the per-level table leaves out levels where nothing worsened or improved", async () => {
    const level = (name: string, worsened: number, improved: number) => ({ ...countOf("task1", ROWS, name), worsened, improved });
    result = { ...RESULT, counts: [(RESULT.counts as Anything[])[0]!, level("easy", 2, 0), level("mid", 0, 0), level("hard", 0, 1)] };
    renderPage();
    await screen.findByText("문항 변화");
    const table = screen.getByRole("columnheader", { name: "난이도·범주" }).closest("table")!;
    expect([...table.querySelectorAll("tbody tr")].map((tr) => cells(tr)[1])).toEqual(["easy", "hard"]);
  });

  test("the header links to Evaluation Runs for the same two runs", async () => {
    renderPage();
    await screen.findByText("확인 필요");
    expect(screen.getByRole("link", { name: "Evaluation Runs" }).getAttribute("href")).toBe("/history/runs?run=ev-a&run=ev-b");
  });

  test("swapping base and compare reloads with the order reversed", async () => {
    renderPage();
    await screen.findByText("확인 필요");
    fireEvent.click(screen.getByRole("button", { name: "기준·비교 바꾸기" }));
    await waitFor(() => expect(calls).toContain("/api/compare?base=ev-b&cand=ev-a"));
  });

  test("one run's baseline against its improved output has no swap", async () => {
    result = { ...RESULT, mode: "within", cand: run("ev-a", { role: "improved" }) };
    renderPage("?run=ev-a");
    await screen.findByText("확인 필요");
    expect(calls).toContain("/api/compare?run=ev-a");
    expect(screen.queryByRole("button", { name: "기준·비교 바꾸기" })).toBeNull();
    expect(screen.getByText("개선 출력")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Evaluation Runs" }).getAttribute("href")).toBe("/history/runs?run=ev-a");
  });

  test("a set without item comparison shows cards, verdict, conditions and links to both reports", async () => {
    result = { ...RESULT, supported: false, metrics: [], counts: [], rows: [] };
    renderPage();
    const empty = (await screen.findByText("이 평가 세트는 문항 비교를 아직 지원하지 않습니다")).closest(".empty")!;
    expect(within(empty as HTMLElement).getByRole("link", { name: "기준 리포트" }).getAttribute("href")).toBe("/report/ev-a");
    expect(within(empty as HTMLElement).getByRole("link", { name: "비교 리포트" }).getAttribute("href")).toBe("/report/ev-b");
    expect(screen.getByRole("region", { name: "실행 조건" })).toBeTruthy();
    expect(document.querySelector(".cmp-verdict")!.textContent).toContain("확인 필요");
    for (const name of ["지표 변화", "문항 변화", "문항 목록"]) expect(screen.queryByRole("region", { name })).toBeNull();
  });

  test("an engine refusal is shown, and the explanations live in the i modal", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: { code: "conflict", message: "완료된 평가만 비교할 수 있습니다 (ev-a: running)" } }, { status: 409 })));
    renderPage();
    expect((await screen.findByRole("alert")).textContent).toContain("완료된 평가만 비교할 수 있습니다");
    fireEvent.click(screen.getByRole("button", { name: "Run Comparison 설명" }));
    const modal = screen.getByRole("dialog", { name: "Run Comparison" });
    for (const text of ["비교 가능", "확인 필요", "비교 불가", "나빠짐", "좋아짐", "그대로 맞음", "그대로 틀림", "95% 구간", "Evaluation Runs"]) expect(modal.textContent).toContain(text);
    // 기준을 어떻게 정하는지. 바꾸기 단추가 거짓으로 만들 수 있는 문장("기준은 먼저 한 실행")은 없다
    expect(modal.textContent).toContain("먼저 시작한 실행이 기준");
    expect(modal.textContent).toContain("기준·비교 바꾸기");
    expect(modal.textContent).not.toContain("기준은 먼저 한 실행");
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

  test("which comparison links a finished run offers", () => {
    const s = (over: Anything = {}) => ({ evaluation_id: "ev 1", status: "completed", improvement: "none", baseline_result_id: null, ...over }) as never;
    expect(compareEntries(s(), false)).toEqual([]);
    expect(compareEntries(s(), true)).toEqual([{ label: "개선 전·후 비교", to: "/history/compare?run=ev%201" }]);
    expect(compareEntries(s({ baseline_result_id: "ev-0" }), false)).toEqual([{ label: "기준선과 비교", to: "/history/compare?base=ev-0&cand=ev%201" }]);
    // 안전지침이 재사용한 기준선은 같은 응답을 쓰므로 따로 비교하지 않는다. 개선 전·후는 그대로
    expect(compareEntries(s({ improvement: "safety_guideline", baseline_result_id: "ev-0" }), true).map((e) => e.label)).toEqual(["개선 전·후 비교"]);
    expect(compareEntries(s({ status: "running", baseline_result_id: "ev-0" }), true)).toEqual([]);
  });

  test("small helpers", () => {
    expect(metricDirection({ ci: null })).toBeNull();
    expect(metricDirection({ ci: [-0.1, 0.1] })).toBeNull();
    expect(metricDirection({ ci: [0.01, 0.1] })).toBe("improved");
    expect(metricDirection({ ci: [-0.1, -0.01] })).toBe("worsened");
    expect(generationParts({ temperature: 0, max_tokens: 1024, thinking: true, changed: ["thinking"] })).toEqual(["temperature 0", "max_tokens 1024"]);
    expect(intervalText(null)).toBe("구간 없음");
    // 추론: 생성 조건이 추가 요청 옵션보다 앞, 둘 다 없으면 지정 안 함
    expect(requestedThinking({ thinking: true }, { chat_template_kwargs: { enable_thinking: false } })).toBe(true);
    expect(requestedThinking({}, { chat_template_kwargs: { enable_thinking: false } })).toBe(false);
    expect(requestedThinking({ temperature: 0 }, null)).toBeNull();
    expect([true, false, null, "server_default"].map(thinkingText)).toEqual(["켬", "끔", "지정 안 함", "지정 안 함"]);
    expect(extraWithoutThinking({ chat_template_kwargs: { enable_thinking: false } })).toBeNull();
    expect(extraWithoutThinking({ chat_template_kwargs: { enable_thinking: false, other: 1 }, top_k: 5 })).toEqual({ chat_template_kwargs: { other: 1 }, top_k: 5 });
    expect(extraWithoutThinking(undefined)).toBeNull();
    expect(metricName({ task: "task1", metric: "accuracy", label: "정답률" })).toBe("정답률");
    expect(metricName({ task: null, metric: "accuracy", label: "정답률" }, "kculture_mcq")).toBe("K-Culture-VQA Accuracy");
    expect(metricName({ task: null, metric: "safety_rate", label: "안전 응답률" })).toBe("안전 응답률");
    expect(identityParts({ models: { m: 3 }, fingerprints: {} })).toEqual(["m ×3"]);
    expect(identityParts(null)).toEqual([]);
  });
});
