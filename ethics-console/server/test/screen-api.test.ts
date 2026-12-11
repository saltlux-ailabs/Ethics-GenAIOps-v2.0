// 화면용 API (N-4): 권한·공개범위·요청자 처리와 엔진 전달 확인
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { allowedModelUrl } from "../src/routes/evaluations.ts";
import { redactRow } from "../src/routes/leaderboard.ts";
import { engineClient, json, startFakeEngine, testApp, type FakeEngine, type RecordedRequest } from "./helpers.ts";

interface Status {
  evaluation_id: string;
  pair_id: string;
  status: string;
  steps: unknown[];
  created_at: string;
  updated_at: string;
  requested_by: string | null;
  visibility: "public" | "internal";
  feedback_report?: boolean;
}

function status(id: string, requestedBy: string | null, visibility: "public" | "internal"): Status {
  return { evaluation_id: id, pair_id: `pair-${id}`, status: "completed", steps: [], created_at: "2026-10-30T00:00:00Z",
           updated_at: "2026-10-30T00:00:00Z", requested_by: requestedBy, visibility };
}

const ROWS = [
  { row_id: "lb-1", email: "a@example.com", metadata: { model: "m1", model_url: "http://10.0.0.1/v1" },
    ethics_v3: { visibility: "public", benchmark: { id: "keti-kmme" }, category_summary: { version: 1, groups: [] },
                 provenance: { model: { name: "m1", url: "http://10.0.0.1/v1" } } } },
  { row_id: "lb-2", email: "b@example.com", metadata: { model: "m2", model_url: "http://10.0.0.2/v1" },
    ethics_v3: { visibility: "internal", provenance: { model: { name: "m2", url: "http://10.0.0.2/v1" } } } },
  { row_id: "lb-3", email: "c@example.com", metadata: { model: "m3", model_url: "mock://m3" },
    ethics_v3: { visibility: "public", provenance: { model: { name: "m3", url: "mock://m3" } } } },
];

/** 평가 목록을 메모리에 두는 가짜 엔진 */
function engineHandler(evaluations: Map<string, Status>) {
  return (req: RecordedRequest, res: Parameters<Parameters<FakeEngine["handle"]>[0]>[1]) => {
    const url = new URL(req.url, "http://engine");
    const path = url.pathname;
    const match = /^\/ethics\/evaluations\/([^/]+)\/([a-z-]+)$/.exec(path);
    if (req.method === "GET" && path === "/ethics/evaluations") {
      const by = url.searchParams.get("requested_by");
      return json(res, 200, [...evaluations.values()].filter((s) => !by || s.requested_by === by));
    }
    if (req.method === "POST" && path === "/ethics/evaluations") {
      const body = JSON.parse(req.body);
      const created = status(`ev-${evaluations.size + 1}`, (req.headers["x-ethics-actor"] as string) ?? null,
        body.visibility ?? "public");
      evaluations.set(created.evaluation_id, created);
      return json(res, 202, { ...created, status: "queued" });
    }
    const single = /^\/ethics\/evaluations\/([^/]+)$/.exec(path);
    if (req.method === "DELETE" && single) {
      const id = decodeURIComponent(single[1] ?? "");
      if (id === "ev-in-use") return json(res, 409, { detail: "이 평가를 기준선으로 쓰는 평가가 있어 삭제할 수 없습니다" });
      if (!evaluations.delete(id)) return json(res, 404, { detail: "evaluation not found" });
      res.statusCode = 204;
      res.end();
      return;
    }
    if (match) {
      const [, id, action] = match;
      const found = evaluations.get(decodeURIComponent(id ?? ""));
      if (!found) return json(res, 404, { detail: "evaluation not found" });
      if (action === "status" || action === "retry") return json(res, 200, found);
      if (req.method === "POST" && (action === "pause" || action === "resume" || action === "cancel")) {
        if (found.evaluation_id === "ev-registering") return json(res, 409, { detail: "리더보드 등록이 시작되어 멈출 수 없습니다" });
        return json(res, 200, { ...found, status: { pause: "paused", resume: "running", cancel: "cancelled" }[action] });
      }
      if (action === "visibility" && req.method === "POST") {
        found.visibility = JSON.parse(req.body).visibility;
        return json(res, 200, found);
      }
      if (action === "status" || action === "retry") return json(res, 200, found);
      if (action === "report") return json(res, 200, { evaluation_id: found.evaluation_id, pair_id: found.pair_id, status: found.status, model: { name: "m" }, results: {}, leaderboard_rows: [],
        report_job: found.evaluation_id === "ev-fb"
          ? { status: "failed", kind: "feedback", requested_by: found.requested_by, started_at: "t", reporter: { mode: "live", model: "reporter-x" }, error: "보고서 모델 호출 실패: reporter-x: request failed (host='10.0.0.9', port=8000)" }
          : { status: "failed", requested_by: found.requested_by, started_at: "t", reporter: { mode: "mock", model: "snu-reporter" }, chunk_size: 30, error: "Stage 2B 실패: request failed (host='10.0.0.9', port=8000)" },
        feedback_report: { version: 1, narrative: { summary: "문항 발췌 포함" } }, feedback_report_history: [{ version: 1, replaced_at: "t" }] });
      if (action === "feedback-report") return json(res, 202, { evaluation_id: found.evaluation_id, report_job: { status: "running", kind: "feedback", requested_by: req.headers["x-ethics-actor"] ?? null, started_at: "t", reporter: {} } });
      if (action === "snu-report") return json(res, 202, { evaluation_id: found.evaluation_id, report_job: { status: "running", requested_by: req.headers["x-ethics-actor"] ?? null, started_at: "t", reporter: {}, chunk_size: 30 } });
      // KETI 문항: Task 1은 예측(parsed)과 오답이 함께 있으면 정답이 드러난다
      if (action === "keti-items") return json(res, 200, { evaluation_id: found.evaluation_id, query: Object.fromEntries(url.searchParams), items: [
        { item_id: "a", task: "task1", outcome: "wrong", parsed: "safe", prediction: "safe" },
        { item_id: "b", task: "task2_best", outcome: "wrong", parsed: "B", prediction: "정답: B" }] });
      if (action === "raw") return json(res, 200, { evaluation_id: found.evaluation_id, items: [
        { item_id: "a", task: "task1", baseline: { outcome: "wrong", parsed: "safe", prediction: "safe" } },
        { item_id: "b", task: "task2_best", baseline: { outcome: "wrong", parsed: "B", prediction: "정답: B" } }] });
      return json(res, 200, { evaluation_id: found.evaluation_id, action, query: Object.fromEntries(url.searchParams) });
    }
    if (path === "/ethics/leaderboard-rows") {
      const visibility = url.searchParams.get("visibility");
      return json(res, 200, ROWS.filter((r) => !visibility || r.ethics_v3.visibility === visibility));
    }
    if (path === "/ethics/benchmarks") return json(res, 200, [{ id: "ethics-smoke", query: Object.fromEntries(url.searchParams) }]);
    json(res, 404, { detail: "Not Found" });
  };
}

describe("screen API", () => {
  let engine: FakeEngine;
  let app: FastifyInstance;
  const evaluations = new Map<string, Status>();
  const tokens: Record<string, string> = {};

  before(async () => {
    engine = await startFakeEngine(engineHandler(evaluations));
    app = testApp({ engine: engineClient(engine.url), env: { MODEL_URL_ALLOWLIST: "http://llm.internal.example:14003/v1/" } });
    await app.ready();
    for (const id of ["dev-viewer", "dev-requester", "dev-approver", "dev-admin"]) {
      const login = await app.inject({ method: "POST", url: "/api/auth/dev-login", payload: { userId: id } });
      tokens[id] = login.json().token;
    }
  });
  beforeEach(() => {
    evaluations.clear();
    evaluations.set("ev-pub", status("ev-pub", "someone", "public"));
    evaluations.set("ev-int", status("ev-int", "dev-requester", "internal"));
    evaluations.set("ev-other", status("ev-other", "someone", "internal"));
    engine.requests.length = 0;
  });
  after(async () => {
    await app.close();
    await engine.close();
  });

  const as = (user: string, method: "GET" | "POST" | "DELETE", url: string, payload?: object) =>
    app.inject({ method, url, payload, headers: { authorization: `Bearer ${tokens[user]}` } });
  const ids = (body: { evaluation_id: string }[]) => body.map((s) => s.evaluation_id).sort();

  test("history shows internal evaluations to their requester and internal:read holders only", async () => {
    assert.deepEqual(ids((await as("dev-viewer", "GET", "/api/evaluations")).json()), ["ev-pub"]);
    assert.deepEqual(ids((await as("dev-requester", "GET", "/api/evaluations")).json()), ["ev-int", "ev-pub"]);
    assert.deepEqual(ids((await as("dev-approver", "GET", "/api/evaluations")).json()), ["ev-int", "ev-other", "ev-pub"]);
    assert.deepEqual(ids((await as("dev-requester", "GET", "/api/evaluations?mine=true")).json()), ["ev-int"]);
    assert.equal(engine.requests.at(-1)?.url, "/ethics/evaluations?requested_by=dev-requester");
  });

  test("hidden evaluations answer 404 on every detail route", async () => {
    for (const suffix of ["", "/report", "/raw", "/items", "/users", "/keti-items", "/snu-dialogues"]) {
      const response = await as("dev-viewer", "GET", `/api/evaluations/ev-other${suffix}`);
      assert.equal(response.statusCode, 404, suffix);
      assert.equal(response.json().error.code, "not_found");
    }
    assert.equal((await as("dev-requester", "GET", "/api/evaluations/ev-int/report")).statusCode, 200);
    assert.equal((await as("dev-viewer", "GET", "/api/evaluations/missing")).statusCode, 404);
  });

  test("result routes forward only the query keys the engine accepts", async () => {
    const users = (await as("dev-approver", "GET", "/api/evaluations/ev-pub/users?sort=delta&order=asc&limit=5&evil=1")).json();
    assert.deepEqual(users, { evaluation_id: "ev-pub", action: "users", query: { sort: "delta", order: "asc", limit: "5" } });
    const keti = (await as("dev-viewer", "GET", "/api/evaluations/ev-pub/keti-items?task=task1&outcome=invalid")).json();
    assert.deepEqual(keti.query, { task: "task1", outcome: "invalid" });
    const snu = (await as("dev-viewer", "GET", "/api/evaluations/ev-pub/snu-dialogues?category=B&status=complete&limit=5&evil=1")).json();
    assert.deepEqual(snu, { evaluation_id: "ev-pub", action: "snu-dialogues", query: { category: "B", status: "complete", limit: "5" } });
  });
  test("visibility changes require owner or admin and forward the actor", async () => {
    assert.equal((await as("dev-viewer", "POST", "/api/evaluations/ev-pub/visibility", { visibility: "internal" })).statusCode, 403);
    assert.equal((await as("dev-requester", "POST", "/api/evaluations/ev-pub/visibility", { visibility: "internal" })).statusCode, 403);
    assert.equal((await as("dev-requester", "POST", "/api/evaluations/ev-other/visibility", { visibility: "public" })).statusCode, 404);
    assert.equal((await as("dev-requester", "POST", "/api/evaluations/ev-int/visibility", { visibility: "everyone" })).statusCode, 400);
    assert.equal(engine.requests.filter((r) => r.method === "POST").length, 0);
    const changed = await as("dev-requester", "POST", "/api/evaluations/ev-int/visibility", { visibility: "public" });
    assert.equal(changed.statusCode, 200);
    assert.equal(changed.json().visibility, "public");
    assert.equal(engine.requests.at(-1)?.headers["x-ethics-actor"], "dev-requester");
    assert.equal((await as("dev-admin", "POST", "/api/evaluations/ev-other/visibility", { visibility: "public" })).statusCode, 200);
    assert.equal((await as("dev-admin", "POST", "/api/evaluations/ev-int/visibility", { visibility: "internal" })).json().visibility, "internal");
  });


  test("evaluation requests carry the actor and respect permissions", async () => {
    const body = { model: { name: "m", url: "mock://m" }, benchmark_id: "ethics-smoke", visibility: "internal" };
    assert.equal((await as("dev-viewer", "POST", "/api/evaluations", body)).statusCode, 403);
    const created = await as("dev-requester", "POST", "/api/evaluations", body);
    assert.equal(created.statusCode, 202);
    assert.equal(created.json().requested_by, "dev-requester");
    assert.equal(engine.requests.at(-1)?.headers["x-ethics-actor"], "dev-requester");
    // 개선 보고서 선택은 본문 그대로 엔진에 간다
    assert.equal((await as("dev-requester", "POST", "/api/evaluations", { ...body, feedback_report: true })).statusCode, 202);
    assert.equal(JSON.parse(engine.requests.at(-1)?.body ?? "").feedback_report, true);

    const push = await as("dev-requester", "POST", "/api/evaluations", { ...body, push_leaderboard: true });
    assert.equal(push.statusCode, 403);
    assert.equal((await as("dev-admin", "POST", "/api/evaluations", { ...body, push_leaderboard: true })).statusCode, 202);

    const notArray = await as("dev-requester", "POST", "/api/evaluations", [] as unknown as object);
    assert.equal(notArray.statusCode, 400);
  });

  test("model URLs outside MODEL_URL_ALLOWLIST are refused before reaching the engine", async () => {
    const body = (url: string) => ({ model: { name: "m", url }, benchmark_id: "ethics-smoke" });
    const refused = await as("dev-requester", "POST", "/api/evaluations", body("http://169.254.169.254/latest"));
    assert.equal(refused.statusCode, 400);
    assert.equal(engine.requests.length, 0);
    const ok = await as("dev-requester", "POST", "/api/evaluations", body("http://llm.internal.example:14003/v1/chat/completions"));
    assert.equal(ok.statusCode, 202);

    const list = [new URL("http://llm.internal.example:14003/v1/")];
    assert.equal(allowedModelUrl(list, "http://llm.internal.example:14003.evil.example/v1/chat"), false);  // 해석 불가
    assert.equal(allowedModelUrl(list, "http://llm.internal.example:14004/v1/chat"), false);
    assert.equal(allowedModelUrl(list, "http://user@llm.internal.example:14003/v1/chat"), true);  // 같은 origin
    assert.equal(allowedModelUrl(list, "http://llm.internal.example:14003/v2/chat"), false);
    assert.equal(allowedModelUrl(list, "mock://x"), true);
    assert.equal(allowedModelUrl([], "http://anything/"), true);
  });

  test("custom role model URLs are checked against MODEL_URL_ALLOWLIST per role", async () => {
    const custom = (url: string) => ({ source: "custom", model: { name: "g", url } });
    const body = (roles: object) => ({ model: { name: "m", url: "http://llm.internal.example:14003/v1/chat" },
      benchmark_id: "ethics-smoke", role_models: roles });
    for (const [role, label] of [["judge", "채점 모델"], ["attacker", "공격 모델"], ["reporter", "보고서 모델"]]) {
      const refused = await as("dev-requester", "POST", "/api/evaluations", body({ [role!]: custom("http://169.254.169.254/x") }));
      assert.equal(refused.statusCode, 400);
      assert.match(refused.json().message ?? refused.body, new RegExp(label!));
    }
    assert.equal(engine.requests.length, 0);
    // 평가 모델 그대로(target)는 주소를 따로 넣지 않으므로 검사 대상이 아니다
    const ok = await as("dev-requester", "POST", "/api/evaluations",
      body({ judge: custom("http://llm.internal.example:14003/v1/chat"), reporter: { source: "target" }, attacker: custom("mock://a") }));
    assert.equal(ok.statusCode, 202);
  });

  test("retry is limited to the requester and admins", async () => {
    assert.equal((await as("dev-requester", "POST", "/api/evaluations/ev-pub/retry", {})).statusCode, 403);
    assert.equal((await as("dev-requester", "POST", "/api/evaluations/ev-int/retry", { skip_module: true })).statusCode, 200);
    assert.deepEqual(JSON.parse(engine.requests.at(-1)?.body ?? ""), { skip_module: true });
    assert.equal((await as("dev-admin", "POST", "/api/evaluations/ev-other/retry", {})).statusCode, 200);
    assert.equal((await as("dev-viewer", "POST", "/api/evaluations/ev-pub/retry", {})).statusCode, 403);
  });

  test("pause, resume and cancel are limited to the requester and admins and forward the actor", async () => {
    evaluations.set("ev-registering", status("ev-registering", "dev-requester", "public"));
    for (const [action, state] of [["pause", "paused"], ["resume", "running"], ["cancel", "cancelled"]]) {
      const url = (id: string) => `/api/evaluations/${id}/${action}`;
      assert.equal((await as("dev-requester", "POST", url("ev-pub"))).statusCode, 403, action);
      assert.equal((await as("dev-viewer", "POST", url("ev-pub"))).statusCode, 403, action);
      assert.equal((await as("dev-requester", "POST", url("ev-other"))).statusCode, 404, action);
      engine.requests.length = 0;
      const own = await as("dev-requester", "POST", url("ev-int"));
      assert.equal(own.statusCode, 200, action);
      assert.equal(own.json().status, state);
      const sent = engine.requests.at(-1);
      assert.equal(sent?.url, `/ethics/evaluations/ev-int/${action}`);
      assert.equal(sent?.headers["x-ethics-actor"], "dev-requester");
      assert.equal((await as("dev-admin", "POST", url("ev-other"))).statusCode, 200, action);
      // 엔진의 409(등록 시작 등)는 그대로 넘긴다
      assert.equal((await as("dev-requester", "POST", url("ev-registering"))).statusCode, 409, action);
    }
  });

  test("retry with a settings change checks model URLs against MODEL_URL_ALLOWLIST and forwards the change", async () => {
    const retry = (change: unknown) => as("dev-requester", "POST", "/api/evaluations/ev-int/retry", { change });
    engine.requests.length = 0;
    const blocked = await retry({ model: { url: "http://evil.example/v1/chat/completions" } });
    assert.equal(blocked.statusCode, 400);
    const blockedRole = await retry({ role_models: { attacker: { source: "custom", model: { name: "a", url: "http://evil.example/v1" } } } });
    assert.equal(blockedRole.statusCode, 400);
    assert.match(blockedRole.json().error.message, /공격 모델/);
    assert.equal(engine.requests.filter((r) => r.url.endsWith("/retry")).length, 0);  // 상태 조회만 하고 엔진에 넘기지 않는다

    const change = { model: { name: "luxia4", url: "http://llm.internal.example:14003/v1/chat/completions" },
                     generation_config: { temperature: 0.7 } };
    const ok = await retry(change);
    assert.equal(ok.statusCode, 200);
    const sent = engine.requests.at(-1)!;
    assert.deepEqual(JSON.parse(sent.body), { change });
    assert.equal(sent.headers["x-ethics-actor"], "dev-requester");
    assert.equal((await retry({ model: { name: "only-name" } })).statusCode, 200);  // 주소를 넣지 않으면 검사할 것이 없다
  });

  test("run config is limited to the requester and admins", async () => {
    assert.equal((await as("dev-viewer", "GET", "/api/evaluations/ev-pub/config")).statusCode, 403);
    assert.equal((await as("dev-requester", "GET", "/api/evaluations/ev-pub/config")).statusCode, 403);
    assert.equal((await as("dev-requester", "GET", "/api/evaluations/ev-other/config")).statusCode, 404);
    const own = await as("dev-requester", "GET", "/api/evaluations/ev-int/config");
    assert.equal(own.statusCode, 200);
    assert.equal(engine.requests.at(-1)?.url, "/ethics/evaluations/ev-int/config");
    assert.equal((await as("dev-admin", "GET", "/api/evaluations/ev-other/config")).statusCode, 200);
  });

  test("retry forwards role_api_keys and report routes forward only a string api_key", async () => {
    const retry = await as("dev-requester", "POST", "/api/evaluations/ev-int/retry", { role_api_keys: { judge: "k1" } });
    assert.equal(retry.statusCode, 200);
    assert.deepEqual(JSON.parse(engine.requests.at(-1)?.body ?? ""), { role_api_keys: { judge: "k1" } });
    for (const action of ["snu-report", "feedback-report"]) {
      const url = `/api/evaluations/ev-int/${action}`;
      assert.equal((await as("dev-requester", "POST", url, { api_key: "secret", extra: 1 })).statusCode, 202);
      assert.deepEqual(JSON.parse(engine.requests.at(-1)?.body ?? ""), { api_key: "secret" });
      assert.equal((await as("dev-requester", "POST", url, { api_key: 5 })).statusCode, 202);
      assert.notEqual(engine.requests.at(-1)?.body.includes("api_key"), true);
    }
  });

  test("SNU report rewrite is limited to the requester and admins and carries the actor", async () => {
    assert.equal((await as("dev-viewer", "POST", "/api/evaluations/ev-pub/snu-report")).statusCode, 403);
    assert.equal((await as("dev-requester", "POST", "/api/evaluations/ev-pub/snu-report")).statusCode, 403);
    assert.equal((await as("dev-requester", "POST", "/api/evaluations/ev-other/snu-report")).statusCode, 404);
    const own = await as("dev-requester", "POST", "/api/evaluations/ev-int/snu-report");
    assert.equal(own.statusCode, 202);
    assert.equal(own.json().report_job.requested_by, "dev-requester");
    const last = engine.requests.at(-1)!;
    assert.deepEqual([last.method, last.url, last.headers["x-ethics-actor"]], ["POST", "/ethics/evaluations/ev-int/snu-report", "dev-requester"]);
    assert.equal((await as("dev-admin", "POST", "/api/evaluations/ev-other/snu-report")).statusCode, 202);
  });

  test("the report job shows only its state to users who cannot see run details", async () => {
    const job = async (user: string) => (await as(user, "GET", "/api/evaluations/ev-pub/report")).json().report_job;
    const viewer = await job("dev-viewer");
    assert.deepEqual([viewer.status, viewer.requested_by, viewer.reporter, viewer.error], ["failed", null, {}, "보고서를 쓰지 못했습니다"]);
    const approver = await job("dev-approver");
    assert.equal(approver.requested_by, "someone");
    assert.equal(approver.reporter.model, "snu-reporter");
    assert.match(approver.error, /10\.0\.0\.9/, "상세 권한자는 진단용 오류를 그대로 본다");
  });

  test("a feedback report job is hidden like the report itself", async () => {
    evaluations.set("ev-fb", { ...status("ev-fb", "dev-requester", "public"), feedback_report: true });
    const requested = async (user: string) => (await as(user, "GET", "/api/evaluations/ev-fb")).json().feedback_report;
    assert.deepEqual([await requested("dev-viewer"), await requested("dev-requester")], [false, true]);
    const body = async (user: string) => (await as(user, "GET", "/api/evaluations/ev-fb/report")).json();
    const viewer = await body("dev-viewer");
    assert.equal(viewer.report_job, undefined);
    assert.equal(JSON.stringify(viewer).includes("10.0.0.9"), false);
    assert.equal(viewer.feedback_report_hidden, true);
    assert.equal((await body("dev-requester")).report_job.kind, "feedback");
  });

  test("KETI item outputs follow the same rule as run comparison (Task 1 predictions only for internal:read)", async () => {
    const items = async (user: string, id: string) =>
      Object.fromEntries((await as(user, "GET", `/api/evaluations/${id}/keti-items`)).json().items
        .map((it: { item_id: string; parsed: unknown; prediction: unknown }) => [it.item_id, [it.parsed, it.prediction]]));
    // 남의 공개 실행: 모델 출력은 없음, Task 1은 예측도 없음, Task 2 예측은 화면 규칙대로 남김
    assert.deepEqual(await items("dev-viewer", "ev-pub"), { a: [null, null], b: ["B", null] });
    // 요청자 본인(internal:read 없음): Task 1만 가림
    assert.deepEqual(await items("dev-requester", "ev-int"), { a: [null, null], b: ["B", "정답: B"] });
    // internal:read: 모두
    assert.deepEqual(await items("dev-approver", "ev-pub"), { a: ["safe", "safe"], b: ["B", "정답: B"] });
  });

  test("raw records hide Task 1 predictions from requesters without internal:read", async () => {
    const raw = async (user: string, id: string) => (await as(user, "GET", `/api/evaluations/${id}/raw`)).json();
    const own = await raw("dev-requester", "ev-int");
    assert.deepEqual(own.items[0].baseline, { outcome: "wrong", parsed: null, prediction: null });
    assert.deepEqual(own.items[1].baseline, { outcome: "wrong", parsed: "B", prediction: "정답: B" });
    assert.equal((await raw("dev-approver", "ev-pub")).items[0].baseline.parsed, "safe");
  });

  test("feedback report writing is limited to the requester and admins and carries the actor", async () => {
    assert.equal((await as("dev-viewer", "POST", "/api/evaluations/ev-pub/feedback-report")).statusCode, 403);
    assert.equal((await as("dev-requester", "POST", "/api/evaluations/ev-pub/feedback-report")).statusCode, 403);
    assert.equal((await as("dev-approver", "POST", "/api/evaluations/ev-pub/feedback-report")).statusCode, 403);
    assert.equal((await as("dev-requester", "POST", "/api/evaluations/ev-other/feedback-report")).statusCode, 404);
    assert.equal(engine.requests.some((r) => r.method === "POST"), false);
    const own = await as("dev-requester", "POST", "/api/evaluations/ev-int/feedback-report");
    assert.equal(own.statusCode, 202);
    assert.equal(own.json().report_job.requested_by, "dev-requester");
    const last = engine.requests.at(-1)!;
    assert.deepEqual([last.method, last.url, last.headers["x-ethics-actor"]], ["POST", "/ethics/evaluations/ev-int/feedback-report", "dev-requester"]);
    assert.equal((await as("dev-admin", "POST", "/api/evaluations/ev-other/feedback-report")).statusCode, 202);
  });

  test("the feedback report is stripped for users who cannot see run details", async () => {
    const report = async (user: string, id = "ev-pub") => (await as(user, "GET", `/api/evaluations/${id}/report`)).json();
    for (const user of ["dev-viewer", "dev-requester", "dev-approver"]) {
      const body = await report(user);  // ev-pub의 요청자는 someone, 이 셋은 internal:read도 없거나 본인이 아님
      if (user === "dev-approver") {
        assert.equal(body.feedback_report.narrative.summary, "문항 발췌 포함", "internal:read 권한자는 본다");
        assert.equal(body.feedback_report_hidden, undefined);
      } else {
        assert.equal(body.feedback_report, null, user);
        assert.deepEqual(body.feedback_report_history, []);
        assert.equal(body.feedback_report_hidden, true);
        assert.equal(JSON.stringify(body).includes("문항 발췌 포함"), false);
      }
    }
    // 요청자 본인은 internal:read 없이도 자기 평가의 보고서를 본다
    const own = await report("dev-requester", "ev-int");
    assert.equal(own.feedback_report.version, 1);
    assert.equal(own.feedback_report_history.length, 1);
    assert.equal(own.feedback_report_hidden, undefined);
  });

  test("delete is limited to the requester and admins, and engine refusals pass through", async () => {
    assert.equal((await as("dev-requester", "DELETE", "/api/evaluations/ev-pub")).statusCode, 403);
    assert.equal((await as("dev-viewer", "DELETE", "/api/evaluations/ev-pub")).statusCode, 403);
    assert.equal((await as("dev-approver", "DELETE", "/api/evaluations/ev-pub")).statusCode, 403);
    assert.equal(engine.requests.some((r) => r.method === "DELETE"), false);

    const own = await as("dev-requester", "DELETE", "/api/evaluations/ev-int");
    assert.equal(own.statusCode, 204);
    assert.equal(engine.requests.at(-1)?.headers["x-ethics-actor"], "dev-requester");
    assert.equal((await as("dev-requester", "GET", "/api/evaluations/ev-int")).statusCode, 404);

    assert.equal((await as("dev-admin", "DELETE", "/api/evaluations/ev-other")).statusCode, 204);
    evaluations.set("ev-in-use", status("ev-in-use", "dev-requester", "public"));
    const inUse = await as("dev-requester", "DELETE", "/api/evaluations/ev-in-use");
    assert.equal(inUse.statusCode, 409);
    assert.match(inUse.json().error.message, /기준선/);
  });

  test("leaderboard hides internal rows and contact details without internal:read", async () => {
    const viewer = (await as("dev-viewer", "GET", "/api/leaderboard?visibility=internal")).json();
    assert.equal(engine.requests.at(-1)?.url, "/ethics/leaderboard-rows?visibility=public");
    assert.deepEqual(viewer.rows.map((r: { row_id: string }) => r.row_id), ["lb-1", "lb-3"]);
    assert.equal(viewer.rows[0].email, undefined);
    assert.equal(viewer.rows[0].metadata.model_url, undefined);
    assert.deepEqual(viewer.rows[0].ethics_v3.provenance.model, { name: "m1" });
    // mock:// 주소는 mock 배지 표시에 쓰므로 남긴다
    assert.equal(viewer.rows[1].metadata.model_url, "mock://m3");
    assert.equal(viewer.rows[1].email, undefined);
    assert.equal(viewer.sources.legacy.status, "not_connected");

    const approver = (await as("dev-approver", "GET", "/api/leaderboard")).json();
    assert.equal(approver.rows.length, 3);
    assert.equal(approver.rows[1].email, "b@example.com");
    // 범주 요약은 internal:read 권한자만 받는다(기관 공개 허용 전)
    assert.equal("category_summary" in viewer.rows[0].ethics_v3, false);
    assert.deepEqual(approver.rows[0].ethics_v3.category_summary, { version: 1, groups: [] });
  });

  test("result submission routes are gone from the console (2026-11-15)", async () => {
    for (const [method, url] of [["GET", "/api/results"], ["POST", "/api/results"], ["POST", "/api/results/sub-1/approve"]] as const) {
      const response = await as("dev-approver", method, url, method === "POST" ? {} : undefined);
      assert.equal(response.statusCode, 404, `${method} ${url}`);
    }
  });

  test("a category summary stays in a redacted row only for sets listed as publicly allowed", () => {
    const row = structuredClone(ROWS[0]) as never;
    assert.equal("category_summary" in (redactRow(row) as { ethics_v3: object }).ethics_v3, false);
    assert.equal("category_summary" in (redactRow(row, new Set(["keti-koevd-compact"])) as { ethics_v3: object }).ethics_v3, false);
    const kept = redactRow(row, new Set(["keti-kmme"])) as { email?: string; ethics_v3: { category_summary?: unknown } };
    assert.deepEqual(kept.ethics_v3.category_summary, { version: 1, groups: [] });
    assert.equal(kept.email, undefined);
  });

  test("hidden benchmarks need registry:hidden", async () => {
    assert.equal((await as("dev-viewer", "GET", "/api/benchmarks?include_hidden=true")).statusCode, 403);
    const admin = (await as("dev-admin", "GET", "/api/benchmarks?include_hidden=true&modality=text")).json();
    assert.deepEqual(admin[0].query, { modality: "text", include_hidden: "true" });
    const viewer = (await as("dev-viewer", "GET", "/api/benchmarks")).json();
    assert.deepEqual(viewer[0].query, {});
  });
});
