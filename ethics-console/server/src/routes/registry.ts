// 레지스트리·모듈 상태 (N-4 첫 경로). 엔진 응답을 그대로 전달한다
import type { FastifyInstance } from "fastify";
import { requirePermission } from "../auth/plugin.ts";
import type { EngineClient } from "../engine/client.ts";

export function registerRegistryRoutes(app: FastifyInstance, deps: { engine: EngineClient }): void {
  app.get("/api/modules", { preHandler: requirePermission("registry:read") }, async () => deps.engine.get("/ethics/modules"));
}
