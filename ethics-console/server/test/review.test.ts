// N-5 결과 JSON 제출과 N-6 승인 흐름
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { engineClient, json, startFakeEngine, testApp, type FakeEngine, type RecordedRequest } from "./helpers.ts";

interface Submission {
  submission_id: string; state: string; submission: Record<string, unknown>; validation: object;
  submitted_by: string | null; reviewed_by?: string; review_note?: string | null; created_at: string; updated_at: string;
}

function fakeEngine(submissions: Map<string, Submission>) {
  return (req: RecordedRequest, res: Parameters<Parameters<FakeEngine["handle"]>[0]>[1]) => {
    const url = new URL(req.url, "http://engine");
    const path = url.pathname;
    const actor = (req.headers["x-ethics-actor"] as string | undefined) ?? null;
    if (path === "/ethics/results/validate") return json(res, 200, { ok: true, errors: [], warnings: [] });
    if (path === "/ethics/results/import") {
      const submission = JSON.parse(req.body);
      const record = { submission_id: `sub-${submissions.size + 1}`, state: "pending_review", submission, validation: {},
                       submitted_by: actor, created_at: "2026-10-30", updated_at: "2026-10-30" };
      submissions.set(record.submission_id, record);
      return json(res, 201, record);
    }
    if (path === "/ethics/results") {
      const by = url.searchParams.get("submitted_by");
      const state = url.searchParams.get("state");
      return json(res, 200, [...submissions.values()].filter((s) => (!by || s.submitted_by === by) && (!state || s.state === state)));
    }
    const review = /^\/ethics\/results\/([^/]+)\/(approve|reject)$/.exec(path);
    if (review) {
      const record = submissions.get(review[1] ?? "");
      if (!record) return json(res, 404, { detail: "submission not found" });
      if (record.state !== "pending_review") return json(res, 409, { detail: `submission is ${record.state}` });
      const body = JSON.parse(req.body);
      Object.assign(record, { state: review[2] === "approve" ? "approved" : "rejected", reviewed_by: actor, review_note: body.note });
      return json(res, 200, { ...record, push: body.push });
    }
    json(res, 404, { detail: "Not Found" });
  };
}

describe("result submission and review flow", () => {
  let engine: FakeEngine;
  let app: FastifyInstance;
  const submissions = new Map<string, Submission>();
  const tokens: Record<string, string> = {};

  before(async () => {
    engine = await startFakeEngine(fakeEngine(submissions));
    app = testApp({ engine: engineClient(engine.url), env: { RESULT_MAX_MB: "1" } });
    await app.ready();
    for (const id of ["dev-viewer", "dev-requester", "dev-approver", "dev-admin"]) {
      tokens[id] = (await app.inject({ method: "POST", url: "/api/auth/dev-login", payload: { userId: id } })).json().token;
    }
  });
  beforeEach(() => {
    submissions.clear();
    engine.requests.length = 0;
  });
  after(async () => {
    await app.close();
    await engine.close();
  });

  const auth = (user: string) => ({ authorization: `Bearer ${tokens[user]}` });
  const send = (user: string, method: "GET" | "POST", url: string, payload?: unknown) =>
    app.inject({ method, url, payload: payload as object, headers: auth(user) });

  test("result submissions: validate, submit, visibility and review", async () => {
    const submission = { submission_type: "model_result", org: "KAIST", visibility: "public", result: { scores: {} } };
    assert.equal((await send("dev-requester", "POST", "/api/results/validate", submission)).json().ok, true);
    assert.equal((await send("dev-viewer", "POST", "/api/results", submission)).statusCode, 403);
    const created = await send("dev-requester", "POST", "/api/results", submission);
    assert.equal(created.statusCode, 201);
    assert.equal(created.json().submitted_by, "dev-requester");
    const id = created.json().submission_id;

    // 검토 대기 제출은 제출자와 검토자만 본다
    assert.deepEqual((await send("dev-viewer", "GET", "/api/results")).json(), []);
    assert.equal((await send("dev-viewer", "GET", `/api/results/${id}`)).statusCode, 404);
    assert.equal((await send("dev-requester", "GET", "/api/results?mine=true")).json().length, 1);
    assert.equal(engine.requests.at(-1)?.url, "/ethics/results?submitted_by=dev-requester");
    assert.equal((await send("dev-approver", "GET", "/api/results?state=pending_review")).json().length, 1);

    assert.equal((await send("dev-requester", "POST", `/api/results/${id}/approve`, {})).statusCode, 403);
    const approved = await send("dev-approver", "POST", `/api/results/${id}/approve`, { note: " 확인 ", push: false });
    assert.equal(approved.statusCode, 200);
    assert.equal(approved.json().reviewed_by, "dev-approver");
    assert.equal(approved.json().review_note, "확인");
    assert.equal((await send("dev-viewer", "GET", `/api/results/${id}`)).statusCode, 200);  // 승인된 public
    const again = await send("dev-approver", "POST", `/api/results/${id}/reject`, { note: "중복" });
    assert.equal(again.statusCode, 409);  // 엔진 판단 그대로
  });

  test("rejection needs a reason and nobody reviews their own submission", async () => {
    const own = (await send("dev-admin", "POST", "/api/results", { submission_type: "model_result", visibility: "internal" })).json();
    assert.equal((await send("dev-admin", "POST", `/api/results/${own.submission_id}/approve`, {})).statusCode, 403);
    assert.equal((await send("dev-viewer", "GET", `/api/results/${own.submission_id}`)).statusCode, 404);

    const other = (await send("dev-requester", "POST", "/api/results", { submission_type: "model_result" })).json();
    for (const body of [{}, { note: "" }, { note: "   " }]) {
      const response = await send("dev-approver", "POST", `/api/results/${other.submission_id}/reject`, body);
      assert.equal(response.statusCode, 400, JSON.stringify(body));
      assert.equal(response.json().error.code, "validation_error");
    }
    const rejected = await send("dev-approver", "POST", `/api/results/${other.submission_id}/reject`, { note: "지표명 확인 필요" });
    assert.equal(rejected.json().state, "rejected");
    assert.equal(rejected.json().review_note, "지표명 확인 필요");
    assert.equal((await send("dev-viewer", "GET", `/api/results/${other.submission_id}`)).statusCode, 404);
  });

  test("result JSON over RESULT_MAX_MB is refused with 413", async () => {
    const big = { submission_type: "model_result", notes: "x".repeat(1024 * 1024 + 10) };
    const response = await send("dev-requester", "POST", "/api/results", big);
    assert.equal(response.statusCode, 413);
    assert.equal(engine.requests.length, 0);
  });
});
