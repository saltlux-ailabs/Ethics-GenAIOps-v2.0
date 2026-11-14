import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import type { Database } from "../src/db.ts";
import { engineClient, json, MODULES, startFakeEngine, testApp, type FakeEngine } from "./helpers.ts";

function fakeDb(ping: () => Promise<void>): Database {
  return { db: undefined as never, ping, close: async () => {} };
}

describe("health and engine proxy", () => {
  let engine: FakeEngine;

  before(async () => {
    engine = await startFakeEngine();
  });
  beforeEach(() => {
    engine.requests.length = 0;
    engine.handle((req, res) => json(res, 200, MODULES));
  });
  after(() => engine.close());

  test("liveness needs nothing", async () => {
    const app = testApp({ engine: engineClient("http://127.0.0.1:9") });
    const response = await app.inject({ url: "/api/health/live" });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { status: "ok" });
    await app.close();
  });

  test("ok when the engine answers and no database is configured", async () => {
    const app = testApp({ engine: engineClient(engine.url) });
    const response = await app.inject({ url: "/api/health" });
    const body = response.json();
    assert.equal(response.statusCode, 200);
    assert.equal(body.status, "ok");
    assert.equal(body.version, "0.1.0");
    assert.equal(body.engine.status, "ok");
    assert.equal(body.engine.modules, 2);
    assert.deepEqual(body.db, { status: "not_configured" });
    // 헬스체크는 재시도하지 않고 서비스 토큰을 붙인다
    assert.equal(engine.requests.length, 1);
    assert.equal(engine.requests[0]?.headers["x-ethics-service-token"], "svc-token");
    await app.close();
  });

  test("degraded with 503 when the engine rejects the service token", async () => {
    engine.handle((req, res) => json(res, 401, { detail: "invalid service token" }));
    const app = testApp({ engine: engineClient(engine.url) });
    const response = await app.inject({ url: "/api/health" });
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().status, "degraded");
    assert.equal(response.json().engine.code, "engine_auth_failed");
    assert.equal(engine.requests.length, 1);
    await app.close();
  });

  test("degraded when the engine is down or the database ping fails", async () => {
    const down = testApp({ engine: engineClient("http://127.0.0.1:9") });
    const downBody = (await down.inject({ url: "/api/health" })).json();
    assert.equal(downBody.engine.code, "engine_unavailable");
    await down.close();

    const app = testApp({
      engine: engineClient(engine.url),
      db: fakeDb(async () => {
        throw new Error("connect ECONNREFUSED mongodb://user:secret@db.internal");
      }),
    });
    const response = await app.inject({ url: "/api/health" });
    assert.equal(response.statusCode, 503);
    assert.equal(response.json().db.status, "error");
    assert.doesNotMatch(response.body, /secret|db\.internal/);
    await app.close();
  });

  test("database ok counts as healthy", async () => {
    const app = testApp({ engine: engineClient(engine.url), db: fakeDb(async () => {}) });
    const response = await app.inject({ url: "/api/health" });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().db.status, "ok");
    await app.close();
  });

  test("/api/modules passes the engine response through for viewers", async () => {
    const app = testApp({ engine: engineClient(engine.url) });
    const login = await app.inject({ method: "POST", url: "/api/auth/dev-login", payload: { userId: "dev-viewer" } });
    const response = await app.inject({ url: "/api/modules", headers: { authorization: `Bearer ${login.json().token}` } });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), MODULES);
    await app.close();
  });

  test("engine failures reach the client in the unified error format", async () => {
    engine.handle((req, res) => json(res, 500, { detail: "Traceback: secret internals" }));
    const app = testApp({ engine: engineClient(engine.url, { getRetries: 0 }) });
    const login = await app.inject({ method: "POST", url: "/api/auth/dev-login", payload: { userId: "dev-viewer" } });
    const response = await app.inject({ url: "/api/modules", headers: { authorization: `Bearer ${login.json().token}` } });
    assert.equal(response.statusCode, 502);
    assert.equal(response.json().error.code, "engine_error");
    assert.doesNotMatch(response.body, /Traceback/);
    await app.close();
  });
});
