import type { FastifyInstance } from "fastify";
import { currentUser, requirePermission } from "../auth/plugin.ts";
import { can, type AuthUser } from "../auth/roles.ts";
import type { EngineClient, EngineGetResult } from "../engine/client.ts";
import { AppError } from "../errors.ts";
import { canSeeDetails, visible, type Status } from "./evaluations.ts";
import { flag, pickQuery } from "./query.ts";

type Info = EngineGetResult<"/ethics/evaluations/{evaluation_id}/evidence/info">;

export const SCOPES = ["internal", "org", "public"] as const;
export type Scope = (typeof SCOPES)[number];

type Denial = string | null;

interface ScopeRule {
  runDenial(user: AuthUser, run: Status, info: Info): Denial;
  baseDenial(user: AuthUser, base: Status): Denial;
}

export const SCOPE_RULES: Record<Scope, ScopeRule> = {
  internal: {
    runDenial: (user, run) => canSeeDetails(user, run) ? null : "요청자·승인자만",
    baseDenial: (user, base) => canSeeDetails(user, base) ? null : "비교 실행의 요청자·승인자만",
  },
  org: {
    runDenial: (user) => can(user, "result:review") ? null : "승인자만",
    baseDenial: () => null,
  },
  public: {
    runDenial: (_user, run, info) => !info.public_allowed ? "세트 허용 없음" : run.visibility === "public" ? null : "내부 공개 실행",
    baseDenial: (_user, base) => base.visibility === "public" ? null : "비교 실행이 내부 공개",
  },
};

export interface ScopeOption {
  scope: Scope;
  allowed: boolean;
  reason: Denial;
  baselineAllowed: boolean;
  itemsAllowed: boolean;
}

export interface EvidenceOptions {
  org: Info["org"];
  items_supported: boolean;
  comparisons: { within: boolean; baseline: string | null };
  files: Info["files"];
  scopes: ScopeOption[];
}

const isScope = (value: unknown): value is Scope => SCOPES.some((scope) => scope === value);

export function scopeOptions(user: AuthUser, run: Status, info: Info, base: Status | null, fixedBase: boolean): ScopeOption[] {
  return SCOPES.map((scope) => {
    const rule = SCOPE_RULES[scope];
    const baseDenial = base ? rule.baseDenial(user, base) : null;
    const reason = rule.runDenial(user, run, info) ?? (fixedBase ? baseDenial : null);
    return { scope, allowed: reason === null, reason, baselineAllowed: base !== null && baseDenial === null,
             itemsAllowed: info.scope_items[scope] ?? false };
  });
}

export function registerEvidenceRoutes(app: FastifyInstance, deps: { engine: EngineClient }): void {
  const { engine } = deps;
  const read = { preHandler: requirePermission("evaluation:read") };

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
      files: info.files,
      scopes: scopeOptions(user, run, info, base, fixedBase),
    };
  });

  app.get<{ Params: { id: string } }>("/api/evaluations/:id/evidence", read, async (request, reply) => {
    const user = currentUser(request);
    const query = pickQuery(request.query, ["scope", "compare_base", "compare_within", "items"] as const);
    if (!isScope(query.scope)) throw new AppError(400, "bad_request", "알 수 없는 전달 범위");
    const run = await statusOf(user, request.params.id);
    const rule = SCOPE_RULES[query.scope];
    const denied = rule.runDenial(user, run, await infoOf(run.evaluation_id));
    if (denied) throw new AppError(403, "forbidden", `이 범위로 내려받을 수 없음: ${denied}`);
    if (query.compare_base) {
      const baseDenied = rule.baseDenial(user, await statusOf(user, query.compare_base));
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
}
