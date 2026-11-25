// 증빙 zip 내려받기와 재현 기록
//
// 무엇을 담는지는 엔진(SCOPES)이 정하고, 여기서는 누가 어느 범위를 받을 수 있는지만 정한다.
// 그 규칙은 SCOPE_RULES 한 곳에 있고 선택지 조회(options)와 내려받기가 같은 표를 쓴다. 내려받기는 화면을 믿지 않고 다시 확인한다.
// - 재현 기록: 기록한 사람은 요청자 본인·internal:read 권한자·기록한 본인에게만 보인다. 결과 실행 링크는 볼 수 있는 실행일 때만
// - 재현 기록 추가는 evaluation:request, 삭제는 기록한 사람 또는 관리자
import type { FastifyInstance } from "fastify";
import { currentUser, requirePermission } from "../auth/plugin.ts";
import { can, type AuthUser } from "../auth/roles.ts";
import type { EngineClient, EngineGetResult, EnginePostBody } from "../engine/client.ts";
import { AppError } from "../errors.ts";
import { canSeeDetails, visible, type Status } from "./evaluations.ts";
import { flag, pickQuery } from "./query.ts";

type Info = EngineGetResult<"/ethics/evaluations/{evaluation_id}/evidence/info">;
type Reproduction = EngineGetResult<"/ethics/evaluations/{evaluation_id}/reproductions">[number];
type ReproductionBody = EnginePostBody<"/ethics/evaluations/{evaluation_id}/reproductions">;

export const SCOPES = ["internal", "org", "public"] as const;
export type Scope = (typeof SCOPES)[number];

interface ScopeRule {
  /** 이 실행의 증빙을 받을 수 없으면 짧은 사유, 받을 수 있으면 null */
  run(user: AuthUser, run: Status, info: Info): string | null;
  /** 비교 대상 실행을 이 범위에 담을 수 없으면 짧은 사유 */
  base(user: AuthUser, base: Status): string | null;
}

export const SCOPE_RULES: Record<Scope, ScopeRule> = {
  internal: {
    run: (user, run) => canSeeDetails(user, run) ? null : "요청자·승인자만",
    base: (user, base) => canSeeDetails(user, base) ? null : "비교 실행의 요청자·승인자만",
  },
  org: {
    run: (user) => can(user, "result:review") ? null : "승인자만",
    base: () => null,
  },
  public: {
    run: (_user, run, info) => !info.public_allowed ? "세트 허용 없음" : run.visibility === "public" ? null : "내부 공개 실행",
    base: (_user, base) => base.visibility === "public" ? null : "비교 실행이 내부 공개",
  },
};

export interface ScopeOption {
  scope: Scope;
  allowed: boolean;
  reason: string | null;
  /** 이 범위에 실행의 기준선 비교를 담을 수 있다 */
  baseline: boolean;
}

export interface EvidenceOptions {
  org: Info["org"];
  items_supported: boolean;
  comparisons: { within: boolean; baseline: string | null };
  scopes: ScopeOption[];
}

const isScope = (value: unknown): value is Scope => SCOPES.some((scope) => scope === value);

export function scopeOptions(user: AuthUser, run: Status, info: Info, base: Status | null, fixedBase: boolean): ScopeOption[] {
  return SCOPES.map((scope) => {
    const rule = SCOPE_RULES[scope];
    const baseReason = base ? rule.base(user, base) : null;
    const reason = rule.run(user, run, info) ?? (fixedBase ? baseReason : null);
    return { scope, allowed: reason === null, reason, baseline: base !== null && baseReason === null };
  });
}

export function reproductionFor(user: AuthUser, run: Status, row: Reproduction, linkable: boolean) {
  const { result_found: _found, ...rest } = row;
  const shown = canSeeDetails(user, run) || row.recorded_by === user.id;
  const mine = row.recorded_by === user.id || user.roles.includes("admin");
  return {
    ...rest,
    recorded_by: shown ? row.recorded_by ?? null : null,
    result_link: row.result_found && linkable,
    can_delete: mine && can(user, "evaluation:request"),
  };
}

const ENVIRONMENT_MAX = 200;
const NOTE_MAX = 500;
const RESULT_ID = /^[A-Za-z0-9_.-]{1,128}$/;

function reproductionBody(raw: unknown): ReproductionBody {
  const body = (raw !== null && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const environment = typeof body.environment === "string" ? body.environment.trim() : "";
  if (!environment) throw new AppError(400, "bad_request", "환경을 입력하세요");
  if (environment.length > ENVIRONMENT_MAX) throw new AppError(400, "bad_request", `환경은 ${ENVIRONMENT_MAX}자까지 쓸 수 있습니다`);
  if (body.kind !== "install_check" && body.kind !== "procedure_repro") throw new AppError(400, "bad_request", "종류를 고르세요");
  const note = typeof body.note === "string" ? body.note : "";
  if (note.length > NOTE_MAX) throw new AppError(400, "bad_request", `메모는 ${NOTE_MAX}자까지 쓸 수 있습니다`);
  const result = typeof body.result_evaluation_id === "string" ? body.result_evaluation_id.trim() : "";
  if (result && !RESULT_ID.test(result)) throw new AppError(400, "bad_request", "결과 실행 ID는 영문·숫자와 _ . - 만 쓸 수 있습니다");
  return { environment, kind: body.kind, note, ...(result && { result_evaluation_id: result }) };
}

export function registerEvidenceRoutes(app: FastifyInstance, deps: { engine: EngineClient }): void {
  const { engine } = deps;
  const read = { preHandler: requirePermission("evaluation:read") };
  const write = { preHandler: requirePermission("evaluation:request") };

  async function statusOf(user: AuthUser, id: string): Promise<Status> {
    const status = await engine.get("/ethics/evaluations/{evaluation_id}/status", { path: { evaluation_id: id } });
    if (!visible(user, status)) throw new AppError(404, "not_found", "evaluation not found");
    return status;
  }

  async function infoOf(id: string): Promise<Info> {
    return engine.get("/ethics/evaluations/{evaluation_id}/evidence/info", { path: { evaluation_id: id } });
  }

  async function visibleOrNull(user: AuthUser, id: string): Promise<Status | null> {
    try {
      return await statusOf(user, id);
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 404) return null;
      throw error;
    }
  }

  app.get<{ Params: { id: string } }>("/api/evaluations/:id/evidence/options", read, async (request): Promise<EvidenceOptions> => {
    const user = currentUser(request);
    const run = await statusOf(user, request.params.id);
    const info = await infoOf(run.evaluation_id);
    const query = pickQuery(request.query, ["compare_base"] as const);
    const fixedBase = query.compare_base !== undefined;
    const baseId = query.compare_base ?? info.comparisons.baseline ?? null;
    const base = baseId === null ? null : fixedBase ? await statusOf(user, baseId) : await visibleOrNull(user, baseId);
    return {
      org: info.org ?? null,
      items_supported: info.items_supported,
      comparisons: { within: info.comparisons.within, baseline: base?.evaluation_id ?? null },
      scopes: scopeOptions(user, run, info, base, fixedBase),
    };
  });

  app.get<{ Params: { id: string } }>("/api/evaluations/:id/evidence", read, async (request, reply) => {
    const user = currentUser(request);
    const query = pickQuery(request.query, ["scope", "compare_base", "compare_within", "items"] as const);
    if (!isScope(query.scope)) throw new AppError(400, "bad_request", "알 수 없는 전달 범위");
    const run = await statusOf(user, request.params.id);
    const rule = SCOPE_RULES[query.scope];
    const denied = rule.run(user, run, await infoOf(run.evaluation_id));
    if (denied) throw new AppError(403, "forbidden", `이 범위로 내려받을 수 없음: ${denied}`);
    if (query.compare_base) {
      const baseDenied = rule.base(user, await statusOf(user, query.compare_base));
      if (baseDenied) throw new AppError(403, "forbidden", `비교 대상을 담을 수 없음: ${baseDenied}`);
    }
    const file = await engine.download("/ethics/evaluations/{evaluation_id}/evidence", {
      path: { evaluation_id: run.evaluation_id },
      query: { scope: query.scope, ...(query.compare_base && { compare_base: query.compare_base }),
               ...(flag(query.compare_within) && { compare_within: true }), ...(flag(query.items) && { items: true }) },
      actor: user.id,
    });
    reply.header("content-type", file.contentType).header("cache-control", "no-store");
    if (file.contentDisposition) reply.header("content-disposition", file.contentDisposition);
    return reply.send(file.bytes);
  });

  app.get<{ Params: { id: string } }>("/api/evaluations/:id/reproductions", read, async (request) => {
    const user = currentUser(request);
    const run = await statusOf(user, request.params.id);
    const rows = await engine.get("/ethics/evaluations/{evaluation_id}/reproductions", { path: { evaluation_id: run.evaluation_id } });
    return Promise.all(rows.map(async (row) => {
      const result = row.result_found && row.result_evaluation_id ? await visibleOrNull(user, row.result_evaluation_id) : null;
      return reproductionFor(user, run, row, result !== null);
    }));
  });

  app.post<{ Params: { id: string } }>("/api/evaluations/:id/reproductions", write, async (request, reply) => {
    const user = currentUser(request);
    const run = await statusOf(user, request.params.id);
    const body = reproductionBody(request.body);
    const created = await engine.post("/ethics/evaluations/{evaluation_id}/reproductions",
      { path: { evaluation_id: run.evaluation_id }, body, actor: user.id });
    const result = created.result_found && created.result_evaluation_id ? await visibleOrNull(user, created.result_evaluation_id) : null;
    reply.status(201);
    return reproductionFor(user, run, created, result !== null);
  });

  app.delete<{ Params: { id: string; reproductionId: string } }>("/api/evaluations/:id/reproductions/:reproductionId", write,
    async (request, reply) => {
      const user = currentUser(request);
      const run = await statusOf(user, request.params.id);
      const rows = await engine.get("/ethics/evaluations/{evaluation_id}/reproductions", { path: { evaluation_id: run.evaluation_id } });
      const row = rows.find((candidate) => candidate.reproduction_id === request.params.reproductionId);
      if (!row) throw new AppError(404, "not_found", "reproduction not found");
      if (row.recorded_by !== user.id && !user.roles.includes("admin")) {
        throw new AppError(403, "forbidden", "기록한 사람 또는 관리자만 삭제할 수 있음");
      }
      await engine.delete("/ethics/evaluations/{evaluation_id}/reproductions/{reproduction_id}",
        { path: { evaluation_id: run.evaluation_id, reproduction_id: row.reproduction_id }, actor: user.id });
      return reply.status(204).send();
    });
}
