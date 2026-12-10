// 왼쪽 메뉴에는 Ethics GenAIOps 그룹과 그 하위 메뉴만 둔다 (수행팀 요청 12-10)
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { SessionProvider } from "../src/auth/session.tsx";
import { Shell } from "../src/components/Shell.tsx";

beforeEach(() => {
  setToken("test-token");
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/me") return Response.json({ id: "dev-requester", name: "개발 요청자", roles: ["requester"], permissions: [] });
    if (path === "/api/auth/mode") return Response.json({ mode: "dev" });
    return Response.json({});
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setToken(null);
});

test("the side menu shows only the Ethics GenAIOps group and its pages", () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><SessionProvider>
    <MemoryRouter initialEntries={["/leaderboard"]}>
      <Routes><Route element={<Shell />}><Route path="/leaderboard" element={<p>page</p>} /></Route></Routes>
    </MemoryRouter>
  </SessionProvider></QueryClientProvider>);

  const side = screen.getByRole("navigation", { name: "Playground 메뉴" });
  expect(side.textContent).toBe("Ethics GenAIOpsLeaderboardModel EvaluationEvaluation History");
  expect(within(side).getAllByRole("link").map((a) => a.getAttribute("href"))).toEqual(["/leaderboard", "/request", "/history"]);
});
