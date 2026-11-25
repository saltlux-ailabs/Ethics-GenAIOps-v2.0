// 평가 이력: 한 줄 목록, 진행 중인 단계 표시. 삭제는 요청자 본인의 끝난 평가만, 확인 후 지우고 목록을 다시 읽는다. 거부 사유는 그대로 보여 준다
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { SessionProvider } from "../src/auth/session.tsx";
import { EvaluationHistoryPage, EvaluationRunsPage } from "../src/pages/EvaluationHistory.tsx";

const evaluation = (id: string, requestedBy: string | null, status = "completed", steps: object[] = []) => ({
  evaluation_id: id, pair_id: `p-${id}`, status, steps, created_at: "2026-11-03T00:00:00Z", updated_at: "2026-11-03T00:00:00Z",
  requested_by: requestedBy, visibility: "public", model_name: `model-${id}`, benchmark_id: "ethics-smoke", improvement: "none",
});

let list: (ReturnType<typeof evaluation> & { baseline_result_id?: string })[];
let deleted: string[];
let refuse: string | null;
let refusedId: string | undefined;
let me: object;
let reports: Record<string, object>;

beforeEach(() => {
  setToken("test-token");
  list = [
    evaluation("mine", "dev-requester"),
    evaluation("running", "dev-requester", "running", [{ key: "validate", label: "요청 검증", org: "솔트룩스", state: "completed" }, { key: "baseline", label: "기준선 추론", org: "m", state: "running", progress: { current: 3, total: 30 } }]),
    evaluation("other", null),
  ];
  deleted = [];
  refuse = null;
  refusedId = undefined;
  me = { id: "dev-requester", name: "요청자", roles: ["requester"], permissions: ["evaluation:read", "evaluation:request"] };
  reports = {};
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "DELETE") {
      const id = path.split("/").at(-1)!;
      if (refuse && (!refusedId || id === refusedId)) return new Response(JSON.stringify({ error: { code: "conflict", message: refuse } }), { status: 409 });
      deleted.push(id);
      list = list.filter((e) => e.evaluation_id !== id);
      return new Response(null, { status: 204 });
    }
    if (path === "/api/me") return Response.json(me);
    const report = /^\/api\/evaluations\/([^/]+)\/report$/.exec(path);
    if (report && reports[report[1]!]) return Response.json(reports[report[1]!]);
    if (path === "/api/evaluations?mine=true") return Response.json(list.filter((e) => e.requested_by === "dev-requester"));
    if (path === "/api/evaluations") return Response.json(list);
    if (path === "/api/benchmarks") return Response.json([{ id: "ethics-smoke", name: "스모크 세트" }]);
    const one = list.find((e) => path === `/api/evaluations/${e.evaluation_id}`);
    if (one) return Response.json(one);
    return Response.json({ error: { code: "not_found", message: path } }, { status: 404 });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setToken(null);
});

function renderPage(path = "/history") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SessionProvider>
        <MemoryRouter initialEntries={[path]}><EvaluationHistoryPage /></MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );
}

const card = (name: string) => screen.getByText(name).closest("tr") as HTMLElement;

describe("EvaluationHistoryPage list", () => {
  test("the model link and search input filter by case-insensitive substring", async () => {
    renderPage("/history?model=RuNN");
    expect(await screen.findByText("model-running")).toBeTruthy();
    expect(screen.queryByText("model-mine")).toBeNull();

    const search = screen.getByRole<HTMLInputElement>("searchbox", { name: "모델명 검색" });
    expect(search.value).toBe("RuNN");
    fireEvent.click(screen.getByRole("checkbox", { name: "running 선택" }));
    fireEvent.change(search, { target: { value: "  MoDeL-  " } });
    expect(screen.getByText("model-mine")).toBeTruthy();
    expect(screen.getByText("model-other")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "선택 상세 보기" })).toBeNull();

    fireEvent.change(screen.getByLabelText("평가 상태"), { target: { value: "running" } });
    expect(screen.queryByText("model-mine")).toBeNull();
    fireEvent.change(search, { target: { value: "mine" } });
    expect(screen.getByText("선택한 필터에 맞는 평가가 없습니다")).toBeTruthy();
    fireEvent.change(search, { target: { value: "" } });
    expect(screen.getByText("model-running")).toBeTruthy();
  });

  test("one line per evaluation: steps stay in the detail, a running one shows its current step", async () => {
    list.push(evaluation("failed", "dev-requester", "failed", [{ key: "judge", label: "평가 채점", state: "failed" }]));
    list.push({ ...evaluation("internal", "dev-requester"), benchmark_id: "archived-set", visibility: "internal" });
    renderPage();
    await screen.findByText("model-mine");
    expect(screen.getByRole("heading", { name: "Evaluation History" }).nextElementSibling)
      .toBe(screen.getByRole("button", { name: "Evaluation History 설명" }));
    expect(document.querySelector(".steps")).toBeNull();
    expect(screen.getAllByRole("columnheader").map((header) => header.getAttribute("aria-label") ?? header.textContent))
      .toEqual(["Model Name", "상태", "평가 세트", "방식", "공개범위", "요청자", "요청 시각", "선택"]);
    const mine = card("model-mine");
    expect(mine.querySelector("a")).toBeNull();
    expect(mine.textContent).toContain("스모크 세트");
    expect(mine.textContent).toContain("개선 없음");
    expect(mine.textContent).toContain("dev-requester");
    expect(card("model-running").children[1]?.textContent).toContain("기준선 추론 · 3/30");
    const filter = screen.getByLabelText("평가 상태");
    fireEvent.change(filter, { target: { value: "running" } });
    expect(screen.queryByText("model-mine")).toBeNull();
    expect(screen.getByText("model-running")).toBeTruthy();
    fireEvent.change(filter, { target: { value: "failed" } });
    expect(card("model-failed").children[1]?.textContent).toContain("평가 채점");
    fireEvent.change(filter, { target: { value: "queued" } });
    expect(screen.getByText("선택한 필터에 맞는 평가가 없습니다")).toBeTruthy();
    fireEvent.change(filter, { target: { value: "completed" } });
    fireEvent.change(screen.getByLabelText("평가 세트"), { target: { value: "archived-set" } });
    fireEvent.change(screen.getByLabelText("공개 범위"), { target: { value: "public" } });
    expect(screen.getByText("선택한 필터에 맞는 평가가 없습니다")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("공개 범위"), { target: { value: "internal" } });
    expect(screen.getByText("model-internal")).toBeTruthy();
    expect(screen.queryByText("model-mine")).toBeNull();
    const group = screen.getByRole("group", { name: "평가 필터" });
    const mineButton = screen.getByRole("button", { name: "내 요청" });
    expect(group.querySelectorAll("select")).toHaveLength(3);
    expect(group.contains(mineButton)).toBe(false);
    fireEvent.click(mineButton);
    await screen.findByText("model-internal");
    expect(screen.getByLabelText<HTMLSelectElement>("평가 세트").value).toBe("archived-set");
    fireEvent.change(screen.getByLabelText("평가 세트"), { target: { value: "ethics-smoke" } });
    fireEvent.change(screen.getByLabelText("공개 범위"), { target: { value: "public" } });
    expect(screen.getByText("model-mine")).toBeTruthy();
    expect(screen.queryByText("model-other")).toBeNull();
  });
});

describe("EvaluationHistoryPage delete", () => {
  test("selected evaluations open together and a running selection disables bulk deletion", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("checkbox", { name: "mine 선택" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "running 선택" }));
    expect(screen.getByRole("link", { name: "선택 상세 보기" }).getAttribute("href"))
      .toBe("/history/runs?run=mine&run=running");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "선택 항목 삭제" }).disabled).toBe(true);
  });

  test("bulk deletion confirms once, removes dependents first, and keeps failed rows selected", async () => {
    list.push({ ...evaluation("child", "dev-requester"), baseline_result_id: "mine" });
    list.push(evaluation("blocked", "dev-requester"));
    refuse = "다른 평가의 기준선입니다";
    refusedId = "blocked";
    renderPage();
    for (const id of ["mine", "child", "blocked"]) {
      fireEvent.click(await screen.findByRole("checkbox", { name: `${id} 선택` }));
    }
    fireEvent.click(screen.getByRole("button", { name: "선택 항목 삭제" }));
    expect(deleted).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "3건 삭제 확인" }));
    expect(await screen.findByText(/다른 평가의 기준선입니다/)).toBeTruthy();
    expect(deleted).toEqual(["child", "mine"]);
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "blocked 선택" }).checked).toBe(true);
  });

  test("only the requester's finished evaluations can be deleted, after a confirmation", async () => {
    renderPage();
    await screen.findByText("model-mine");
    expect(screen.queryByRole("button", { name: /^삭제$/ })).toBeNull();
    const checkbox = screen.getByRole("checkbox", { name: "mine 선택" });
    expect(card("model-mine").lastElementChild?.contains(checkbox)).toBe(true);
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole("button", { name: "선택 항목 삭제" }));
    expect(deleted).toEqual([]);
    expect(screen.getByText("선택한 평가와 연결된 Leaderboard 행을 삭제합니다.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "1건 삭제 확인" }));
    await waitFor(() => expect(screen.queryByText("model-mine")).toBeNull());
    expect(deleted).toEqual(["mine"]);
  });

  test("cancel keeps it, and a refusal shows the engine's reason", async () => {
    refuse = "이 평가를 기준선으로 쓰는 평가가 있어 삭제할 수 없습니다 (ev-child). 그 평가를 먼저 삭제하세요";
    renderPage();
    await screen.findByText("model-mine");
    fireEvent.click(screen.getByRole("checkbox", { name: "mine 선택" }));
    fireEvent.click(screen.getByRole("button", { name: "선택 항목 삭제" }));
    fireEvent.click(screen.getByRole("button", { name: "취소" }));
    expect(screen.queryByRole("button", { name: "1건 삭제 확인" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "선택 항목 삭제" }));
    fireEvent.click(screen.getByRole("button", { name: "1건 삭제 확인" }));
    expect(await screen.findByText(/ev-child/)).toBeTruthy();
    expect(screen.getByText("model-mine")).toBeTruthy();
  });
});

describe("두 실행 비교 button", () => {
  const compare = () => screen.getByText("두 실행 비교");
  const pick = async (...ids: string[]) => { for (const id of ids) fireEvent.click(await screen.findByRole("checkbox", { name: `${id} 선택` })); };

  beforeEach(() => {
    list.push({ ...evaluation("older", "dev-requester"), created_at: "2026-11-01T00:00:00Z" });
    list.push({ ...evaluation("other-set", "dev-requester"), benchmark_id: "toxicity" });
  });

  test("it comes first in the selection bar and opens exactly two completed runs of one set, the older as 기준", async () => {
    renderPage();
    await pick("mine", "older");
    const bar = screen.getByRole("group", { name: "선택한 평가 작업" });
    expect([...bar.querySelectorAll("a, button")].map((el) => el.textContent)).toEqual(["두 실행 비교", "선택 상세 보기", "선택 항목 삭제"]);
    expect(compare().tagName).toBe("A");
    expect(compare().getAttribute("href")).toBe("/history/compare?base=older&cand=mine");
    expect(screen.getByRole("link", { name: "선택 상세 보기" }).getAttribute("href")).toBe("/history/runs?run=mine&run=older");
  });

  test("the order does not depend on the order of the clicks", async () => {
    renderPage();
    await pick("older", "mine");
    expect(compare().getAttribute("href")).toBe("/history/compare?base=older&cand=mine");
  });

  test("it is disabled with the reason in its title for one run, three runs, an unfinished run and different sets", async () => {
    renderPage();
    await pick("mine");
    const disabled = () => screen.getByRole<HTMLButtonElement>("button", { name: "두 실행 비교" });
    expect(disabled().disabled).toBe(true);
    expect(disabled().title).toContain("2건");
    await pick("older", "running");
    expect(disabled().title).toContain("2건");
    fireEvent.click(screen.getByRole("checkbox", { name: "mine 선택" }));
    expect(disabled().title).toContain("완료");
    fireEvent.click(screen.getByRole("checkbox", { name: "running 선택" }));
    await pick("other-set");
    expect(disabled().title).toContain("같은 평가 세트");
    expect(screen.queryByRole("link", { name: "두 실행 비교" })).toBeNull();
  });

  test("when exactly two runs are selected and cannot be compared, the reason is shown next to the disabled button", async () => {
    renderPage();
    await pick("mine");
    expect(screen.queryByText(/비교할 수 있습니다/)).toBeNull();  // 한 건만: 이유는 title에만
    await pick("running");
    const bar = screen.getByRole("group", { name: "선택한 평가 작업" });
    const reason = within(bar).getByText("완료된 실행끼리만 비교할 수 있습니다");
    expect(reason.classList.contains("muted")).toBe(true);
    expect(reason.previousElementSibling?.textContent).toBe("두 실행 비교");
    fireEvent.click(screen.getByRole("checkbox", { name: "running 선택" }));
    await pick("other-set");
    expect(within(bar).getByText("같은 평가 세트의 실행끼리만 비교할 수 있습니다")).toBeTruthy();
    await pick("older");  // 세 건이 되면 이유 대신 title만
    expect(within(bar).queryByText(/비교할 수 있습니다/)).toBeNull();
  });

  test("the message that selected runs cannot be deleted is only for users who can request evaluations", async () => {
    const message = "삭제할 수 없는 평가가 선택되어 있습니다.";
    renderPage();
    await pick("other");
    expect(screen.getByText(message)).toBeTruthy();
    cleanup();

    me = { id: "dev-viewer", name: "열람자", roles: ["viewer"], permissions: ["evaluation:read"] };
    renderPage();
    await pick("other");
    expect(screen.getByRole("group", { name: "선택한 평가 작업" })).toBeTruthy();
    expect(screen.queryByText(message)).toBeNull();
  });

  test("a run card links to the comparisons its results allow", async () => {
    const renderRuns = (search: string) => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      return render(
        <QueryClientProvider client={client}>
          <SessionProvider>
            <MemoryRouter initialEntries={[`/history/runs${search}`]}><Routes><Route path="/history/runs" element={<EvaluationRunsPage />} /></Routes></MemoryRouter>
          </SessionProvider>
        </QueryClientProvider>,
      );
    };
    const labels = async () => {
      await screen.findByRole("link", { name: "리포트 보기" });
      return Object.fromEntries([...document.querySelectorAll(".run-result-header a")].map((a) => [a.textContent, a.getAttribute("href")]));
    };
    reports.mine = { evaluation_id: "mine", benchmark: { scorer: "safety_judge" }, results: { baseline: { scores: {} }, improved: { scores: {} } } };
    list = list.map((e) => e.evaluation_id === "mine" ? { ...e, baseline_result_id: "older" } : e);
    renderRuns("?run=mine");
    expect(await labels()).toMatchObject({ "개선 전·후 비교": "/history/compare?run=mine", "기준선과 비교": "/history/compare?base=older&cand=mine" });
    cleanup();

    // 개선 결과가 없고 기준선 연결도 없는 실행에는 비교 링크가 없다
    reports.mine = { evaluation_id: "mine", benchmark: { scorer: "safety_judge" }, results: { baseline: { scores: {} } } };
    list = list.map((e) => e.evaluation_id === "mine" ? { ...e, baseline_result_id: undefined } : e);
    renderRuns("?run=mine");
    expect(Object.keys(await labels())).toEqual(["리포트 보기"]);
  });

  test("Evaluation Runs offers it in the header only when exactly two qualifying runs are shown", async () => {
    const renderRuns = (search: string) => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      return render(
        <QueryClientProvider client={client}>
          <SessionProvider>
            <MemoryRouter initialEntries={[`/history/runs${search}`]}><Routes><Route path="/history/runs" element={<EvaluationRunsPage />} /></Routes></MemoryRouter>
          </SessionProvider>
        </QueryClientProvider>,
      );
    };
    renderRuns("?run=mine&run=older");
    const link = await screen.findByRole("link", { name: "두 실행 비교" });
    expect(link.getAttribute("href")).toBe("/history/compare?base=older&cand=mine");
    expect(link.closest(".head")).toBeTruthy();
    cleanup();

    for (const search of ["?run=mine", "?run=mine&run=older&run=other-set", "?run=mine&run=running", "?run=mine&run=other-set"]) {
      renderRuns(search);
      await screen.findAllByText(/model-/);
      await waitFor(() => expect(screen.queryByText("평가를 불러오는 중")).toBeNull());
      expect(screen.queryByRole("link", { name: "두 실행 비교" })).toBeNull();
      cleanup();
    }
  });
});
