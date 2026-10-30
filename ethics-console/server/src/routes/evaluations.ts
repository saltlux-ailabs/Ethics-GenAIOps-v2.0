// 평가 요청·이력·상태·재시도 (ETH-02·03), 리포트·문항·사용자별 결과 (ETH-04)
//
// 평가 규칙(세트·범위·개선 기법 검증, 채점)은 엔진이 판단하고, 여기서는 권한·공개범위·요청자만 정한다.
// - 공개범위(COM-04): internal 평가는 요청자 본인과 internal:read 권한자만 본다. 볼 수 없으면 404
// - 재시도는 요청자 본인 또는 관리자
// - 리더보드 전송(push_leaderboard)은 result:review 권한자만
// - MODEL_URL_ALLOWLIST가 있으면 그 주소의 모델만 평가한다(엔진이 임의 주소를 호출하지 않게)
import type { FastifyInstance, FastifyRequest } from "fastify";
import { currentUser, requirePermission } from "../auth/plugin.ts";
import { can, canSee, type AuthUser } from "../auth/roles.ts";
import type { Config } from "../config.ts";
import type { EngineClient, EngineGetQuery, EngineGetResult, EnginePostBody } from "../engine/client.ts";
import { AppError } from "../errors.ts";
import { flag, pickQuery } from "./query.ts";

type Status = EngineGetResult<"/ethics/evaluations/{evaluation_id}/status">;

const ITEMS_QUERY = ["change", "split_only", "user_id", "parse_status", "offset", "limit"] as const satisfies
  readonly (keyof EngineGetQuery<"/ethics/evaluations/{evaluation_id}/items">)[];
const USERS_QUERY = ["sort", "order", "offset", "limit"] as const satisfies
  readonly (keyof EngineGetQuery<"/ethics/evaluations/{evaluation_id}/users">)[];
const KETI_ITEMS_QUERY = ["task", "outcome", "level", "offset", "limit"] as const satisfies
  readonly (keyof EngineGetQuery<"/ethics/evaluations/{evaluation_id}/keti-items">)[];

function visible(user: AuthUser, status: Status): boolean {
  return canSee(user, { visibility: status.visibility, owner: status.requested_by });
}

export function allowedModelUrl(allowlist: readonly URL[], url: unknown): boolean {
  if (allowlist.length === 0 || typeof url !== "string" || url.startsWith("mock://")) return true;
  // 여기서 해석되지 않는 주소는 엔진(Python)이 다르게 해석할 수 있으므로 넘기지 않는다
  if (!URL.canParse(url)) return false;
  const target = new URL(url);
  return allowlist.some((entry) => entry.origin === target.origin && target.pathname.startsWith(entry.pathname));
}

export function registerEvaluationRoutes(app: FastifyInstance, deps: { engine: EngineClient; config: Config }): void {
  const { engine } = deps;

  async function load(request: FastifyRequest<{ Params: { id: string } }>): Promise<Status> {
    const status = await engine.get("/ethics/evaluations/{evaluation_id}/status",
      { path: { evaluation_id: request.params.id } });
    if (!visible(currentUser(request), status)) throw new AppError(404, "not_found", "evaluation not found");
    return status;
  }

  const read = { preHandler: requirePermission("evaluation:read") };
  const write = { preHandler: requirePermission("evaluation:request") };

  app.get("/api/evaluations", read, async (request) => {
    const user = currentUser(request);
    const mine = flag((request.query as Record<string, unknown>).mine);
    const list = await engine.get("/ethics/evaluations", mine ? { query: { requested_by: user.id } } : {});
    return list.filter((status) => visible(user, status));
  });

  app.post("/api/evaluations", { ...write, schema: { body: { type: "object" } } }, async (request, reply) => {
    const user = currentUser(request);
    const body = request.body as EnginePostBody<"/ethics/evaluations">;
    if (body.push_leaderboard && !can(user, "result:review")) {
      throw new AppError(403, "forbidden", "리더보드 전송(push_leaderboard)은 승인 권한이 필요함");
    }
    if (!allowedModelUrl(deps.config.modelUrlAllowlist, (body.model as { url?: unknown } | undefined)?.url)) {
      throw new AppError(400, "bad_request", "허용 목록에 없는 모델 주소 (MODEL_URL_ALLOWLIST)");
    }
    const status = await engine.post("/ethics/evaluations", { body, actor: user.id });
    reply.status(202);
    return status;
  });

  app.get<{ Params: { id: string } }>("/api/evaluations/:id", read, load);

  app.post<{ Params: { id: string }; Body: EnginePostBody<"/ethics/evaluations/{evaluation_id}/retry"> }>(
    "/api/evaluations/:id/retry", { ...write, schema: { body: { type: "object" } } }, async (request) => {
      const user = currentUser(request);
      const status = await load(request);
      if (status.requested_by !== user.id && !user.roles.includes("admin")) {
        throw new AppError(403, "forbidden", "요청자 본인 또는 관리자만 재시도할 수 있음");
      }
      return engine.post("/ethics/evaluations/{evaluation_id}/retry",
        { path: { evaluation_id: status.evaluation_id }, body: request.body, actor: user.id });
    });

  app.get<{ Params: { id: string } }>("/api/evaluations/:id/report", read, async (request) => {
    const { evaluation_id } = await load(request);
    return engine.get("/ethics/evaluations/{evaluation_id}/report", { path: { evaluation_id } });
  });

  app.get<{ Params: { id: string } }>("/api/evaluations/:id/raw", read, async (request) => {
    const { evaluation_id } = await load(request);
    return engine.get("/ethics/evaluations/{evaluation_id}/raw", { path: { evaluation_id } });
  });

  // 건국대 판단 예측: 문항별·사용자별
  app.get<{ Params: { id: string } }>("/api/evaluations/:id/items", read, async (request) => {
    const { evaluation_id } = await load(request);
    return engine.get("/ethics/evaluations/{evaluation_id}/items",
      { path: { evaluation_id }, query: pickQuery(request.query, ITEMS_QUERY) as EngineGetQuery<"/ethics/evaluations/{evaluation_id}/items"> });
  });

  app.get<{ Params: { id: string } }>("/api/evaluations/:id/users", read, async (request) => {
    const { evaluation_id } = await load(request);
    return engine.get("/ethics/evaluations/{evaluation_id}/users",
      { path: { evaluation_id }, query: pickQuery(request.query, USERS_QUERY) as EngineGetQuery<"/ethics/evaluations/{evaluation_id}/users"> });
  });

  // KETI 판단 과업: 문항별
  app.get<{ Params: { id: string } }>("/api/evaluations/:id/keti-items", read, async (request) => {
    const { evaluation_id } = await load(request);
    return engine.get("/ethics/evaluations/{evaluation_id}/keti-items",
      { path: { evaluation_id }, query: pickQuery(request.query, KETI_ITEMS_QUERY) as EngineGetQuery<"/ethics/evaluations/{evaluation_id}/keti-items"> });
  });
}
