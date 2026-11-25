import type { FastifyInstance } from "fastify";
import { currentUser, requirePermission } from "../auth/plugin.ts";
import { can, type AuthUser } from "../auth/roles.ts";
import type { EngineClient, EngineGetQuery, EngineGetResult } from "../engine/client.ts";
import { AppError } from "../errors.ts";
import { canSeeDetails, visible, type Status } from "./evaluations.ts";
import { pickQuery } from "./query.ts";

type Compare = EngineGetResult<"/ethics/compare">;
type CompareQuery = EngineGetQuery<"/ethics/compare">;
type ItemQuery = EngineGetQuery<"/ethics/compare/item">;

const COMPARE_QUERY = ["base", "cand", "run"] as const satisfies readonly (keyof CompareQuery)[];
const ITEM_QUERY = [...COMPARE_QUERY, "key"] as const satisfies readonly (keyof ItemQuery)[];

function sides(query: CompareQuery): { base: string | undefined; cand: string | undefined } {
  return query.run ? { base: query.run, cand: query.run } : { base: query.base ?? undefined, cand: query.cand ?? undefined };
}

export type Outputs = "all" | "except_task1" | "none";

export function outputsFor(user: AuthUser, runs: readonly Status[]): Outputs {
  if (!runs.every((run) => canSeeDetails(user, run))) return "none";
  return can(user, "internal:read") ? "all" : "except_task1";
}

// KETI Task 1은 정답이 둘뿐이라 예측과 오답을 함께 보이면 정답이 드러난다. internal:read만 (Report.tsx와 같은 규칙)
export function allows(outputs: Outputs, task: string | null | undefined): boolean {
  return outputs === "all" || (outputs === "except_task1" && task !== "task1");
}

export function compareFor(result: Compare, details: { base: boolean; cand: boolean }): Compare {
  const hideHost = (value: unknown) => (value !== null && typeof value === "object" ? { ...value, host: null } : value);
  return {
    ...result,
    base: details.base ? result.base : { ...result.base, model_host: null },
    cand: details.cand ? result.cand : { ...result.cand, model_host: null },
    conditions: result.conditions.map((row) => row.key !== "model" ? row : {
      ...row,
      ...(details.base ? {} : { base: hideHost(row.base) }),
      ...(details.cand ? {} : { cand: hideHost(row.cand) }),
    }),
  };
}

export function registerCompareRoutes(app: FastifyInstance, deps: { engine: EngineClient }): void {
  const { engine } = deps;
  const read = { preHandler: requirePermission("evaluation:read") };

  async function load(user: AuthUser, query: CompareQuery): Promise<{ base?: Status; cand?: Status }> {
    const ids = sides(query);
    const statuses = new Map<string, Status>();
    for (const id of new Set([ids.base, ids.cand])) {
      if (!id) continue;
      const status = await engine.get("/ethics/evaluations/{evaluation_id}/status", { path: { evaluation_id: id } });
      if (!visible(user, status)) throw new AppError(404, "not_found", "evaluation not found");
      statuses.set(id, status);
    }
    const base = ids.base ? statuses.get(ids.base) : undefined;
    const cand = ids.cand ? statuses.get(ids.cand) : undefined;
    return { ...(base && { base }), ...(cand && { cand }) };
  }

  app.get("/api/compare", read, async (request) => {
    const user = currentUser(request);
    const query = pickQuery(request.query, COMPARE_QUERY);
    const { base, cand } = await load(user, query);
    const result = await engine.get("/ethics/compare", { query });
    const shown = compareFor(result, { base: Boolean(base && canSeeDetails(user, base)), cand: Boolean(cand && canSeeDetails(user, cand)) });
    return { ...shown, outputs: outputsFor(user, [base, cand].filter((run): run is Status => run !== undefined)) };
  });

  app.get("/api/compare/item", read, async (request) => {
    const user = currentUser(request);
    const query = pickQuery(request.query, ITEM_QUERY);
    const runs = await load(user, query);
    if (!query.key || !runs.base || !runs.cand) throw new AppError(400, "bad_request", "key와 base·cand(또는 run)가 필요함");
    const outputs = outputsFor(user, [runs.base, runs.cand]);
    if (outputs === "none") {
      throw new AppError(403, "forbidden", "문항 출력은 비교한 평가의 요청자 본인과 권한 사용자만 볼 수 있음");
    }
    const item = await engine.get("/ethics/compare/item", { query: { ...query, key: query.key } });
    if (!allows(outputs, item.task)) {
      throw new AppError(403, "forbidden", "KETI Task 1 문항 출력은 내부 권한 사용자만 볼 수 있음");
    }
    return item;
  });
}
