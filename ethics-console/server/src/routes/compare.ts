// 두 실행 비교 (Run Comparison): 조건표·판정·문항별 변화와 문항 하나의 두 출력
//
// 비교 규칙(짝짓기·판정·구간)은 엔진이 판단하고, 여기서는 누가 볼 수 있는지만 정한다.
// - 비교에 쓰는 평가는 모두 볼 수 있어야 한다(visible). 하나라도 못 보면 404
// - 모델 서버 주소(model_host, 조건표의 model 줄)는 그 평가의 요청자 본인과 internal:read 권한자만. 못 보는 쪽은 null
// - 문항 출력은 비교한 평가 모두에서 요청자 본인 또는 internal:read가 필요하다
// - KETI Task 1은 정답이 둘뿐이라 예측과 오답을 함께 보이면 정답이 드러난다. internal:read만 (Report.tsx와 같은 규칙)
// - 위 두 규칙의 결과를 outputs로 비교 결과에 실어 화면이 열 수 없는 문항에 버튼을 두지 않게 한다.
//   /api/compare/item이 같은 outputsFor·allows로 판단하므로 둘이 어긋나지 않는다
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

/** 비교에 쓰는 평가 ID. ?run= 이면 한 평가가 양쪽이다 */
function sides(query: CompareQuery): { base: string | undefined; cand: string | undefined } {
  return query.run ? { base: query.run, cand: query.run } : { base: query.base ?? undefined, cand: query.cand ?? undefined };
}

/** 이 사용자가 /api/compare/item으로 열 수 있는 문항 출력 */
export type Outputs = "all" | "except_task1" | "none";

export function outputsFor(user: AuthUser, runs: readonly Status[]): Outputs {
  if (!runs.every((run) => canSeeDetails(user, run))) return "none";
  return can(user, "internal:read") ? "all" : "except_task1";
}

/** task의 문항 출력을 열 수 있는가 */
export function allows(outputs: Outputs, task: string | null | undefined): boolean {
  return outputs === "all" || (outputs === "except_task1" && task !== "task1");
}

/** 모델 서버 주소를 가린 비교 결과. 가릴지는 쪽마다 정한다 */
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

  /** 비교 대상 평가의 상태. 볼 수 없는 평가가 하나라도 있으면 404 */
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
