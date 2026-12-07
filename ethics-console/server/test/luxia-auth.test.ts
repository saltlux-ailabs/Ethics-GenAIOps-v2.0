// AUTH_MODE=luxia: LUXIA 토큰 쿠키 → 가짜 LUXIA 사용자 정보 API로 확인 → 우리 세션 토큰
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { fetchLuxiaUserId, parseLuxiaUserId, readCookie } from "../src/auth/luxia.ts";
import { canSee } from "../src/auth/roles.ts";
import { UserDirectory } from "../src/auth/users.ts";
import type { LuxiaAuthConfig } from "../src/config.ts";
import { engineClient, json, startFakeEngine, testApp, type FakeEngine } from "./helpers.ts";

const USERS = new UserDirectory([
  { id: "alice@example.com", name: "앨리스", roles: ["viewer", "requester"] },
  { id: "bob@example.com", name: "밥", roles: ["viewer"] },
]);

// 토큰별 응답. 그 밖의 토큰은 만료로 본다
const LUXIA_USERS: Record<string, unknown> = {
  "alice-token": { res: "ok", msg: "", data: { email: "Alice@Example.com", name: "alice" } },
  "bob-token": { res: "ok", msg: "", data: { email: "bob@example.com" } },
  "outsider-token": { res: "ok", msg: "", data: { email: "outsider@example.com" } },
  "no-email-token": { res: "ok", msg: "", data: { name: "nobody" } },
  "refused-token": { res: "fail", msg: "Invalid token" },
};

async function startFakeLuxia(): Promise<FakeEngine> {
  return startFakeEngine((req, res) => {
    if (req.url !== "/users/myinfo") return json(res, 404, {});
    const token = req.headers.authorization;
    if (token === "broken-token") return json(res, 500, { res: "fail" });
    const body = typeof token === "string" ? LUXIA_USERS[token] : undefined;
    if (!body) return json(res, 401, { res: "fail", msg: "Unauthorized" });
    json(res, 200, body);
  });
}

describe("LUXIA token helpers", () => {
  test("reads one cookie among many and decodes it", () => {
    assert.equal(readCookie("a=1; accessToken=x%2Ey; b=2", "accessToken"), "x.y");
    assert.equal(readCookie("myaccessToken=z", "accessToken"), undefined);
    assert.equal(readCookie("accessToken=", "accessToken"), undefined);
    assert.equal(readCookie(undefined, "accessToken"), undefined);
  });

  test("takes the user ID from the data envelope or the body", () => {
    assert.equal(parseLuxiaUserId({ res: "ok", data: { email: " Bob@Example.com " } }, "email"), "bob@example.com");
    assert.equal(parseLuxiaUserId({ _id: "6789adab81c2d0e0999e2899" }, "_id"), "6789adab81c2d0e0999e2899");
    assert.throws(() => parseLuxiaUserId({ res: "ok", data: { email: "bad id" } }, "email"), { code: "luxia_bad_response" });
    assert.throws(() => parseLuxiaUserId({ res: "fail" }, "email"), { code: "luxia_login_required" });
    assert.throws(() => parseLuxiaUserId([], "email"), { code: "luxia_bad_response" });
  });
});

describe("LUXIA user info call", () => {
  let luxia: FakeEngine;
  const config = (overrides: Partial<LuxiaAuthConfig> = {}): LuxiaAuthConfig => ({
    myinfoUrl: `${luxia.url}/users/myinfo`,
    tokenCookie: "accessToken",
    tokenHeader: "authorization",
    tokenScheme: undefined,
    userIdField: "email",
    timeoutMs: 2_000,
    loginUrl: undefined,
    recheckMinutes: 5,
    ...overrides,
  });

  before(async () => {
    luxia = await startFakeLuxia();
  });
  after(async () => {
    await luxia.close();
  });

  test("sends the token in the configured header, with the scheme when one is set", async () => {
    assert.equal(await fetchLuxiaUserId(config(), "alice-token"), "alice@example.com");
    assert.equal(luxia.requests.at(-1)?.headers.authorization, "alice-token");
    await assert.rejects(fetchLuxiaUserId(config({ tokenScheme: "Bearer" }), "alice-token"), { code: "luxia_login_required" });
    assert.equal(luxia.requests.at(-1)?.headers.authorization, "Bearer alice-token");
  });

  test("maps LUXIA failures to login required, unavailable or bad response", async () => {
    await assert.rejects(fetchLuxiaUserId(config(), "expired-token"), { statusCode: 401, code: "luxia_login_required" });
    await assert.rejects(fetchLuxiaUserId(config(), "refused-token"), { statusCode: 401, code: "luxia_login_required" });
    await assert.rejects(fetchLuxiaUserId(config(), "broken-token"), { statusCode: 502, code: "luxia_unavailable" });
    await assert.rejects(fetchLuxiaUserId(config(), "no-email-token"), { statusCode: 502, code: "luxia_bad_response" });
    await assert.rejects(fetchLuxiaUserId(config({ myinfoUrl: "http://127.0.0.1:9/users/myinfo" }), "alice-token"),
      { statusCode: 502, code: "luxia_unavailable" });
  });
});

describe("luxia login route", () => {
  let luxia: FakeEngine;
  let app: FastifyInstance;

  before(async () => {
    luxia = await startFakeLuxia();
    app = testApp({
      engine: engineClient("http://127.0.0.1:9"),
      users: USERS,
      env: {
        AUTH_MODE: "luxia",
        LUXIA_MYINFO_URL: `${luxia.url}/users/myinfo`,
        LUXIA_USERS_FILE: "unused.json",
        LUXIA_LOGIN_URL: "https://platform.example/login",
      },
    });
    await app.ready();
  });
  after(async () => {
    await app.close();
    await luxia.close();
  });

  const luxiaLogin = (cookie?: string) =>
    app.inject({ method: "POST", url: "/api/auth/luxia-login", headers: cookie ? { cookie } : {} });

  test("tells the screen which login to use, and has no dev login", async () => {
    const mode = await app.inject({ url: "/api/auth/mode" });
    assert.deepEqual(mode.json(), { mode: "luxia", loginUrl: "https://platform.example/login" });
    assert.equal((await app.inject({ url: "/api/auth/dev-users" })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: "/api/auth/dev-login", payload: { userId: "alice@example.com" } })).statusCode, 401);
  });

  test("a LUXIA cookie of a listed user gives a session token that /api/me accepts", async () => {
    const response = await luxiaLogin("theme=dark; accessToken=alice-token");
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().user.id, "alice@example.com");
    const me = await app.inject({ url: "/api/me", headers: { authorization: `Bearer ${response.json().token}`, cookie: "accessToken=alice-token" } });
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().name, "앨리스");
    assert.ok(me.json().permissions.includes("evaluation:request"));
    // LUXIA에는 토큰 헤더만 보내고 우리 쪽 쿠키는 넘기지 않는다
    assert.equal(luxia.requests.at(-1)?.headers.cookie, undefined);
  });

  test("after login, the same cookie passes without another LUXIA request", async () => {
    const login = await luxiaLogin("accessToken=alice-token");
    const calls = luxia.requests.length;
    const headers = { authorization: `Bearer ${login.json().token}`, cookie: "accessToken=alice-token" };
    assert.equal((await app.inject({ url: "/api/me", headers })).statusCode, 200);
    assert.equal((await app.inject({ url: "/api/me", headers })).statusCode, 200);
    assert.equal(luxia.requests.length, calls);
  });

  test("the session token alone is refused once the LUXIA cookie is gone", async () => {
    const login = await luxiaLogin("accessToken=alice-token");
    const me = await app.inject({ url: "/api/me", headers: { authorization: `Bearer ${login.json().token}` } });
    assert.equal(me.statusCode, 401);
    assert.equal(me.json().error.code, "luxia_login_required");
  });

  test("the session token is refused when the cookie belongs to another listed user", async () => {
    const login = await luxiaLogin("accessToken=alice-token");
    const me = await app.inject({ url: "/api/me", headers: { authorization: `Bearer ${login.json().token}`, cookie: "accessToken=bob-token" } });
    assert.equal(me.statusCode, 401);
    assert.equal(me.json().error.code, "luxia_login_required");
  });

  test("public routes work without a cookie", async () => {
    assert.equal((await app.inject({ url: "/api/auth/mode" })).statusCode, 200);
  });

  test("no cookie or an expired token asks for LUXIA login", async () => {
    const before = luxia.requests.length;
    const missing = await luxiaLogin();
    assert.equal(missing.statusCode, 401);
    assert.equal(missing.json().error.code, "luxia_login_required");
    assert.equal(luxia.requests.length, before);
    const expired = await luxiaLogin("accessToken=expired-token");
    assert.equal(expired.statusCode, 401);
    assert.equal(expired.json().error.code, "luxia_login_required");
  });

  test("a LUXIA user missing from the users file is refused", async () => {
    const response = await luxiaLogin("accessToken=outsider-token");
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().error.code, "forbidden");
  });

  test("a LUXIA outage is a 502, not a login failure", async () => {
    const response = await luxiaLogin("accessToken=broken-token");
    assert.equal(response.statusCode, 502);
    assert.equal(response.json().error.code, "luxia_unavailable");
  });
});

describe("luxia login with default roles", () => {
  let luxia: FakeEngine;
  let app: FastifyInstance;
  // 누구나 열람·요청, 표에는 승인자 한 사람만
  const users = new UserDirectory([{ id: "alice@example.com", name: "앨리스", roles: ["approver"] }], ["viewer", "requester"]);

  before(async () => {
    luxia = await startFakeLuxia();
    app = testApp({
      engine: engineClient("http://127.0.0.1:9"),
      users,
      env: { AUTH_MODE: "luxia", LUXIA_MYINFO_URL: `${luxia.url}/users/myinfo`, LUXIA_USERS_FILE: "unused.json" },
    });
    await app.ready();
  });
  after(async () => {
    await app.close();
    await luxia.close();
  });

  async function me(token: string) {
    const login = await app.inject({ method: "POST", url: "/api/auth/luxia-login", headers: { cookie: `accessToken=${token}` } });
    assert.equal(login.statusCode, 200);
    const response = await app.inject({ url: "/api/me", headers: { authorization: `Bearer ${login.json().token}`, cookie: `accessToken=${token}` } });
    assert.equal(response.statusCode, 200);
    return response.json();
  }

  test("a LUXIA user missing from the users file can view and request, but not see others' internal results", async () => {
    const outsider = await me("outsider-token");
    assert.equal(outsider.id, "outsider@example.com");
    assert.deepEqual(outsider.roles, ["viewer", "requester"]);
    assert.ok(outsider.permissions.includes("evaluation:request"));
    assert.ok(!outsider.permissions.includes("internal:read"));
    const user = users.get("outsider@example.com")!;
    assert.equal(canSee(user, { visibility: "internal", owner: "alice@example.com" }), false);
    assert.equal(canSee(user, { visibility: "internal", owner: "outsider@example.com" }), true);
  });

  test("the users file adds roles on top of the default ones", async () => {
    const alice = await me("alice-token");
    assert.equal(alice.name, "앨리스");
    assert.deepEqual(alice.roles, ["viewer", "requester", "approver"]);
    assert.ok(alice.permissions.includes("internal:read"));
  });
});

describe("dev mode", () => {
  test("reports dev login and has no LUXIA login route", async () => {
    const app = testApp({ engine: engineClient("http://127.0.0.1:9") });
    await app.ready();
    assert.deepEqual((await app.inject({ url: "/api/auth/mode" })).json(), { mode: "dev", loginUrl: null });
    assert.equal((await app.inject({ method: "POST", url: "/api/auth/luxia-login", headers: { cookie: "accessToken=alice-token" } })).statusCode, 401);
    await app.close();
  });
});
