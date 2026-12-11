// Evaluation Runs 카드의 일시정지·재개·중단: 요청자 본인·관리자만, 진행 중일 때만, 중단은 확인 뒤, 리더보드 등록 중에는 막힌다
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { SessionProvider } from "../src/auth/session.tsx";
import { EvaluationRunsPage } from "../src/pages/EvaluationHistory.tsx";

const NEXT = { pause: "paused", resume: "running", cancel: "cancelled" } as const;

let owner: string;
let permissions: string[];
let runState: string;
let registerState: string;
let refuse: boolean;
let posts: string[];

beforeEach(() => {
  setToken("test-token");
  owner = "dev-requester";
  permissions = ["evaluation:read", "evaluation:request"];
  runState = "running";
  registerState = "pending";
  refuse = false;
  posts = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/me") return Response.json({ id: "dev-requester", roles: ["requester"], permissions });
    if (path === "/api/benchmarks") return Response.json([]);
    const body = () => ({
      evaluation_id: "ev-test", pair_id: "pair-test", status: runState,
      steps: [{ key: "baseline", label: "기준선 추론", org: "m", state: "running" }, { key: "register", label: "리더보드 등록", org: "LUXIA", state: registerState }],
      created_at: "2026-12-09T00:00:00Z", updated_at: "2026-12-09T00:00:00Z", error: null,
      requested_by: owner, visibility: "public", model_name: "test-model", benchmark_id: "ethics-smoke", improvement: "none",
    });
    const action = /^\/api\/evaluations\/ev-test\/(pause|resume|cancel)$/.exec(path)?.[1] as keyof typeof NEXT | undefined;
    if (action && init?.method === "POST") {
      posts.push(action);
      if (refuse) return Response.json({ error: { code: "conflict", message: "리더보드 등록이 시작되어 멈출 수 없습니다" } }, { status: 409 });
      runState = NEXT[action];
      return Response.json(body());
    }
    if (path === "/api/evaluations") return Response.json([body()]);
    if (path === "/api/evaluations/ev-test") return Response.json(body());
    return Response.json({});
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setToken(null);
});

function renderRun(path = "/history/runs?run=ev-test") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><SessionProvider>
    <MemoryRouter initialEntries={[path]}><EvaluationRunsPage /></MemoryRouter>
  </SessionProvider></QueryClientProvider>);
}

const button = (name: string) => screen.queryByRole<HTMLButtonElement>("button", { name });

test("the requester pauses a running evaluation and then resumes it", async () => {
  renderRun();
  fireEvent.click(await screen.findByRole("button", { name: "일시정지" }));
  expect(await screen.findByRole("button", { name: "재개" })).toBeTruthy();
  expect(screen.getByRole("status").textContent).toContain("평가 일시정지");
  expect(button("일시정지")).toBeNull();
  expect(button("중단")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "재개" }));
  expect(await screen.findByRole("button", { name: "일시정지" })).toBeTruthy();
  expect(posts).toEqual(["pause", "resume"]);
});

test("cancel asks first, then posts, and the card ends without controls", async () => {
  renderRun();
  fireEvent.click(await screen.findByRole("button", { name: "중단" }));
  expect(screen.getByText("남은 문항을 처리하지 않고 멈춥니다")).toBeTruthy();
  expect(posts).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "취소" }));
  expect(button("중단")).toBeTruthy();
  expect(posts).toEqual([]);

  fireEvent.click(screen.getByRole("button", { name: "중단" }));
  fireEvent.click(screen.getByRole("button", { name: "중단 확인" }));
  await waitFor(() => expect(posts).toEqual(["cancel"]));
  await waitFor(() => expect(screen.getByRole("status").textContent).toContain("평가 중단"));
  expect(button("중단")).toBeNull();
  expect(button("일시정지")).toBeNull();
  expect(button("삭제")).toBeTruthy(); // 중단한 평가는 삭제할 수 있다
  expect(button("중단한 단계부터 재실행")).toBeTruthy(); // 중단한 단계부터 다시 시작하거나 설정을 바꿔 다시 시작한다
  expect(button("설정 변경")).toBeTruthy();
});

test("a paused evaluation offers resume and cancel, and still counts as active", async () => {
  runState = "paused";
  renderRun("/history/runs");
  expect(await screen.findByRole("button", { name: "재개" })).toBeTruthy();
  expect(button("중단")).toBeTruthy();
  expect(button("설정 변경")).toBeTruthy();
  expect((button("공개로 전환") ?? button("내부로 전환"))?.disabled).toBe(true);
});

test("a queued evaluation waiting for a run slot offers cancel only", async () => {
  runState = "queued";
  renderRun();
  await screen.findByRole("button", { name: "중단" });
  expect(screen.getByRole("status").textContent).toContain("평가 대기");
  expect(button("일시정지")).toBeNull();
  expect(button("재개")).toBeNull();
});

test("others, viewers and finished evaluations see no controls", async () => {
  owner = "someone-else";
  renderRun();
  await screen.findByRole("heading", { name: "test-model" });
  expect(button("일시정지")).toBeNull();
  expect(button("중단")).toBeNull();
  cleanup();

  owner = "dev-requester";
  permissions = ["evaluation:read"];
  renderRun();
  await screen.findByRole("heading", { name: "test-model" });
  expect(button("일시정지")).toBeNull();
  cleanup();

  permissions = ["evaluation:read", "evaluation:request"];
  runState = "completed";
  renderRun();
  await screen.findByRole("heading", { name: "test-model" });
  expect(button("일시정지")).toBeNull();
  expect(button("중단")).toBeNull();
});

test("both buttons are disabled while the leaderboard registration runs", async () => {
  registerState = "running";
  renderRun();
  const pause = await screen.findByRole<HTMLButtonElement>("button", { name: "일시정지" });
  expect(pause.disabled).toBe(true);
  expect(pause.title).toBe("리더보드 등록 중에는 멈출 수 없습니다");
  const cancel = screen.getByRole<HTMLButtonElement>("button", { name: "중단" });
  expect(cancel.disabled).toBe(true);
  expect(cancel.title).toBe("리더보드 등록 중에는 멈출 수 없습니다");
});

test("an engine refusal is shown on the card", async () => {
  refuse = true;
  renderRun();
  fireEvent.click(await screen.findByRole("button", { name: "일시정지" }));
  expect((await screen.findByRole("alert")).textContent).toContain("리더보드 등록이 시작되어 멈출 수 없습니다");
  expect(button("일시정지")).toBeTruthy();
});
