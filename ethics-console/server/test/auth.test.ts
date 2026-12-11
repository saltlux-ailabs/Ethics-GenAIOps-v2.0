import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { requirePermission } from "../src/auth/plugin.ts";
import { can, canSee, permissionsOf } from "../src/auth/roles.ts";
import { issueToken, verifyToken } from "../src/auth/session.ts";
import { parseUsers } from "../src/auth/users.ts";
import { ConfigError } from "../src/config.ts";
import { engineClient, startFakeEngine, TEST_SECRET, TEST_USERS, testApp, type FakeEngine } from "./helpers.ts";

describe("session tokens", () => {
  test("round-trip, expiry and tampering", () => {
    const now = Date.UTC(2026, 9, 30, 9);
    const { token, expiresAt } = issueToken(TEST_SECRET, "dev-viewer", 10, now);
    assert.equal(expiresAt, "2026-10-30T09:10:00.000Z");
    assert.equal(verifyToken(TEST_SECRET, token, now), "dev-viewer");
    assert.equal(verifyToken(TEST_SECRET, token, now + 10 * 60_000), null);
    assert.equal(verifyToken("another-secret-0123456789abcdefgh", token, now), null);
    const [version, , signature] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ sub: "dev-admin", iat: 0, exp: 9e9 })).toString("base64url");
    assert.equal(verifyToken(TEST_SECRET, `${version}.${forged}.${signature}`, now), null);
    assert.equal(verifyToken(TEST_SECRET, "garbage", now), null);
  });
});

describe("roles", () => {
  const [viewer, requester, approver, admin] = TEST_USERS.list();

  test("permission table", () => {
    assert.ok(viewer && requester && approver && admin);
    assert.equal(can(viewer, "evaluation:request"), false);
    assert.equal(can(requester, "evaluation:request"), true);
    assert.equal(can(requester, "result:review"), false);
    assert.equal(can(approver, "result:review"), true);
    assert.equal(can(admin, "audit:read"), true);
    assert.deepEqual(permissionsOf(viewer), ["leaderboard:read", "registry:read", "evaluation:read", "result:read"]);
  });

  test("internal results are visible to their owner and internal:read holders only", () => {
    assert.ok(viewer && requester && approver && admin);
    const internal = { visibility: "internal", owner: "dev-requester" };
    assert.equal(canSee(viewer, { visibility: "public" }), true);
    assert.equal(canSee(viewer, {}), true);
    assert.equal(canSee(viewer, internal), false);
    assert.equal(canSee(requester, internal), true);
    assert.equal(canSee(requester, { visibility: "internal", owner: null }), false);
    assert.equal(canSee(approver, internal), true);
    assert.equal(canSee(admin, internal), true);
  });

  test("dev user file validation", () => {
    assert.throws(() => parseUsers({ users: [] }), ConfigError);
    assert.throws(() => parseUsers({ users: [{ id: "bad id", roles: ["viewer"] }] }), /id must match/);
    assert.throws(() => parseUsers({ users: [{ id: "a", roles: ["root"] }] }), /roles must be/);
    assert.throws(() => parseUsers({ users: [{ id: "a", roles: ["viewer"] }, { id: "a", roles: ["admin"] }] }), /duplicated/);
    assert.deepEqual(parseUsers({ users: [{ id: "a", roles: ["viewer"] }] }), [{ id: "a", name: "a", roles: ["viewer"] }]);
    // LUXIA 기본 역할이 있으면 표가 비어도 된다
    assert.deepEqual(parseUsers({ users: [] }, "luxia-users.json", true), []);
    assert.throws(() => parseUsers({}, "luxia-users.json", true), ConfigError);
  });
});

describe("auth routes", () => {
  let engine: FakeEngine;
  let app: FastifyInstance;

  before(async () => {
    engine = await startFakeEngine();
    app = testApp({ engine: engineClient(engine.url) });
    app.get("/api/test/review", { preHandler: requirePermission("result:review") }, async () => ({ ok: true }));
    await app.ready();
  });
  after(async () => {
    await app.close();
    await engine.close();
  });

  async function login(userId: string): Promise<string> {
    const response = await app.inject({ method: "POST", url: "/api/auth/dev-login", payload: { userId } });
    assert.equal(response.statusCode, 200);
    return response.json().token;
  }

  test("lists dev users without login", async () => {
    const response = await app.inject({ url: "/api/auth/dev-users" });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().map((u: { id: string }) => u.id), ["dev-viewer", "dev-requester", "dev-approver", "dev-admin"]);
  });

  test("dev login returns a token that /api/me accepts", async () => {
    const token = await login("dev-requester");
    const me = await app.inject({ url: "/api/me", headers: { authorization: `Bearer ${token}` } });
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().id, "dev-requester");
    assert.ok(me.json().permissions.includes("evaluation:request"));
  });

  test("unknown dev users and malformed bodies are rejected", async () => {
    const unknown = await app.inject({ method: "POST", url: "/api/auth/dev-login", payload: { userId: "nobody" } });
    assert.equal(unknown.statusCode, 400);
    assert.equal(unknown.json().error.code, "bad_request");
    const malformed = await app.inject({ method: "POST", url: "/api/auth/dev-login", payload: { user: "dev-viewer" } });
    assert.equal(malformed.statusCode, 400);
    assert.equal(malformed.json().error.code, "validation_error");
    assert.ok(malformed.json().error.requestId);
  });

  test("routes require login by default", async () => {
    const missing = await app.inject({ url: "/api/me" });
    assert.equal(missing.statusCode, 401);
    assert.equal(missing.json().error.message, "로그인 필요");
    const invalid = await app.inject({ url: "/api/me", headers: { authorization: "Bearer v1.x.y" } });
    assert.equal(invalid.statusCode, 401);
    const unknownRoute = await app.inject({ url: "/api/nothing" });
    assert.equal(unknownRoute.statusCode, 401);
  });

  test("public routes ignore stale tokens", async () => {
    const response = await app.inject({ url: "/api/auth/dev-users", headers: { authorization: "Bearer stale" } });
    assert.equal(response.statusCode, 200);
  });

  test("permissions are checked per route", async () => {
    const viewer = await app.inject({ url: "/api/test/review", headers: { authorization: `Bearer ${await login("dev-viewer")}` } });
    assert.equal(viewer.statusCode, 403);
    assert.equal(viewer.json().error.code, "forbidden");
    const approver = await app.inject({ url: "/api/test/review", headers: { authorization: `Bearer ${await login("dev-approver")}` } });
    assert.equal(approver.statusCode, 200);
    const admin = await app.inject({ url: "/api/test/review", headers: { authorization: `Bearer ${await login("dev-admin")}` } });
    assert.equal(admin.statusCode, 200);
  });

  test("logged-in unknown routes get the unified 404", async () => {
    const response = await app.inject({ url: "/api/nothing", headers: { authorization: `Bearer ${await login("dev-viewer")}` } });
    assert.equal(response.statusCode, 404);
    assert.equal(response.json().error.code, "not_found");
    assert.equal(response.headers["x-request-id"], response.json().error.requestId);
  });
});
