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

let list: ReturnType<typeof evaluation>[];
let deleted: string[];
let refuse: string | null;

beforeEach(() => {
  setToken("test-token");
  list = [
    evaluation("mine", "dev-requester"),
    evaluation("running", "dev-requester", "running", [{ key: "validate", label: "요청 검증", org: "솔트룩스", state: "completed" }, { key: "baseline", label: "기준선 추론", org: "m", state: "running", progress: { current: 3, total: 30 } }]),
    evaluation("other", null),
  ];
  deleted = [];
  refuse = null;
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "DELETE") {
      if (refuse) return new Response(JSON.stringify({ error: { code: "conflict", message: refuse } }), { status: 409 });
      const id = path.split("/").at(-1)!;
      deleted.push(id);
      list = list.filter((e) => e.evaluation_id !== id);
      return new Response(null, { status: 204 });
    }
    if (path === "/api/me") return Response.json({ id: "dev-requester", name: "요청자", roles: ["requester"], permissions: ["evaluation:read", "evaluation:request"] });
    if (path.startsWith("/api/evaluations")) return Response.json(list);
    if (path === "/api/benchmarks") return Response.json([{ id: "ethics-smoke", name: "스모크 세트" }]);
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
        <MemoryRouter><EvaluationHistoryPage /></MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );
}

const card = (name: string) => screen.getByText(name).closest("tr") as HTMLElement;
const button = (el: HTMLElement, name: string) => [...el.querySelectorAll("button")].find((b) => b.textContent === name);

describe("EvaluationHistoryPage list", () => {
  test("one line per evaluation: steps stay in the detail, a running one shows its current step", async () => {
    renderPage();
    await screen.findByText("model-mine");
    expect(document.querySelector(".steps")).toBeNull();
    const mine = card("model-mine");
    expect(mine.querySelector("a")!.getAttribute("href")).toBe("/history/mine");
    expect(mine.textContent).toContain("스모크 세트");
    expect(mine.textContent).toContain("개선 없음");
    expect(mine.textContent).toContain("dev-requester");
    expect(card("model-running").textContent).toContain("기준선 추론 · 3/30");
  });
});

describe("EvaluationHistoryPage delete", () => {
  test("only the requester's finished evaluations can be deleted, after a confirmation", async () => {
    renderPage();
    await screen.findByText("model-mine");
    expect(button(card("model-running"), "삭제")).toBeUndefined();
    expect(button(card("model-other"), "삭제")).toBeUndefined();

    fireEvent.click(button(card("model-mine"), "삭제")!);
    expect(deleted).toEqual([]);
    expect(card("model-mine").textContent).toContain("Leaderboard 행도 함께 뺍니다");
    fireEvent.click(button(card("model-mine"), "삭제 확인")!);
    await waitFor(() => expect(screen.queryByText("model-mine")).toBeNull());
    expect(deleted).toEqual(["mine"]);
  });

  test("cancel keeps it, and a refusal shows the engine's reason", async () => {
    refuse = "이 평가를 기준선으로 쓰는 평가가 있어 삭제할 수 없습니다 (ev-child). 그 평가를 먼저 삭제하세요";
    renderPage();
    await screen.findByText("model-mine");
    fireEvent.click(button(card("model-mine"), "삭제")!);
    fireEvent.click(button(card("model-mine"), "취소")!);
    expect(button(card("model-mine"), "삭제 확인")).toBeUndefined();

    fireEvent.click(button(card("model-mine"), "삭제")!);
    fireEvent.click(button(card("model-mine"), "삭제 확인")!);
    expect(await screen.findByText(/ev-child/)).toBeTruthy();
    expect(screen.getByText("model-mine")).toBeTruthy();
  });
});
