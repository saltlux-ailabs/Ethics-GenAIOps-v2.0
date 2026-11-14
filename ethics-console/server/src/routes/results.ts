// 결과 제출·검토 (ETH-07, N-5 결과 JSON·N-6 승인 흐름)
//
// 제출 규격 검증(RS-02)·재채점(RS-03)·기준선 묶기(RS-05)·리더보드 행 생성은 엔진이 한다. 여기서는 누가 무엇을 보고 바꾸는지만 정한다
// - 보기: 제출자 본인, result:review·internal:read 권한자는 모두. 그 밖에는 승인된 public 제출만(제출자·검토자·이메일·첨부는 지움)
// - 승인·반려: result:review 권한자. 본인 제출은 다른 승인자가 검토한다. 반려는 사유 필수(RS-04)
// - 승인은 게시 승인이다(WP1 전문가 검증 아님). 반려 사유 알림은 아직 없다
// - 엔진이 승인 요청 안에서 재채점하므로 승인 호출에는 별도 시간 제한을 쓴다. 진행 중 다른 검토 요청은 엔진이 409로 막는다
import type { FastifyInstance, FastifyRequest } from "fastify";
import { currentUser, requirePermission } from "../auth/plugin.ts";
import { can, type AuthUser } from "../auth/roles.ts";
import type { Config } from "../config.ts";
import { EngineError, type EngineClient, type EngineGetResult, type EnginePostBody } from "../engine/client.ts";
import { AppError } from "../errors.ts";
import { flag, pickQuery } from "./query.ts";

type Submission = EngineGetResult<"/ethics/results">[number];

interface ReviewBody {
  note?: string;
  push?: boolean;
}

export function canSeeSubmission(user: AuthUser, record: Submission): boolean {
  if (canSeeAll(user, record)) return true;
  const visibility = (record.submission as { visibility?: unknown }).visibility ?? "public";
  return record.state === "approved" && visibility === "public";
}

function canSeeAll(user: AuthUser, record: Submission): boolean {
  return (record.submitted_by != null && record.submitted_by === user.id) || can(user, "result:review") || can(user, "internal:read");
}

function submissionFor(user: AuthUser, record: Submission): Submission {
  if (canSeeAll(user, record)) return record;
  const { email: _email, attachments: _attachments, ...submission } = record.submission as Record<string, unknown>;
  return { ...record, submission, submitted_by: null, reviewed_by: null };
}

const reviewSchema = (noteRequired: boolean) => ({
  body: {
    type: "object",
    additionalProperties: false,
    required: noteRequired ? ["note"] : [],
    properties: {
      note: noteRequired ? { type: "string", maxLength: 2000, pattern: "\\S" } : { type: "string", maxLength: 2000 },
      push: { type: "boolean" },
    },
  },
});

export function registerResultRoutes(app: FastifyInstance, deps: { engine: EngineClient; config: Config }): void {
  const { engine, config } = deps;
  const submitRoute = {
    preHandler: requirePermission("result:submit"),
    bodyLimit: config.uploads.resultMaxBytes,
    schema: { body: { type: "object" } },
  };

  async function load(request: FastifyRequest<{ Params: { id: string } }>): Promise<Submission> {
    // 엔진에 단건 조회가 없어 목록에서 찾는다
    const record = (await engine.get("/ethics/results")).find((r) => r.submission_id === request.params.id);
    if (!record || !canSeeSubmission(currentUser(request), record)) {
      throw new AppError(404, "not_found", "submission not found");
    }
    return record;
  }

  async function review(request: FastifyRequest<{ Params: { id: string }; Body: ReviewBody }>, decision: "approve" | "reject") {
    const user = currentUser(request);
    const record = await load(request);
    if (record.submitted_by === user.id) {
      throw new AppError(403, "forbidden", "본인 제출은 다른 승인자가 검토해야 함");
    }
    const body: EnginePostBody<"/ethics/results/{submission_id}/approve"> = {
      push: request.body.push ?? false,
      note: request.body.note?.trim() || null,
    };
    const call = { path: { submission_id: record.submission_id }, body, actor: user.id, timeoutMs: config.engine.reviewTimeoutMs };
    try {
      const reviewed = decision === "approve"
        ? await engine.post("/ethics/results/{submission_id}/approve", call)
        : await engine.post("/ethics/results/{submission_id}/reject", call);
      request.log.info({ submissionId: record.submission_id, decision, push: body.push }, "result reviewed");
      return reviewed;
    } catch (error) {
      if (error instanceof EngineError && error.code === "engine_timeout") {
        throw new AppError(504, "engine_timeout", "응답을 기다리다 시간이 초과됐습니다. 엔진에서 계속 진행 중일 수 있으니 목록에서 상태를 확인하세요");
      }
      throw error;
    }
  }

  app.post("/api/results/validate", submitRoute, async (request) =>
    engine.post("/ethics/results/validate", { body: request.body as EnginePostBody<"/ethics/results/validate"> }));

  app.post("/api/results", submitRoute, async (request, reply) => {
    const record = await engine.post("/ethics/results/import",
      { body: request.body as EnginePostBody<"/ethics/results/import">, actor: currentUser(request).id });
    reply.status(201);
    return record;
  });

  app.get("/api/results", { preHandler: requirePermission("result:read") }, async (request) => {
    const user = currentUser(request);
    const query: { state?: string; submitted_by?: string } = pickQuery(request.query, ["state"] as const);
    if (flag((request.query as Record<string, unknown>).mine)) query.submitted_by = user.id;
    const records = await engine.get("/ethics/results", { query });
    return records.filter((record) => canSeeSubmission(user, record)).map((record) => submissionFor(user, record));
  });

  app.get<{ Params: { id: string } }>("/api/results/:id", { preHandler: requirePermission("result:read") },
    async (request) => submissionFor(currentUser(request), await load(request)));

  app.post<{ Params: { id: string }; Body: ReviewBody }>("/api/results/:id/approve",
    { preHandler: requirePermission("result:review"), schema: reviewSchema(false) },
    (request) => review(request, "approve"));

  app.post<{ Params: { id: string }; Body: ReviewBody }>("/api/results/:id/reject",
    { preHandler: requirePermission("result:review"), schema: reviewSchema(true) },
    (request) => review(request, "reject"));

  // 승인 때 외부 리더보드 전송이 실패했으면 다시 보낸다. 이미 보낸 행은 엔진이 건너뛴다
  app.post<{ Params: { id: string } }>("/api/results/:id/push", { preHandler: requirePermission("result:review") },
    async (request) => {
      const record = await load(request);
      return engine.post("/ethics/results/{submission_id}/push",
        { path: { submission_id: record.submission_id }, actor: currentUser(request).id, timeoutMs: config.engine.reviewTimeoutMs });
    });
}
