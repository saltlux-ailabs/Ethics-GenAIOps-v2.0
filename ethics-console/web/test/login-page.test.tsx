// 로그인 화면: 서버가 luxia면 들어오자마자 LUXIA 로그인을 한 번 확인하고, dev면 개발용 사용자를 고른다
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { getToken, setToken } from "../src/api/client.ts";
import { SessionProvider } from "../src/auth/session.tsx";
import { LoginPage } from "../src/pages/Login.tsx";

let mode: object;
let luxiaStatus: number;
let luxiaCalls: number;

beforeEach(() => {
  mode = { mode: "luxia", loginUrl: "https://platform.example/login" };
  luxiaStatus = 200;
  luxiaCalls = 0;
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === "/api/auth/mode") return Response.json(mode);
    if (path === "/api/auth/luxia-login") {
      luxiaCalls += 1;
      if (luxiaStatus === 200) return Response.json({ token: "session-token", user: { id: "alice@example.com", name: "앨리스", roles: ["viewer"] } });
      return Response.json({ error: { code: luxiaStatus === 401 ? "luxia_login_required" : "forbidden", message: "거절" } }, { status: luxiaStatus });
    }
    if (path === "/api/auth/dev-users") return Response.json([{ id: "dev-viewer", name: "개발 열람자", roles: ["viewer"] }]);
    if (path === "/api/me") return Response.json({ id: "alice@example.com", name: "앨리스", roles: ["viewer"], permissions: [] });
    return Response.json({ error: { code: "not_found", message: path } }, { status: 404 });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setToken(null);
});

function renderLogin() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <SessionProvider>
          <MemoryRouter initialEntries={[{ pathname: "/login", state: { from: "/history" } }]}>
            <Routes>
              <Route path="/login" element={<LoginPage />} />
              <Route path="/history" element={<p>이력 화면</p>} />
            </Routes>
          </MemoryRouter>
        </SessionProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

describe("LUXIA login", () => {
  test("a LUXIA login goes straight to the page the user opened, checking once", async () => {
    renderLogin();
    expect(await screen.findByText("이력 화면")).toBeTruthy();
    expect(getToken()).toBe("session-token");
    expect(luxiaCalls).toBe(1);
  });

  test("without a LUXIA login it links to LUXIA and checks again on request", async () => {
    luxiaStatus = 401;
    renderLogin();
    expect(await screen.findByText("LUXIA 로그인이 필요합니다")).toBeTruthy();
    expect(screen.getByRole("link", { name: "LUXIA 로그인" }).getAttribute("href")).toBe("https://platform.example/login");
    // 실패한 확인이 다시 확인을 부르지 않는다
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(luxiaCalls).toBe(1);

    luxiaStatus = 200;
    fireEvent.click(screen.getByRole("button", { name: "다시 확인" }));
    expect(await screen.findByText("이력 화면")).toBeTruthy();
    expect(luxiaCalls).toBe(2);
  });

  test("an account missing from the users file is told so, with no LUXIA login link", async () => {
    luxiaStatus = 403;
    renderLogin();
    expect(await screen.findByText("사용 권한이 없는 계정입니다")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "LUXIA 로그인" })).toBeNull();
  });
});

describe("dev login", () => {
  test("lists the dev users and never calls the LUXIA login", async () => {
    mode = { mode: "dev", loginUrl: null };
    renderLogin();
    expect(await screen.findByText("개발용 로그인")).toBeTruthy();
    expect(await screen.findByText("개발 열람자")).toBeTruthy();
    await waitFor(() => expect(luxiaCalls).toBe(0));
  });
});
