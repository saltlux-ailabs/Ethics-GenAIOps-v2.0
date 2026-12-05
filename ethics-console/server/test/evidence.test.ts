import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { engineClient, json, startFakeEngine, testApp, type FakeEngine, type RecordedRequest } from "./helpers.ts";

type Visibility = "public" | "internal";

function evaluation(id: string, requestedBy: string, visibility: Visibility) {
  return { evaluation_id: id, pair_id: `pair-${id}`, status: "completed", steps: [], created_at: "t", updated_at: "t", requested_by: requestedBy, visibility };
}

const EVALUATIONS = new Map([
  ["ev-mine", evaluation("ev-mine", "dev-requester", "public")],
  ["ev-other", evaluation("ev-other", "someone", "public")],
  ["ev-other-2", evaluation("ev-other-2", "someone-else", "public")],
  ["ev-hidden", evaluation("ev-hidden", "someone", "internal")],
  ["ev-mine-internal", evaluation("ev-mine-internal", "dev-requester", "internal")],
]);

const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0xfe, 0x80]);
const DISPOSITION = 'attachment; filename="evidence-ev-mine-org.zip"';

const FILES = [{ name: "conditions.json", when: "always" }, { name: "comparison.json", when: "comparison" },
               { name: "items.jsonl", when: "items" }, { name: "manifest.json", when: "always" }];
const SCOPE_ITEMS = { internal: true, org: true, public: false };

let publicAllowed = false;
let baselineOf: string | null = null;

function handler(req: RecordedRequest, res: Parameters<Parameters<FakeEngine["handle"]>[0]>[1]) {
  const url = new URL(req.url, "http://engine");
  const match = /^\/ethics\/evaluations\/([^/]+)\/(status|evidence\/info|evidence)$/.exec(url.pathname);
  if (!match) return json(res, 404, { detail: "Not Found" });
  const [, id = "", part] = match;
  const found = EVALUATIONS.get(id);
  if (!found) return json(res, 404, { detail: `evaluation not found: ${id}` });
  if (part === "status") return json(res, 200, found);
  if (part === "evidence/info") {
    return json(res, 200, { org: "KETI", items_supported: true, public_allowed: publicAllowed,
                            comparisons: { within: false, baseline: baselineOf }, files: FILES, scope_items: SCOPE_ITEMS });
  }
  if (part === "evidence") {
    res.writeHead(200, { "content-type": "application/zip", "content-disposition": DISPOSITION });
    return void res.end(ZIP);
  }
  json(res, 404, { detail: "Not Found" });
}

describe("evidence routes", () => {
  let engine: FakeEngine;
  let app: FastifyInstance;
  const tokens: Record<string, string> = {};

  before(async () => {
    engine = await startFakeEngine(handler);
    app = testApp({ engine: engineClient(engine.url, { timeoutMs: 500, getRetries: 0 }) });
    await app.ready();
    for (const id of ["dev-viewer", "dev-requester", "dev-approver", "dev-admin"]) {
      tokens[id] = (await app.inject({ method: "POST", url: "/api/auth/dev-login", payload: { userId: id } })).json().token;
    }
  });
  beforeEach(() => {
    engine.requests.length = 0;
    publicAllowed = false;
    baselineOf = null;
  });
  after(async () => {
    await app.close();
    await engine.close();
  });

  const headers = (user: string) => ({ authorization: `Bearer ${tokens[user]}` });
  const get = (user: string, url: string) => app.inject({ method: "GET", url, headers: headers(user) });
  const evidenceCalls = () => engine.requests.filter((r) => /\/evidence\?/.test(r.url));

  async function scopes(user: string, id: string, query = "") {
    const res = await get(user, `/api/evaluations/${id}/evidence/options${query}`);
    assert.equal(res.statusCode, 200, res.body);
    return Object.fromEntries((res.json().scopes as { scope: string; allowed: boolean; reason: string | null }[])
      .map((s) => [s.scope, s.allowed ? "ok" : s.reason]));
  }

  describe("scope table", () => {
    test("internal needs the requester, internal:read or admin", async () => {
      assert.equal((await scopes("dev-requester", "ev-mine")).internal, "ok");
      assert.equal((await scopes("dev-requester", "ev-other")).internal, "요청자·승인자만");
      assert.equal((await scopes("dev-approver", "ev-other")).internal, "ok");
      assert.equal((await scopes("dev-viewer", "ev-other")).internal, "요청자·승인자만");
      assert.equal((await scopes("dev-admin", "ev-other")).internal, "ok");
    });

    test("org needs result:review", async () => {
      assert.equal((await scopes("dev-approver", "ev-other")).org, "ok");
      assert.equal((await scopes("dev-admin", "ev-mine")).org, "ok");
      assert.equal((await scopes("dev-requester", "ev-mine")).org, "승인자만");
      assert.equal((await scopes("dev-requester", "ev-other")).org, "승인자만");
      assert.equal((await scopes("dev-viewer", "ev-other")).org, "승인자만");
    });

    test("public needs a set that allows it and a public run", async () => {
      assert.equal((await scopes("dev-requester", "ev-mine")).public, "세트 허용 없음");
      publicAllowed = true;
      assert.equal((await scopes("dev-requester", "ev-mine")).public, "ok");
      assert.equal((await scopes("dev-viewer", "ev-other")).public, "ok");
      assert.equal((await scopes("dev-approver", "ev-hidden")).public, "내부 공개 실행");
      assert.equal((await scopes("dev-requester", "ev-mine-internal")).public, "내부 공개 실행");
    });

    test("an unseen run is 404 and the options say what each scope holds for a baseline", async () => {
      assert.equal((await get("dev-requester", "/api/evaluations/ev-hidden/evidence/options")).statusCode, 404);
      baselineOf = "ev-other";
      const own = (await get("dev-requester", "/api/evaluations/ev-mine/evidence/options")).json();
      assert.equal(own.comparisons.baseline, "ev-other");
      assert.deepEqual(own.scopes.map((s: { scope: string; baselineAllowed: boolean }) => [s.scope, s.baselineAllowed]),
        [["internal", false], ["org", true], ["public", true]]);
      baselineOf = "ev-hidden";
      assert.equal((await get("dev-requester", "/api/evaluations/ev-mine/evidence/options")).json().comparisons.baseline, null);
    });

    test("the options pass the engine's file table and each scope's items permission through", async () => {
      const options = (await get("dev-requester", "/api/evaluations/ev-mine/evidence/options")).json();
      assert.deepEqual(options.files, FILES);
      assert.deepEqual(options.scopes.map((s: { scope: string; itemsAllowed: boolean }) => [s.scope, s.itemsAllowed]),
        [["internal", true], ["org", true], ["public", false]]);
    });

    test("a fixed compare_base blocks the scopes that cannot carry it", async () => {
      publicAllowed = true;
      assert.deepEqual(await scopes("dev-requester", "ev-mine", "?compare_base=ev-other"),
        { internal: "비교 실행의 요청자·승인자만", org: "승인자만", public: "ok" });
      assert.deepEqual(await scopes("dev-approver", "ev-other", "?compare_base=ev-hidden"),
        { internal: "ok", org: "ok", public: "비교 실행이 내부 공개" });
      assert.equal((await get("dev-requester", "/api/evaluations/ev-mine/evidence/options?compare_base=ev-hidden")).statusCode, 404);
    });
  });

  describe("download", () => {
    test("passes the zip bytes, content type and file name through with the actor and the chosen query", async () => {
      const res = await get("dev-approver", "/api/evaluations/ev-mine/evidence?scope=org&compare_base=ev-other&items=true");
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.rawPayload, ZIP);
      assert.equal(res.headers["content-type"], "application/zip");
      assert.equal(res.headers["content-disposition"], DISPOSITION);
      const [call] = evidenceCalls();
      assert.ok(call);
      assert.deepEqual([...new URL(call.url, "http://x").searchParams], [["scope", "org"], ["compare_base", "ev-other"], ["items", "true"]]);
      assert.equal(call.headers["x-ethics-actor"], "dev-approver");
    });

    test("forwards compare_within", async () => {
      await get("dev-requester", "/api/evaluations/ev-mine/evidence?scope=internal&compare_within=true");
      assert.equal(new URL(evidenceCalls()[0]?.url ?? "", "http://x").searchParams.get("compare_within"), "true");
    });

    test("checks the scope again and never calls the engine for a blocked one", async () => {
      const org = await get("dev-requester", "/api/evaluations/ev-mine/evidence?scope=org");
      assert.equal(org.statusCode, 403);
      assert.equal((await get("dev-viewer", "/api/evaluations/ev-other/evidence?scope=internal")).statusCode, 403);
      assert.equal((await get("dev-requester", "/api/evaluations/ev-mine/evidence?scope=public")).statusCode, 403);
      assert.equal((await get("dev-requester", "/api/evaluations/ev-mine/evidence?scope=bogus")).statusCode, 400);
      assert.equal((await get("dev-requester", "/api/evaluations/ev-mine/evidence")).statusCode, 400);
      assert.equal(evidenceCalls().length, 0);
    });

    test("a compare base the user cannot see is 404", async () => {
      const res = await get("dev-requester", "/api/evaluations/ev-mine/evidence?scope=internal&compare_base=ev-hidden");
      assert.equal(res.statusCode, 404);
      assert.equal((await get("dev-requester", "/api/evaluations/ev-hidden/evidence?scope=internal")).statusCode, 404);
      assert.equal(evidenceCalls().length, 0);
    });

    test("internal needs details on the base too", async () => {
      const blocked = await get("dev-requester", "/api/evaluations/ev-mine/evidence?scope=internal&compare_base=ev-other");
      assert.equal(blocked.statusCode, 403);
      assert.equal((await get("dev-requester", "/api/evaluations/ev-mine/evidence?scope=internal&compare_base=ev-mine-internal")).statusCode, 200);
      assert.equal((await get("dev-approver", "/api/evaluations/ev-mine/evidence?scope=internal&compare_base=ev-other")).statusCode, 200);
    });

    test("public needs a public base", async () => {
      publicAllowed = true;
      const blocked = await get("dev-requester", "/api/evaluations/ev-mine/evidence?scope=public&compare_base=ev-mine-internal");
      assert.equal(blocked.statusCode, 403);
      assert.equal((await get("dev-requester", "/api/evaluations/ev-mine/evidence?scope=public&compare_base=ev-other")).statusCode, 200);
    });

    test("an engine refusal keeps its status and message", async () => {
      engine.handle((req, res) => /\/evidence\?/.test(req.url) ? json(res, 409, { detail: "완료된 평가만 내보낼 수 있습니다" }) : handler(req, res));
      const res = await get("dev-requester", "/api/evaluations/ev-mine/evidence?scope=internal");
      assert.equal(res.statusCode, 409);
      assert.equal(res.json().error.message, "완료된 평가만 내보낼 수 있습니다");
      engine.handle(handler);
    });
  });
});
