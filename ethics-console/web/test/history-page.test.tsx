// 평가 이력: 한 줄 목록, 진행 중인 단계 표시. 삭제는 요청자 본인의 끝난 평가만, 확인 후 지우고 목록을 다시 읽는다. 거부 사유는 그대로 보여 준다
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { SessionProvider } from "../src/auth/session.tsx";
import { EvaluationHistoryPage } from "../src/pages/EvaluationHistory.tsx";

const evaluation = (id: string, requestedBy: string | null, status = "completed", steps: object[] = []) => ({
  evaluation_id: id, pair_id: `p-${id}`, status, steps, created_at: "2026-11-03T00:00:00Z", updated_at: "2026-11-03T00:00:00Z",
  requested_by: requestedBy, visibility: "public", model_name: `model-${id}`, benchmark_id: "ethics-smoke", improvement: "none",
});

let list: (ReturnType<typeof evaluation> & { baseline_result_id?: string })[];
let deleted: string[];
let refuse: string | null;
let refusedId: string | undefined;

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
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "DELETE") {
      const id = path.split("/").at(-1)!;
      if (refuse && (!refusedId || id === refusedId)) return new Response(JSON.stringify({ error: { code: "conflict", message: refuse } }), { status: 409 });
      deleted.push(id);
      list = list.filter((e) => e.evaluation_id !== id);
      return new Response(null, { status: 204 });
    }
    if (path === "/api/me") return Response.json({ id: "dev-requester", name: "요청자", roles: ["requester"], permissions: ["evaluation:read", "evaluation:request"] });
    if (path === "/api/evaluations?mine=true") return Response.json(list.filter((e) => e.requested_by === "dev-requester"));
    if (path === "/api/evaluations") return Response.json(list);
    if (path === "/api/benchmarks") return Response.json([{ id: "ethics-smoke", name: "스모크 세트" }]);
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
