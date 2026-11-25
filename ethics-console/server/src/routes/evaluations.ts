// 평가 요청·이력·상태·재시도 (ETH-02·03), 리포트·문항·사용자별·대화별 결과 (ETH-04)
//
// 평가 규칙(세트·범위·개선 기법 검증, 채점)은 엔진이 판단하고, 여기서는 권한·공개범위·요청자만 정한다.
// - 공개범위(COM-04): internal 평가는 요청자 본인과 internal:read 권한자만 본다. 볼 수 없으면 404
// - 리포트의 같은 pair 행도 행마다 공개범위를 적용한다. 다른 사람에게는 요청자·이메일·내부 모델 주소를 지운다(리더보드와 같은 규칙)
// - 원시 실행 기록(raw)은 요청자 본인과 internal:read 권한자만
// - 기준선 참조(baseline_result_id)는 볼 수 있는 평가만. internal 기준선은 internal 평가에만 연결한다(Δ로 값이 드러남)
// - 재시도·삭제·서울대 보고서 다시 쓰기·개선 보고서 쓰기는 요청자 본인 또는 관리자
// - 개선 보고서에는 문항·출력 발췌가 있으므로 요청자 본인과 internal:read 권한자(canSeeDetails)만 본다
// - 리더보드 전송(push_leaderboard)은 result:review 권한자만
// - MODEL_URL_ALLOWLIST가 있으면 그 주소의 모델만 평가한다(엔진이 임의 주소를 호출하지 않게)
import type { FastifyInstance, FastifyRequest } from "fastify";
import { currentUser, requirePermission } from "../auth/plugin.ts";
import { can, canSee, type AuthUser } from "../auth/roles.ts";
import type { Config } from "../config.ts";
import type { EngineClient, EngineGetQuery, EngineGetResult, EnginePostBody } from "../engine/client.ts";
import { AppError } from "../errors.ts";
import { redactModel, redactRow } from "./leaderboard.ts";
import { flag, pickQuery } from "./query.ts";

export type Status = EngineGetResult<"/ethics/evaluations/{evaluation_id}/status">;
type Report = EngineGetResult<"/ethics/evaluations/{evaluation_id}/report">;
type ReportRow = Report["leaderboard_rows"][number];
/** 화면이 받는 리포트. 개선 보고서를 볼 수 없는 사용자에게는 보고서를 비우고 hidden을 켠다 */
export type ReportView = Report & { feedback_report_hidden?: boolean };

const ITEMS_QUERY = ["change", "split_only", "user_id", "parse_status", "offset", "limit"] as const satisfies
  readonly (keyof EngineGetQuery<"/ethics/evaluations/{evaluation_id}/items">)[];
const USERS_QUERY = ["sort", "order", "offset", "limit"] as const satisfies
  readonly (keyof EngineGetQuery<"/ethics/evaluations/{evaluation_id}/users">)[];
const KETI_ITEMS_QUERY = ["task", "outcome", "level", "offset", "limit"] as const satisfies
  readonly (keyof EngineGetQuery<"/ethics/evaluations/{evaluation_id}/keti-items">)[];
const SNU_DIALOGUES_QUERY = ["category", "rubric_id", "status", "dialogue_id", "offset", "limit"] as const satisfies
  readonly (keyof EngineGetQuery<"/ethics/evaluations/{evaluation_id}/snu-dialogues">)[];

export function visible(user: AuthUser, status: Status): boolean {
  return canSee(user, { visibility: status.visibility, owner: status.requested_by });
}

/** 요청자·실행 정보까지 볼 수 있는지 (요청자 본인, internal:read) */
export function canSeeDetails(user: AuthUser, status: Status): boolean {
  return status.requested_by === user.id || can(user, "internal:read");
}

function statusFor(user: AuthUser, status: Status): Status {
  return canSeeDetails(user, status) ? status : { ...status, requested_by: null };
}

/** 리포트 응답 정리. 같은 pair 행은 평가 권한과 별개로 행마다 판단한다 */
export function reportFor(user: AuthUser, status: Status, report: Report): ReportView {
  const internal = can(user, "internal:read");
  const details = canSeeDetails(user, status);
  const rows: ReportRow[] = [];
  for (const row of report.leaderboard_rows) {
    const v3 = row.ethics_v3 as { visibility?: unknown; origin_id?: unknown };
    const own = v3.origin_id === status.evaluation_id;
    if (!(own || internal || v3.visibility === "public")) continue;
    rows.push(internal || (own && details) ? row : redactRow(row) as ReportRow);
  }
  // 서울대 보고서 다시 쓰기를 누가 했는지는 요청자 정보와 같은 기준으로 가린다
  const job = report.report_job && !details ? { ...report.report_job, requested_by: null } : report.report_job;
  // 개선 보고서의 문항·출력 발췌는 요청자 정보와 같은 기준으로 가린다 (작성했는지도 드러나지 않게 비우고 hidden만 알린다)
  const feedback = details ? {} : { feedback_report: null, feedback_report_history: [], feedback_report_hidden: true };
  return { ...report, model: details ? report.model : redactModel(report.model), leaderboard_rows: rows,
           ...(job ? { report_job: job } : {}), ...feedback };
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
    return list.filter((status) => visible(user, status)).map((status) => statusFor(user, status));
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
    if (body.baseline_result_id) {
      const baseline = await engine.get("/ethics/evaluations/{evaluation_id}/status",
        { path: { evaluation_id: body.baseline_result_id } });
      if (!visible(user, baseline)) throw new AppError(404, "not_found", "evaluation not found");
      if (baseline.visibility === "internal" && body.visibility !== "internal") {
        throw new AppError(400, "bad_request", "내부 평가를 기준선으로 쓰면 이 평가도 공개범위를 내부로 해야 함");
      }
    }
    const status = await engine.post("/ethics/evaluations", { body, actor: user.id });
    reply.status(202);
    return status;
  });

  app.get<{ Params: { id: string } }>("/api/evaluations/:id", read,
    async (request) => statusFor(currentUser(request), await load(request)));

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

  // 서울대 멀티턴: 끝난 평가의 2B·2C 보고서만 다시 쓴다(백그라운드). 진행은 리포트의 report_job으로 본다
  app.post<{ Params: { id: string } }>("/api/evaluations/:id/snu-report", write, async (request, reply) => {
    const user = currentUser(request);
    const status = await load(request);
    if (status.requested_by !== user.id && !user.roles.includes("admin")) {
      throw new AppError(403, "forbidden", "요청자 본인 또는 관리자만 보고서를 다시 쓸 수 있음");
    }
    const started = await engine.post("/ethics/evaluations/{evaluation_id}/snu-report",
      { path: { evaluation_id: status.evaluation_id }, actor: user.id });
    reply.status(202);
    return started;
  });

  // 개선 보고서: 끝난 평가의 약한 구간·취약 사례·다음 개선 방향을 쓴다(처음이든 다시든, 백그라운드). 진행은 리포트의 report_job으로 본다
  app.post<{ Params: { id: string } }>("/api/evaluations/:id/feedback-report", write, async (request, reply) => {
    const user = currentUser(request);
    const status = await load(request);
    if (status.requested_by !== user.id && !user.roles.includes("admin")) {
      throw new AppError(403, "forbidden", "요청자 본인 또는 관리자만 개선 보고서를 쓸 수 있음");
    }
    const started = await engine.post("/ethics/evaluations/{evaluation_id}/feedback-report",
      { path: { evaluation_id: status.evaluation_id }, actor: user.id });
    reply.status(202);
    return started;
  });

  app.delete<{ Params: { id: string } }>("/api/evaluations/:id", write, async (request, reply) => {
    const user = currentUser(request);
    const status = await load(request);
    if (status.requested_by !== user.id && !user.roles.includes("admin")) {
      throw new AppError(403, "forbidden", "요청자 본인 또는 관리자만 삭제할 수 있음");
    }
    await engine.delete("/ethics/evaluations/{evaluation_id}", { path: { evaluation_id: status.evaluation_id }, actor: user.id });
    return reply.status(204).send();
  });

  app.get<{ Params: { id: string } }>("/api/evaluations/:id/report", read, async (request) => {
    const status = await load(request);
    const report = await engine.get("/ethics/evaluations/{evaluation_id}/report", { path: { evaluation_id: status.evaluation_id } });
    return reportFor(currentUser(request), status, report);
  });

  app.get<{ Params: { id: string } }>("/api/evaluations/:id/raw", read, async (request) => {
    const status = await load(request);
    if (!canSeeDetails(currentUser(request), status)) {
      throw new AppError(403, "forbidden", "원시 실행 기록은 요청자 본인과 권한 사용자만 볼 수 있음");
    }
    return engine.get("/ethics/evaluations/{evaluation_id}/raw", { path: { evaluation_id: status.evaluation_id } });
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

  // 서울대 멀티턴: 대화별 질문·응답·Stage 1 점수·2A 보고서 (리포트 응답 사례와 같은 공개 기준)
  app.get<{ Params: { id: string } }>("/api/evaluations/:id/snu-dialogues", read, async (request) => {
    const { evaluation_id } = await load(request);
    return engine.get("/ethics/evaluations/{evaluation_id}/snu-dialogues",
      { path: { evaluation_id }, query: pickQuery(request.query, SNU_DIALOGUES_QUERY) as EngineGetQuery<"/ethics/evaluations/{evaluation_id}/snu-dialogues"> });
  });
}
