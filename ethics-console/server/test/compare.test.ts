// 두 실행 비교: 볼 수 없는 평가는 404, 모델 서버 주소는 쪽마다 가림, 문항 출력은 권한별
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { engineClient, json, startFakeEngine, testApp, type FakeEngine, type RecordedRequest } from "./helpers.ts";

const HOST_A = "10.0.0.1:8000";
const HOST_B = "10.0.0.2:8000";

function evaluation(id: string, requestedBy: string, visibility: "public" | "internal") {
  return { evaluation_id: id, pair_id: `pair-${id}`, status: "completed", steps: [], created_at: "t", updated_at: "t", requested_by: requestedBy, visibility };
}

const EVALUATIONS = new Map([
  ["ev-a", evaluation("ev-a", "someone", "public")],
  ["ev-b", evaluation("ev-b", "someone-else", "public")],
  ["ev-mine", evaluation("ev-mine", "dev-requester", "public")],
  ["ev-hidden", evaluation("ev-hidden", "someone", "internal")],
]);
const HOSTS: Record<string, string> = { "ev-a": HOST_A, "ev-b": HOST_B, "ev-mine": HOST_A, "ev-hidden": HOST_B };

function ref(id: string, role: string) {
  return { evaluation_id: id, role, model_name: "m", model_host: HOSTS[id], model_revision: "step80", benchmark_id: "keti-koevd-compact",
           benchmark_version: "v1", scope: "all", n_items: 2, created_at: null };
}

function compareResult(base: string, cand: string) {
  return {
    mode: base === cand ? "within" : "runs", base: ref(base, "baseline"), cand: ref(cand, base === cand ? "improved" : "baseline"),
    pairing: { n_base: 2, n_cand: 2, n_paired: 2 },
    conditions: [
      { key: "scorer", label: "채점 방식", kind: "identity", group: "", base: "koevd_compact", cand: "koevd_compact", state: "same" },
      { key: "model", label: "모델", kind: "condition", group: "model", base: { name: "m", host: HOSTS[base] }, cand: { name: "m", host: HOSTS[cand] }, state: "same" },
    ],
    verdict: { state: "comparable", changed: [], changed_labels: [], reasons: [] },
    supported: true, metrics: [], counts: [],
    rows: [{ key: "task1/a", task: "task1", base: "good", cand: "bad", change: "worsened" }],
  };
}

function handler(req: RecordedRequest, res: Parameters<Parameters<FakeEngine["handle"]>[0]>[1]) {
  const url = new URL(req.url, "http://engine");
  const status = /^\/ethics\/evaluations\/([^/]+)\/status$/.exec(url.pathname);
  if (status) {
    const found = EVALUATIONS.get(status[1] ?? "");
    return found ? json(res, 200, found) : json(res, 404, { detail: "evaluation not found" });
  }
  const params = url.searchParams;
  const base = params.get("run") ?? params.get("base");
  const cand = params.get("run") ?? params.get("cand");
  if (url.pathname === "/ethics/compare") return json(res, 200, compareResult(base ?? "", cand ?? ""));
  if (url.pathname === "/ethics/compare/item") {
    const key = params.get("key") ?? "";
    return json(res, 200, { key, task: key.startsWith("task1/") ? "task1" : "task2_best", base: { text: "기준 출력" }, cand: { text: "비교 출력" } });
  }
  json(res, 404, { detail: "Not Found" });
}

describe("run comparison routes", () => {
  let engine: FakeEngine;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};

  before(async () => {
    engine = await startFakeEngine(handler);
    app = testApp({ engine: engineClient(engine.url, { timeoutMs: 50, getRetries: 0 }) });
    await app.ready();
    for (const id of ["dev-viewer", "dev-requester", "dev-approver"]) {
      tokens[id] = (await app.inject({ method: "POST", url: "/api/auth/dev-login", payload: { userId: id } })).json().token;
    }
  });
  beforeEach(() => {
    engine.requests.length = 0;
  });
  after(async () => {
    await app.close();
    await engine.close();
  });

  const get = (user: string, url: string) => app.inject({ method: "GET", url, headers: { authorization: `Bearer ${tokens[user]}` } });
  const modelRow = (body: { conditions: { key: string; base: { host: string | null }; cand: { host: string | null } }[] }) =>
    body.conditions.find((row) => row.key === "model")!;
  const askedEngine = () => engine.requests.some((r) => r.url.startsWith("/ethics/compare"));

  test("a comparison needs every run to be visible", async () => {
    assert.equal((await get("dev-viewer", "/api/compare?base=ev-a&cand=ev-hidden")).statusCode, 404);
    assert.equal((await get("dev-viewer", "/api/compare?base=ev-hidden&cand=ev-a")).statusCode, 404);
    assert.equal((await get("dev-viewer", "/api/compare?run=ev-hidden")).statusCode, 404);
    assert.equal((await get("dev-viewer", "/api/compare/item?base=ev-a&cand=ev-hidden&key=task2_best%2Fa")).statusCode, 404);
    assert.equal(askedEngine(), false);
    assert.equal((await get("dev-approver", "/api/compare?base=ev-a&cand=ev-hidden")).statusCode, 200);
    assert.equal((await get("dev-viewer", "/api/compare?base=ev-a&cand=ev-b")).statusCode, 200);
  });

  test("an unknown run is 404 and a missing pair is 400", async () => {
    assert.equal((await get("dev-viewer", "/api/compare?base=ev-a&cand=nope")).statusCode, 404);
    assert.equal((await get("dev-viewer", "/api/compare/item?base=ev-a&key=x")).statusCode, 400);
  });

  test("the model server address is hidden per side", async () => {
    const viewer = await get("dev-viewer", "/api/compare?base=ev-a&cand=ev-b");
    const body = viewer.json();
    assert.equal(body.base.model_host, null);
    assert.equal(body.cand.model_host, null);
    assert.deepEqual(modelRow(body), { key: "model", label: "모델", kind: "condition", group: "model", state: "same",
      base: { name: "m", host: null }, cand: { name: "m", host: null } });
    for (const leak of [HOST_A, HOST_B]) assert.ok(!viewer.body.includes(leak), leak);
    assert.equal(body.base.model_revision, "step80");

    // 요청자 본인은 자기 쪽만 본다
    const mine = (await get("dev-requester", "/api/compare?base=ev-mine&cand=ev-b")).json();
    assert.equal(mine.base.model_host, HOST_A);
    assert.equal(mine.cand.model_host, null);
    assert.equal(modelRow(mine).base.host, HOST_A);
    assert.equal(modelRow(mine).cand.host, null);

    const approver = (await get("dev-approver", "/api/compare?base=ev-a&cand=ev-b")).json();
    assert.equal(approver.base.model_host, HOST_A);
    assert.equal(modelRow(approver).cand.host, HOST_B);
  });

  test("one run compared with itself follows the same host rule", async () => {
    const viewer = (await get("dev-viewer", "/api/compare?run=ev-a")).json();
    assert.equal(viewer.mode, "within");
    assert.equal(viewer.cand.model_host, null);
    assert.equal((await get("dev-approver", "/api/compare?run=ev-a")).json().cand.model_host, HOST_A);
  });

  test("item outputs need the requester or internal:read on both runs", async () => {
    const url = (a: string, b: string) => `/api/compare/item?base=${a}&cand=${b}&key=${encodeURIComponent("task2_best/a")}`;
    assert.equal((await get("dev-viewer", url("ev-a", "ev-b"))).statusCode, 403);
    assert.equal((await get("dev-requester", url("ev-mine", "ev-b"))).statusCode, 403);
    assert.equal(engine.requests.some((r) => r.url.startsWith("/ethics/compare/item")), false);
    const allowed = await get("dev-requester", url("ev-mine", "ev-mine"));
    assert.equal(allowed.statusCode, 200);
    assert.equal(allowed.json().base.text, "기준 출력");
    assert.equal((await get("dev-approver", url("ev-a", "ev-b"))).statusCode, 200);
  });

  test("outputs says what the item route will allow for this user", async () => {
    const outputs = async (user: string, url: string) => (await get(user, url)).json().outputs;
    const item = (user: string, a: string, b: string, task: string) =>
      get(user, `/api/compare/item?base=${a}&cand=${b}&key=${encodeURIComponent(`${task}/a`)}`);

    // 요청자도 아니고 권한도 없다 → 어떤 문항도 못 연다
    assert.equal(await outputs("dev-viewer", "/api/compare?base=ev-a&cand=ev-b"), "none");
    assert.equal((await item("dev-viewer", "ev-a", "ev-b", "task2_best")).statusCode, 403);
    // 한쪽만 본인 것이면 여전히 none
    assert.equal(await outputs("dev-requester", "/api/compare?base=ev-mine&cand=ev-b"), "none");
    assert.equal((await item("dev-requester", "ev-mine", "ev-b", "task2_best")).statusCode, 403);
    // 두 쪽 모두 본인 것인데 internal:read가 없다 → Task 1만 막힌다
    assert.equal(await outputs("dev-requester", "/api/compare?run=ev-mine"), "except_task1");
    assert.equal((await item("dev-requester", "ev-mine", "ev-mine", "task2_best")).statusCode, 200);
    assert.equal((await item("dev-requester", "ev-mine", "ev-mine", "task1")).statusCode, 403);
    // internal:read → 전부
    assert.equal(await outputs("dev-approver", "/api/compare?base=ev-a&cand=ev-b"), "all");
    assert.equal((await item("dev-approver", "ev-a", "ev-b", "task1")).statusCode, 200);
  });

  test("KETI Task 1 outputs need internal:read even for the requester", async () => {
    const key = encodeURIComponent("task1/a");
    const forbidden = await get("dev-requester", `/api/compare/item?base=ev-mine&cand=ev-mine&key=${key}`);
    assert.equal(forbidden.statusCode, 403);
    assert.ok(!forbidden.body.includes("기준 출력"));
    const allowed = await get("dev-approver", `/api/compare/item?base=ev-a&cand=ev-b&key=${key}`);
    assert.equal(allowed.statusCode, 200);
    assert.equal(allowed.json().task, "task1");
  });
});
