// 레지스트리·모듈 상태. 엔진 응답을 그대로 전달한다
import type { FastifyInstance } from "fastify";
import { currentUser, requirePermission } from "../auth/plugin.ts";
import { can } from "../auth/roles.ts";
import type { EngineClient, EngineGetQuery } from "../engine/client.ts";
import { AppError } from "../errors.ts";
import { flag, pickQuery } from "./query.ts";

export function registerRegistryRoutes(app: FastifyInstance, deps: { engine: EngineClient }): void {
  app.get("/api/modules", { preHandler: requirePermission("registry:read") }, async () => deps.engine.get("/ethics/modules"));

  app.get("/api/benchmarks", { preHandler: requirePermission("registry:read") }, async (request) => {
    const includeHidden = flag((request.query as Record<string, unknown>).include_hidden);
    if (includeHidden && !can(currentUser(request), "registry:hidden")) {
      throw new AppError(403, "forbidden", "권한 없음: registry:hidden");
    }
    const query: EngineGetQuery<"/ethics/benchmarks"> = { ...pickQuery(request.query, ["modality"] as const) };
    if (includeHidden) query.include_hidden = true;
    return deps.engine.get("/ethics/benchmarks", { query });
  });
}
