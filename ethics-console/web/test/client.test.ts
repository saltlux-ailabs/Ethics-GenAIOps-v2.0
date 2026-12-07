// 401 처리: 지금 세션의 토큰으로 보낸 요청이 401일 때만 로그아웃한다
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, setToken, setUnauthorizedHandler } from "../src/api/client.ts";

let logouts: number;
let release: () => void;

beforeEach(() => {
  logouts = 0;
  // 로그아웃처럼 토큰을 지운다
  setUnauthorizedHandler(() => {
    logouts += 1;
    setToken(null);
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.stubGlobal("fetch", vi.fn(async () => {
    await gate;
    return Response.json({ error: { code: "unauthorized", message: "만료" } }, { status: 401 });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  setUnauthorizedHandler(null);
  setToken(null);
});

describe("401 answers", () => {
  test("several 401s for the same session log out once", async () => {
    setToken("session-a");
    const calls = Promise.allSettled([api("/api/evaluations"), api("/api/benchmarks")]);
    release();
    await calls;
    expect(logouts).toBe(1);
  });

  test("a late 401 from an earlier session does not end a newer one", async () => {
    setToken("session-a");
    const call = api("/api/evaluations");
    setToken("session-b");
    release();
    await expect(call).rejects.toMatchObject({ status: 401 });
    expect(logouts).toBe(0);
  });

  test("a 401 for a request sent without a token does not log out", async () => {
    const call = api("/api/auth/luxia-login", { method: "POST" });
    release();
    await expect(call).rejects.toMatchObject({ status: 401 });
    expect(logouts).toBe(0);
  });

  test("a 401 for the current session logs out", async () => {
    setToken("session-a");
    const call = api("/api/me");
    release();
    await expect(call).rejects.toMatchObject({ status: 401 });
    expect(logouts).toBe(1);
  });
});
