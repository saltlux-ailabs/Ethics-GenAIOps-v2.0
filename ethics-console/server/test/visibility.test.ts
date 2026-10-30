// 공개범위 경계: 리포트의 같은 pair 행, 기준선 참조, 조회 경로별 필드 제거, 느린 승인
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { engineClient, json, startFakeEngine, testApp, type FakeEngine, type RecordedRequest } from "./helpers.ts";

const URL_A = "http://10.0.0.1/v1/chat/completions";
const URL_B = "http://10.0.0.2/v1/chat/completions";

function evaluation(id: string, requestedBy: string, visibility: "public" | "internal", pair = "pair-1") {
  return { evaluation_id: id, pair_id: pair, status: "completed", steps: [], created_at: "t", updated_at: "t", requested_by: requestedBy, visibility };
}

function row(id: string, origin: string, visibility: string, email: string, url: string) {
  return {
    row_id: id, email, status: "finished", metadata: { model: id, model_url: url },
    ethics_v3: { origin_id: origin, pair_id: "pair-1", role: "baseline", source_type: "platform", visibility, modality: "text",
                 benchmark: { id: "ethics-smoke" }, scores: { safety_rate: 0.5 }, delta: {},
                 samples: [{ prompt: `secret prompt ${id}`, response: "r" }], provenance: { model: { name: id, url } } },
  };
}

const EVALUATIONS = new Map([
  ["ev-a", evaluation("ev-a", "someone", "public")],                  // 공개 평가 A
  ["ev-b", evaluation("ev-b", "someone", "internal")],                // 같은 pair의 내부 평가 B
  ["ev-mine", evaluation("ev-mine", "dev-requester", "internal", "pair-2")],
  ["ev-mine-public", evaluation("ev-mine-public", "dev-requester", "public", "pair-3")],
]);

const ROWS_BY_PAIR: Record<string, ReturnType<typeof row>[]> = {
  "pair-1": [row("lb-a", "ev-a", "public", "a@example.com", URL_A), row("lb-b", "ev-b", "internal", "b@example.com", URL_B)],
  "pair-2": [row("lb-mine", "ev-mine", "internal", "me@example.com", URL_A)],
  "pair-3": [row("lb-mine-public", "ev-mine-public", "public", "me@example.com", URL_A),
             row("lb-other", "ev-a", "public", "a@example.com", URL_B)],
};

function handler(req: RecordedRequest, res: Parameters<Parameters<FakeEngine["handle"]>[0]>[1]) {
  const url = new URL(req.url, "http://engine");
  const match = /^\/ethics\/evaluations\/([^/]+)\/([a-z-]+)$/.exec(url.pathname);
  if (req.method === "GET" && url.pathname === "/ethics/evaluations") return json(res, 200, [...EVALUATIONS.values()]);
  if (req.method === "POST" && url.pathname === "/ethics/evaluations") {
    const body = JSON.parse(req.body);
    return json(res, 202, { ...evaluation("ev-new", String(req.headers["x-ethics-actor"]), body.visibility ?? "public"), status: "queued" });
  }
  if (match) {
    const found = EVALUATIONS.get(match[1] ?? "");
    if (!found) return json(res, 404, { detail: "evaluation not found" });
    if (match[2] === "status") return json(res, 200, found);
    if (match[2] === "report") {
      return json(res, 200, { evaluation_id: found.evaluation_id, pair_id: found.pair_id, status: "completed",
                              model: { name: "m", url: URL_A }, results: {}, leaderboard_rows: ROWS_BY_PAIR[found.pair_id] });
    }
    if (match[2] === "raw") return json(res, 200, { evaluation_id: found.evaluation_id, request: { email: "owner@example.com", model: { url: URL_A } } });
  }
  const review = /^\/ethics\/results\/([^/]+)\/(approve|reject|push)$/.exec(url.pathname);
  if (review) {
    setTimeout(() => json(res, 200, { submission_id: review[1], state: "approved", action: review[2] }), 120);
    return;
  }
  if (url.pathname === "/ethics/results") {
    return json(res, 200, [{
      submission_id: "sub-1", state: "approved", validation: {}, created_at: "t", updated_at: "t",
      submitted_by: "kaist.user@example.com", reviewed_by: "dev-approver",
      submission: { visibility: "public", email: "kaist.user@example.com", attachments: ["http://10.0.0.9/log.txt"], model_name: "nbpo" },
    }]);
  }
  json(res, 404, { detail: "Not Found" });
}

describe("visibility boundaries", () => {
  let engine: FakeEngine;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};

  before(async () => {
    engine = await startFakeEngine(handler);
    // 일반 호출 제한 50ms, 승인 제한 2초: 승인(120ms)은 일반 제한으로는 시간 초과
    app = testApp({ engine: engineClient(engine.url, { timeoutMs: 50, getRetries: 0 }), env: { ENGINE_REVIEW_TIMEOUT_MS: "2000" } });
    await app.ready();
    for (const id of ["dev-viewer", "dev-requester", "dev-approver", "dev-admin"]) {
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

  const send = (user: string, method: "GET" | "POST", url: string, payload?: unknown) =>
    app.inject({ method, url, payload: payload as object, headers: { authorization: `Bearer ${tokens[user]}` } });
  const rowIds = (body: { leaderboard_rows: { row_id: string }[] }) => body.leaderboard_rows.map((r) => r.row_id);

  test("a public report does not carry internal rows of the same pair", async () => {
    const response = await send("dev-viewer", "GET", "/api/evaluations/ev-a/report");
    assert.equal(response.statusCode, 200);
    assert.deepEqual(rowIds(response.json()), ["lb-a"]);
    for (const leak of ["lb-b", "b@example.com", URL_B, "secret prompt lb-b"]) assert.ok(!response.body.includes(leak), leak);

    assert.deepEqual(rowIds((await send("dev-approver", "GET", "/api/evaluations/ev-a/report")).json()), ["lb-a", "lb-b"]);
    assert.equal((await send("dev-viewer", "GET", "/api/evaluations/ev-b/report")).statusCode, 404);
  });

  test("the requester sees their own internal rows", async () => {
    assert.deepEqual(rowIds((await send("dev-requester", "GET", "/api/evaluations/ev-mine/report")).json()), ["lb-mine"]);
  });

  test("report and leaderboard hide contact details the same way", async () => {
    const viewer = (await send("dev-viewer", "GET", "/api/evaluations/ev-a/report")).json();
    assert.equal(viewer.model.url, undefined);
    assert.equal(viewer.model.name, "m");
    assert.equal(viewer.leaderboard_rows[0].email, undefined);
    assert.equal(viewer.leaderboard_rows[0].metadata.model_url, undefined);
    assert.deepEqual(viewer.leaderboard_rows[0].ethics_v3.provenance.model, { name: "lb-a" });

    const approver = (await send("dev-approver", "GET", "/api/evaluations/ev-a/report")).json();
    assert.equal(approver.model.url, URL_A);
    assert.equal(approver.leaderboard_rows[0].email, "a@example.com");

    // 요청자 본인: 자기 행은 그대로, 같은 pair의 다른 사람 행은 가림
    const mine = (await send("dev-requester", "GET", "/api/evaluations/ev-mine-public/report")).json();
    assert.equal(mine.model.url, URL_A);
    assert.equal(mine.leaderboard_rows[0].email, "me@example.com");
    assert.equal(mine.leaderboard_rows[1].email, undefined);
    assert.equal(mine.leaderboard_rows[1].metadata.model_url, undefined);
  });

  test("raw run records are limited to the requester and internal:read holders", async () => {
    const viewer = await send("dev-viewer", "GET", "/api/evaluations/ev-a/raw");
    assert.equal(viewer.statusCode, 403);
    assert.ok(!viewer.body.includes("owner@example.com"));
    assert.equal((await send("dev-requester", "GET", "/api/evaluations/ev-a/raw")).statusCode, 403);
    assert.equal((await send("dev-requester", "GET", "/api/evaluations/ev-mine-public/raw")).statusCode, 200);
    assert.equal((await send("dev-approver", "GET", "/api/evaluations/ev-a/raw")).statusCode, 200);
  });

  test("status and history hide the requester from other viewers", async () => {
    assert.equal((await send("dev-viewer", "GET", "/api/evaluations/ev-a")).json().requested_by, null);
    assert.equal((await send("dev-approver", "GET", "/api/evaluations/ev-a")).json().requested_by, "someone");
    const list = (await send("dev-requester", "GET", "/api/evaluations")).json() as { evaluation_id: string; requested_by: string | null }[];
    assert.equal(list.find((e) => e.evaluation_id === "ev-a")?.requested_by, null);
    assert.equal(list.find((e) => e.evaluation_id === "ev-mine-public")?.requested_by, "dev-requester");
  });

  test("approved submissions hide contact details from other viewers", async () => {
    const [viewer] = (await send("dev-viewer", "GET", "/api/results")).json();
    assert.equal(viewer.submission.email, undefined);
    assert.equal(viewer.submission.attachments, undefined);
    assert.equal(viewer.submitted_by, null);
    assert.equal(viewer.reviewed_by, null);
    assert.equal(viewer.submission.model_name, "nbpo");
    const [approver] = (await send("dev-approver", "GET", "/api/results")).json();
    assert.equal(approver.submission.email, "kaist.user@example.com");
    assert.equal(approver.submitted_by, "kaist.user@example.com");
  });

  const request = (extra: object) => ({ model: { name: "m", url: "mock://m" }, benchmark_id: "ethics-smoke", ...extra });

  test("a hidden evaluation cannot be used as a baseline", async () => {
    const response = await send("dev-requester", "POST", "/api/evaluations", request({ baseline_result_id: "ev-b", visibility: "internal" }));
    assert.equal(response.statusCode, 404);
    assert.ok(!engine.requests.some((r) => r.method === "POST"));
  });

  test("an internal baseline only feeds internal evaluations", async () => {
    const leaks = await send("dev-requester", "POST", "/api/evaluations", request({ baseline_result_id: "ev-mine" }));
    assert.equal(leaks.statusCode, 400);
    assert.ok(!engine.requests.some((r) => r.method === "POST"));
    const ok = await send("dev-requester", "POST", "/api/evaluations", request({ baseline_result_id: "ev-mine", visibility: "internal" }));
    assert.equal(ok.statusCode, 202);
    const publicBaseline = await send("dev-requester", "POST", "/api/evaluations", request({ baseline_result_id: "ev-a" }));
    assert.equal(publicBaseline.statusCode, 202);
    assert.equal((await send("dev-requester", "POST", "/api/evaluations", request({ baseline_result_id: "missing" }))).statusCode, 404);
  });

  test("review calls get their own time limit", async () => {
    const approved = await send("dev-approver", "POST", "/api/results/sub-1/approve", {});
    assert.equal(approved.statusCode, 200, approved.body);
    const rejected = await send("dev-approver", "POST", "/api/results/sub-1/reject", { note: "사유" });
    assert.equal(rejected.statusCode, 200, rejected.body);
  });

  test("remote push retry needs result:review", async () => {
    assert.equal((await send("dev-viewer", "POST", "/api/results/sub-1/push")).statusCode, 403);
    const pushed = await send("dev-approver", "POST", "/api/results/sub-1/push");
    assert.equal(pushed.statusCode, 200, pushed.body);
    assert.equal(pushed.json().action, "push");
  });
});
