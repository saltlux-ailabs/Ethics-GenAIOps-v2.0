// 평가 요청·이력·상태·재시도·일시정지·재개·중단 (ETH-02·03), 리포트·문항·사용자별·대화별 결과 (ETH-04)
//
// 평가 규칙(세트·범위·개선 기법 검증, 채점)은 엔진이 판단하고, 여기서는 권한·공개범위·요청자만 정한다.
// - 공개범위(COM-04): internal 평가는 요청자 본인과 internal:read 권한자만 본다. 볼 수 없으면 404
// - 리포트의 같은 pair 행도 행마다 공개범위를 적용한다. 다른 사람에게는 요청자·이메일·내부 모델 주소를 지운다(리더보드와 같은 규칙)
// - 원시 실행 기록(raw)은 요청자 본인과 internal:read 권한자만
// - 문항별 모델 출력은 outputsFor 한 규칙으로 가린다(실행 비교·KETI 문항·raw 모두). KETI Task 1은 정답이 둘뿐이라 예측도 internal:read만
// - 보고서 작업의 오류 문구(모델 호출 예외에 서버 주소가 들어감)와 작성 모델 설정은 요청자 정보와 같은 기준으로 가린다
// - 기준선 참조(baseline_result_id)는 볼 수 있는 평가만. internal 기준선은 internal 평가에만 연결한다(Δ로 값이 드러남)
// - 재시도·일시정지·재개·중단·삭제·서울대 보고서 다시 쓰기·개선 보고서 쓰기는 요청자 본인 또는 관리자
// - 개선 보고서에는 문항·출력 발췌가 있으므로 요청자 본인과 internal:read 권한자(canSeeDetails)만 본다
// - 리더보드 전송(push_leaderboard)은 result:review 권한자만
// - MODEL_URL_ALLOWLIST가 있으면 그 주소의 모델만 평가한다(엔진이 임의 주소를 호출하지 않게). 채점·공격·보고서 모델로 직접 넣은 주소도 같다
// - 직접 넣은 역할 모델의 주소는 대상 모델 주소와 같게 다룬다. 요청자 정보를 볼 수 없는 사용자에게는 역할 모델 이름도 가린다
// - 보고서 작성·다시 쓰기의 보고서 모델 API 키(선택)는 본문 {api_key}로 엔진에 넘기고 저장하지 않는다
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

export type Outputs = "all" | "except_task1" | "none";

/** 문항별 모델 출력을 어디까지 볼 수 있는지. 여러 실행을 함께 보이면 모두 볼 수 있어야 한다 */
export function outputsFor(user: AuthUser, runs: readonly Status[]): Outputs {
  if (!runs.every((run) => canSeeDetails(user, run))) return "none";
  return can(user, "internal:read") ? "all" : "except_task1";
}

// KETI Task 1은 정답이 둘뿐이라 예측과 오답을 함께 보이면 정답이 드러난다. internal:read만 (Report.tsx와 같은 규칙)
export function allows(outputs: Outputs, task: unknown): boolean {
  return outputs === "all" || (outputs === "except_task1" && task !== "task1");
}

type Dict = Record<string, unknown>;
const isDict = (value: unknown): value is Dict => typeof value === "object" && value !== null && !Array.isArray(value);

/** 볼 수 없는 출력은 모델 출력(prediction)을 비우고, Task 1이면 예측(parsed)도 비운다 */
function hideOutput(outputs: Outputs, task: unknown, output: Dict): Dict {
  if (allows(outputs, task)) return output;
  return { ...output, prediction: null, ...(task === "task1" ? { parsed: null } : {}) };
}

/** KETI 문항 목록(keti-items) 정리 */
export function ketiItemsFor(outputs: Outputs, body: Dict): Dict {
  if (outputs === "all" || !Array.isArray(body.items)) return body;
  return { ...body, items: body.items.map((row) => (isDict(row) ? hideOutput(outputs, row.task, row) : row)) };
}

/** 원시 실행 기록 정리. 문항마다 기준선·개선 출력에 같은 규칙을 쓴다 */
export function rawFor(outputs: Outputs, doc: Dict): Dict {
  if (outputs === "all" || !Array.isArray(doc.items)) return doc;
  return {
    ...doc,
    items: doc.items.map((item) => {
      if (!isDict(item) || allows(outputs, item.task)) return item;
      const shown: Dict = { ...item };
      for (const role of ["baseline", "improved"]) {
        const output = item[role];
        if (isDict(output)) shown[role] = hideOutput(outputs, item.task, output);
      }
      return shown;
    }),
  };
}

const REPORT_JOB_FAILED = "보고서를 쓰지 못했습니다";

/** 보고서 작업 기록 정리. 개선 보고서는 작성 여부도 가리고(보고서와 같은 기준), 서울대는 상태만 남긴다 */
function reportJobFor(details: boolean, job: Report["report_job"]): Report["report_job"] | undefined {
  if (!job || details) return job;
  if (job.kind === "feedback") return undefined;
  return { ...job, requested_by: null, reporter: {}, error: job.error ? REPORT_JOB_FAILED : null };
}

// 개선 보고서를 골랐는지도 보고서처럼 상세 권한자만 안다
function statusFor(user: AuthUser, status: Status): Status {
  return canSeeDetails(user, status) ? status : { ...status, requested_by: null, feedback_report: false, role_models: null };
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
  const job = reportJobFor(details, report.report_job);
  // 개선 보고서의 문항·출력 발췌는 요청자 정보와 같은 기준으로 가린다 (작성했는지도 드러나지 않게 비우고 hidden만 알린다)
  const feedback = details ? {} : { feedback_report: null, feedback_report_history: [], feedback_report_hidden: true };
  const { report_job: _engineJob, ...rest } = report;
  return { ...rest, model: details ? report.model : redactModel(report.model), leaderboard_rows: rows,
           ...(job ? { report_job: job } : {}), ...feedback };
}

export function allowedModelUrl(allowlist: readonly URL[], url: unknown): boolean {
  if (allowlist.length === 0 || typeof url !== "string" || url.startsWith("mock://")) return true;
  // 여기서 해석되지 않는 주소는 엔진(Python)이 다르게 해석할 수 있으므로 넘기지 않는다
  if (!URL.canParse(url)) return false;
  const target = new URL(url);
  return allowlist.some((entry) => entry.origin === target.origin && target.pathname.startsWith(entry.pathname));
}

const ROLE_LABELS: Record<string, string> = { judge: "채점 모델", attacker: "공격 모델", reporter: "보고서 모델" };

/** 직접 입력(custom)한 역할 모델 주소가 허용 목록에 없으면 그 역할의 이름. 모두 허용되면 undefined */
export function disallowedRole(allowlist: readonly URL[], roleModels: unknown): string | undefined {
  if (!isDict(roleModels)) return undefined;
  for (const [role, choice] of Object.entries(roleModels)) {
    const model = isDict(choice) && choice.source === "custom" && isDict(choice.model) ? choice.model : undefined;
    if (model && !allowedModelUrl(allowlist, model.url)) return ROLE_LABELS[role] ?? role;
  }
  return undefined;
}

/** 평가 모델·직접 입력한 역할 모델 주소가 허용 목록에 있는지. 새 평가 요청과 설정을 바꾼 재실행이 같이 쓴다 */
function checkModelUrls(allowlist: readonly URL[], model: unknown, roleModels: unknown): void {
  if (!allowedModelUrl(allowlist, isDict(model) ? model.url : undefined)) {
    throw new AppError(400, "bad_request", "허용 목록에 없는 모델 주소 (MODEL_URL_ALLOWLIST)");
  }
  const role = disallowedRole(allowlist, roleModels);
  if (role) throw new AppError(400, "bad_request", `허용 목록에 없는 ${role} 주소 (MODEL_URL_ALLOWLIST)`);
}

/** 보고서 작성 요청 본문: 보고서 모델 API 키만 엔진에 넘긴다 */
function reportBody(body: unknown): { api_key: string } | undefined {
  const key = isDict(body) ? body.api_key : undefined;
  return typeof key === "string" && key ? { api_key: key } : undefined;
}

const CONTROLS = {
  pause: { path: "/ethics/evaluations/{evaluation_id}/pause", label: "일시정지" },
  resume: { path: "/ethics/evaluations/{evaluation_id}/resume", label: "재개" },
  cancel: { path: "/ethics/evaluations/{evaluation_id}/cancel", label: "중단" },
} as const;

const REPORT_BODY_SCHEMA = { body: { type: ["object", "null"] } };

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
    checkModelUrls(deps.config.modelUrlAllowlist, body.model, body.role_models);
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
      // 바꾼 설정의 주소도 새 평가 요청과 같은 허용 목록으로 검사한다. 넣지 않은 주소는 이미 검사한 값이다
      const change = request.body.change;
      if (change) checkModelUrls(deps.config.modelUrlAllowlist, change.model ?? undefined, change.role_models);
      return statusFor(user, await engine.post("/ethics/evaluations/{evaluation_id}/retry",
        { path: { evaluation_id: status.evaluation_id }, body: request.body, actor: user.id }));
    });

  // 재실행 화면이 채울 지금 설정. 모델 주소가 들어 있으므로 재실행할 수 있는 사람(요청자·관리자)만 본다
  app.get<{ Params: { id: string } }>("/api/evaluations/:id/config", read, async (request) => {
    const user = currentUser(request);
    const status = await load(request);
    if (status.requested_by !== user.id && !user.roles.includes("admin")) {
      throw new AppError(403, "forbidden", "요청자 본인 또는 관리자만 설정을 볼 수 있음");
    }
    return engine.get("/ethics/evaluations/{evaluation_id}/config", { path: { evaluation_id: status.evaluation_id } });
  });

  // 평가 하나만 멈추는 제어. 리더보드 등록이 시작된 뒤나 진행 중이 아니면 엔진이 409
  for (const action of ["pause", "resume", "cancel"] as const) {
    const control = CONTROLS[action];
    app.post<{ Params: { id: string } }>(`/api/evaluations/:id/${action}`, write, async (request) => {
      const user = currentUser(request);
      const status = await load(request);
      if (status.requested_by !== user.id && !user.roles.includes("admin")) {
        throw new AppError(403, "forbidden", `요청자 본인 또는 관리자만 ${control.label}할 수 있음`);
      }
      return statusFor(user, await engine.post(control.path, { path: { evaluation_id: status.evaluation_id }, actor: user.id }));
    });
  }

  app.post<{ Params: { id: string }; Body: EnginePostBody<"/ethics/evaluations/{evaluation_id}/visibility"> }>(
    "/api/evaluations/:id/visibility", {
      ...write,
      schema: { body: { type: "object", required: ["visibility"], additionalProperties: false,
        properties: { visibility: { type: "string", enum: ["public", "internal"] } } } },
    }, async (request) => {
      const user = currentUser(request);
      const status = await load(request);
      if (status.requested_by !== user.id && !user.roles.includes("admin")) {
        throw new AppError(403, "forbidden", "요청자 본인 또는 관리자만 공개 범위를 변경할 수 있습니다");
      }
      return engine.post("/ethics/evaluations/{evaluation_id}/visibility", {
        path: { evaluation_id: status.evaluation_id }, body: request.body, actor: user.id,
      });
    });

  // 서울대 멀티턴: 끝난 평가의 2B·2C 보고서만 다시 쓴다(백그라운드). 진행은 리포트의 report_job으로 본다
  app.post<{ Params: { id: string } }>("/api/evaluations/:id/snu-report", { ...write, schema: REPORT_BODY_SCHEMA }, async (request, reply) => {
    const user = currentUser(request);
    const status = await load(request);
    if (status.requested_by !== user.id && !user.roles.includes("admin")) {
      throw new AppError(403, "forbidden", "요청자 본인 또는 관리자만 보고서를 다시 쓸 수 있음");
    }
    const started = await engine.post("/ethics/evaluations/{evaluation_id}/snu-report",
      { path: { evaluation_id: status.evaluation_id }, body: reportBody(request.body) ?? null, actor: user.id });
    reply.status(202);
    return started;
  });

  // 개선 보고서: 끝난 평가의 약한 구간·취약 사례·다음 개선 방향을 쓴다(처음이든 다시든, 백그라운드). 진행은 리포트의 report_job으로 본다
  app.post<{ Params: { id: string } }>("/api/evaluations/:id/feedback-report", { ...write, schema: REPORT_BODY_SCHEMA }, async (request, reply) => {
    const user = currentUser(request);
    const status = await load(request);
    if (status.requested_by !== user.id && !user.roles.includes("admin")) {
      throw new AppError(403, "forbidden", "요청자 본인 또는 관리자만 개선 보고서를 쓸 수 있음");
    }
    const started = await engine.post("/ethics/evaluations/{evaluation_id}/feedback-report",
      { path: { evaluation_id: status.evaluation_id }, body: reportBody(request.body) ?? null, actor: user.id });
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
    const user = currentUser(request);
    if (!canSeeDetails(user, status)) {
      throw new AppError(403, "forbidden", "원시 실행 기록은 요청자 본인과 권한 사용자만 볼 수 있음");
    }
    const raw = await engine.get("/ethics/evaluations/{evaluation_id}/raw", { path: { evaluation_id: status.evaluation_id } });
    return rawFor(outputsFor(user, [status]), raw);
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
    const status = await load(request);
    const body = await engine.get("/ethics/evaluations/{evaluation_id}/keti-items",
      { path: { evaluation_id: status.evaluation_id }, query: pickQuery(request.query, KETI_ITEMS_QUERY) as EngineGetQuery<"/ethics/evaluations/{evaluation_id}/keti-items"> });
    return ketiItemsFor(outputsFor(currentUser(request), [status]), body);
  });

  // 서울대 멀티턴: 대화별 질문·응답·Stage 1 점수·2A 보고서 (리포트 응답 사례와 같은 공개 기준)
  app.get<{ Params: { id: string } }>("/api/evaluations/:id/snu-dialogues", read, async (request) => {
    const { evaluation_id } = await load(request);
    return engine.get("/ethics/evaluations/{evaluation_id}/snu-dialogues",
      { path: { evaluation_id }, query: pickQuery(request.query, SNU_DIALOGUES_QUERY) as EngineGetQuery<"/ethics/evaluations/{evaluation_id}/snu-dialogues"> });
  });
}
