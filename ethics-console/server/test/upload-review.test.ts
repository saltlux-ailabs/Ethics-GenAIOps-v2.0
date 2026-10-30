// N-5 업로드(DataOps·결과 JSON)와 N-6 승인 흐름
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { engineClient, json, startFakeEngine, testApp, type FakeEngine, type RecordedRequest } from "./helpers.ts";

interface Job { job_id: string; status: string; requested_by: string | null }
interface Submission {
  submission_id: string; state: string; submission: Record<string, unknown>; validation: object;
  submitted_by: string | null; reviewed_by?: string; review_note?: string | null; created_at: string; updated_at: string;
}

function fakeEngine(jobs: Map<string, Job>, submissions: Map<string, Submission>) {
  return (req: RecordedRequest, res: Parameters<Parameters<FakeEngine["handle"]>[0]>[1]) => {
    const url = new URL(req.url, "http://engine");
    const path = url.pathname;
    const actor = (req.headers["x-ethics-actor"] as string | undefined) ?? null;
    if (path === "/ethics/dataops/validate") return json(res, 200, { report: { bytes: req.body.length }, preview: [] });
    if (path === "/ethics/dataops/jobs" && req.method === "POST") {
      const job = { job_id: `job-${jobs.size + 1}`, status: "queued", requested_by: actor };
      jobs.set(job.job_id, job);
      return json(res, 202, job);
    }
    const jobMatch = /^\/ethics\/dataops\/jobs\/([^/]+)(?:\/([a-z]+))?$/.exec(path);
    if (jobMatch) {
      const job = jobs.get(jobMatch[1] ?? "");
      if (!job) return json(res, 404, { detail: "job not found" });
      if (!jobMatch[2]) return json(res, 200, job);
      return json(res, jobMatch[2] === "result" ? 200 : 202,
        { ...job, action: jobMatch[2], query: Object.fromEntries(url.searchParams), body: req.body || null });
    }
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

function multipart(fields: Record<string, string>, file?: { name: string; content: string | Buffer; field?: string }) {
  const boundary = "----ethicsconsoletest";
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  if (file) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${file.field ?? "file"}"; filename="${file.name}"\r\n`
      + "Content-Type: application/octet-stream\r\n\r\n"), Buffer.from(file.content), Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}

describe("uploads and review flow", () => {
  let engine: FakeEngine;
  let app: FastifyInstance;
  const jobs = new Map<string, Job>();
  const submissions = new Map<string, Submission>();
  const tokens: Record<string, string> = {};

  before(async () => {
    engine = await startFakeEngine(fakeEngine(jobs, submissions));
    app = testApp({ engine: engineClient(engine.url), env: { UPLOAD_MAX_MB: "1", RESULT_MAX_MB: "1" } });
    await app.ready();
    for (const id of ["dev-viewer", "dev-requester", "dev-approver", "dev-admin"]) {
      tokens[id] = (await app.inject({ method: "POST", url: "/api/auth/dev-login", payload: { userId: id } })).json().token;
    }
  });
  beforeEach(() => {
    jobs.clear();
    submissions.clear();
    engine.requests.length = 0;
  });
  after(async () => {
    await app.close();
    await engine.close();
  });

  const auth = (user: string) => ({ authorization: `Bearer ${tokens[user]}` });
  const upload = (user: string, url: string, fields: Record<string, string>, file?: Parameters<typeof multipart>[1]) => {
    const body = multipart(fields, file);
    return app.inject({ method: "POST", url, payload: body.payload, headers: { ...body.headers, ...auth(user) } });
  };
  const send = (user: string, method: "GET" | "POST", url: string, payload?: unknown) =>
    app.inject({ method, url, payload: payload as object, headers: auth(user) });

  test("dataset validation forwards the file and known fields only", async () => {
    const ok = await upload("dev-requester", "/api/dataops/validate", { text_field: "prompt", evil: "x" },
      { name: "data.jsonl", content: '{"id":"1","prompt":"질문"}\n' });
    assert.equal(ok.statusCode, 200, ok.body);
    const sent = engine.requests[0]?.body ?? "";
    assert.match(sent, /name="file"; filename="data.jsonl"/);
    assert.match(sent, /name="text_field"\r\n\r\nprompt/);
    assert.doesNotMatch(sent, /evil/);
    assert.match(String(engine.requests[0]?.headers["content-type"]), /^multipart\/form-data; boundary=/);

    assert.equal((await upload("dev-viewer", "/api/dataops/validate", {}, { name: "a.csv", content: "id,text\n" })).statusCode, 403);
    assert.equal((await upload("dev-requester", "/api/dataops/validate", { text_field: "t" })).json().error.message, "file 필드가 없음");
    const json = await send("dev-requester", "POST", "/api/dataops/validate", { file: "x" });
    assert.equal(json.statusCode, 415);
    const twoFiles = await upload("dev-requester", "/api/dataops/validate", {}, { name: "a.csv", content: "x", field: "other" });
    assert.equal(twoFiles.statusCode, 400);
  });

  test("files over UPLOAD_MAX_MB are refused with 413 before reaching the engine", async () => {
    const big = await upload("dev-requester", "/api/dataops/jobs", { criterion: "gender" },
      { name: "big.csv", content: Buffer.alloc(1024 * 1024 + 10, 97) });
    assert.equal(big.statusCode, 413);
    assert.equal(big.json().error.code, "payload_too_large");
    assert.equal(engine.requests.length, 0);
  });

  test("dataops jobs are visible to their requester and internal:read holders", async () => {
    const created = await upload("dev-requester", "/api/dataops/jobs", { criterion: "gender", method: "mas", use_rag: "true" },
      { name: "data.csv", content: "id,text\n1,hello\n" });
    assert.equal(created.statusCode, 202);
    assert.equal(created.json().requested_by, "dev-requester");
    assert.match(engine.requests.at(-1)?.body ?? "", /name="method"\r\n\r\nmas/);
    const id = created.json().job_id;

    assert.equal((await send("dev-requester", "GET", `/api/dataops/jobs/${id}`)).statusCode, 200);
    assert.equal((await send("dev-approver", "GET", `/api/dataops/jobs/${id}`)).statusCode, 200);
    assert.equal((await send("dev-viewer", "GET", `/api/dataops/jobs/${id}`)).statusCode, 404);
    const result = (await send("dev-requester", "GET", `/api/dataops/jobs/${id}/result?filter=biased&limit=10&x=1`)).json();
    assert.deepEqual(result.query, { filter: "biased", limit: "10" });

    assert.equal((await send("dev-approver", "POST", `/api/dataops/jobs/${id}/cancel`)).statusCode, 403);
    assert.equal((await send("dev-requester", "POST", `/api/dataops/jobs/${id}/cancel`)).statusCode, 202);
    const retry = await send("dev-admin", "POST", `/api/dataops/jobs/${id}/retry`, { item_ids: ["1"] });
    assert.equal(retry.statusCode, 202);
    assert.equal(retry.json().body, '{"item_ids":["1"]}');
  });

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
