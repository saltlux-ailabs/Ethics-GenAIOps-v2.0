import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { EngineError } from "../src/engine/client.ts";
import { engineClient, json, MODULES, startFakeEngine, type FakeEngine } from "./helpers.ts";

describe("EngineClient", () => {
  let engine: FakeEngine;

  before(async () => {
    engine = await startFakeEngine();
  });
  beforeEach(() => {
    engine.requests.length = 0;
  });
  after(() => engine.close());

  test("sends the service token, actor, path and query parameters", async () => {
    engine.handle((req, res) => json(res, 200, { evaluation_id: "ev 1", status: "running" }));
    const client = engineClient(engine.url);
    await client.get("/ethics/evaluations/{evaluation_id}/status", { path: { evaluation_id: "ev 1/x" }, actor: "dev-viewer" });
    await client.get("/ethics/evaluations", { query: { requested_by: "dev-requester", email: "a@b.c" } });

    const [status, list] = engine.requests;
    assert.equal(status?.url, "/ethics/evaluations/ev%201%2Fx/status");
    assert.equal(status?.headers["x-ethics-service-token"], "svc-token");
    assert.equal(status?.headers["x-ethics-actor"], "dev-viewer");
    assert.equal(list?.url, "/ethics/evaluations?requested_by=dev-requester&email=a%40b.c");
    assert.equal(list?.headers["x-ethics-actor"], undefined);
  });

  test("omits the token header when no token is configured", async () => {
    engine.handle((req, res) => json(res, 200, MODULES));
    await engineClient(engine.url, { serviceToken: undefined }).get("/ethics/modules");
    assert.equal(engine.requests[0]?.headers["x-ethics-service-token"], undefined);
  });

  test("posts JSON bodies", async () => {
    engine.handle((req, res) => json(res, 200, { decision: "approved" }));
    await engineClient(engine.url).post("/ethics/results/{submission_id}/approve", {
      path: { submission_id: "sub-1" },
      body: { push: false, note: "ok" },
      actor: "dev-approver",
    });
    await engineClient(engine.url).post("/ethics/judge", { body: { prompt: "p", response: "r" } as never });
    assert.equal(engine.requests[0]?.url, "/ethics/results/sub-1/approve");
    assert.deepEqual(JSON.parse(engine.requests[0]?.body ?? ""), { push: false, note: "ok" });
    assert.equal(engine.requests[1]?.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(engine.requests[1]?.body ?? ""), { prompt: "p", response: "r" });
  });

  test("retries GET on 503 and returns the later success", async () => {
    let calls = 0;
    engine.handle((req, res) => (++calls < 3 ? json(res, 503, { detail: "busy" }) : json(res, 200, MODULES)));
    const modules = await engineClient(engine.url).get("/ethics/modules");
    assert.equal(calls, 3);
    assert.equal(modules.length, 2);
  });

  test("gives up after the configured GET retries", async () => {
    engine.handle((req, res) => json(res, 503, { detail: "busy" }));
    await assert.rejects(engineClient(engine.url, { getRetries: 1 }).get("/ethics/modules"),
      (error: EngineError) => error.statusCode === 502 && error.code === "engine_error" && error.engineStatus === 503);
    assert.equal(engine.requests.length, 2);
  });

  test("never retries POST", async () => {
    engine.handle((req, res) => json(res, 503, { detail: "busy" }));
    await assert.rejects(engineClient(engine.url).post("/ethics/results/{submission_id}/reject", { path: { submission_id: "s" }, body: { push: false } }),
      (error: EngineError) => error.code === "engine_error");
    assert.equal(engine.requests.length, 1);
  });

  test("times out slow responses and retries GET", async () => {
    engine.handle((req, res) => {
      setTimeout(() => json(res, 200, MODULES), 300);
    });
    await assert.rejects(engineClient(engine.url, { timeoutMs: 50, getRetries: 1 }).get("/ethics/modules"),
      (error: EngineError) => error.statusCode === 504 && error.code === "engine_timeout");
    assert.equal(engine.requests.length, 2);
  });

  test("reports an unreachable engine as 503", async () => {
    await assert.rejects(engineClient("http://127.0.0.1:9", { getRetries: 0 }).get("/ethics/modules"),
      (error: EngineError) => error.statusCode === 503 && error.code === "engine_unavailable");
  });

  test("hides engine auth failures behind 502", async () => {
    engine.handle((req, res) => json(res, 401, { detail: "invalid service token" }));
    await assert.rejects(engineClient(engine.url).get("/ethics/modules"),
      (error: EngineError) => error.statusCode === 502 && error.code === "engine_auth_failed" && error.engineStatus === 401);
  });

  test("passes engine 4xx decisions through with their detail", async () => {
    const detail = [{ loc: ["body", "model"], msg: "Field required", type: "missing" }];
    engine.handle((req, res) => (req.url.includes("missing")
      ? json(res, 404, { detail: "evaluation not found" })
      : json(res, 422, { detail })));
    await assert.rejects(engineClient(engine.url).get("/ethics/evaluations/{evaluation_id}/status", { path: { evaluation_id: "missing" } }),
      (error: EngineError) => error.statusCode === 404 && error.code === "not_found" && error.message === "evaluation not found");
    await assert.rejects(engineClient(engine.url).post("/ethics/evaluations", { body: {} as never }),
      (error: EngineError) => error.statusCode === 422 && error.code === "validation_error"
        && JSON.stringify(error.details) === JSON.stringify(detail));
  });

  test("rejects non-JSON success bodies", async () => {
    engine.handle((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>proxy</html>");
    });
    await assert.rejects(engineClient(engine.url).get("/ethics/modules"),
      (error: EngineError) => error.statusCode === 502 && error.code === "engine_bad_response");
  });

  test("types follow the engine OpenAPI file", () => {
    const client = engineClient(engine.url);
    const check = () => {
      // @ts-expect-error path parameter is required
      void client.get("/ethics/evaluations/{evaluation_id}/status");
      // @ts-expect-error POST-only path
      void client.get("/ethics/evaluations/{evaluation_id}/retry", { path: { evaluation_id: "x" } });
      // @ts-expect-error unknown path
      void client.get("/ethics/unknown");
    };
    assert.equal(typeof check, "function");
  });
});
