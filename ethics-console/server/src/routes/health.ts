// 헬스체크. /api/health/live는 프로세스만, /api/health는 엔진·DB까지 확인한다(하나라도 실패하면 503)
import type { FastifyInstance } from "fastify";
import type { Database } from "../db.ts";
import { EngineError, type EngineClient } from "../engine/client.ts";

interface Check {
  status: "ok" | "error" | "not_configured";
  latencyMs?: number;
  code?: string;
  [key: string]: unknown;
}

export function registerHealthRoutes(app: FastifyInstance, deps: {
  engine: EngineClient;
  db: Database | null;
  healthTimeoutMs: number;
  version: string;
}): void {
  app.get("/api/health/live", { config: { public: true } }, async () => ({ status: "ok" }));

  app.get("/api/health", { config: { public: true } }, async (request, reply) => {
    const [engine, db] = await Promise.all([
      checkEngine(deps.engine, deps.healthTimeoutMs, request.log),
      checkDb(deps.db, request.log),
    ]);
    const ok = engine.status === "ok" && db.status !== "error";
    reply.status(ok ? 200 : 503);
    return {
      status: ok ? "ok" : "degraded",
      version: deps.version,
      checkedAt: new Date().toISOString(),
      engine,
      db,
    };
  });
}

// /ethics/modules는 가볍고 서비스 토큰 검사를 거치므로 연결과 토큰을 함께 확인한다
async function checkEngine(engine: EngineClient, timeoutMs: number, log: FastifyInstance["log"]): Promise<Check> {
  const started = performance.now();
  try {
    const modules = await engine.get("/ethics/modules", { timeoutMs, retries: 0 });
    return { status: "ok", latencyMs: elapsed(started), modules: modules.length };
  } catch (error) {
    const code = error instanceof EngineError ? error.code : "engine_error";
    log.warn({ code }, "engine health check failed");
    return { status: "error", latencyMs: elapsed(started), code };
  }
}

async function checkDb(db: Database | null, log: FastifyInstance["log"]): Promise<Check> {
  if (!db) return { status: "not_configured" };
  const started = performance.now();
  try {
    await db.ping();
    return { status: "ok", latencyMs: elapsed(started) };
  } catch (error) {
    // 오류 메시지에 접속 주소가 들어갈 수 있어 응답에는 종류만 남긴다
    log.warn({ err: error }, "database ping failed");
    return { status: "error", latencyMs: elapsed(started), code: error instanceof Error ? error.name : "db_error" };
  }
}

function elapsed(started: number): number {
  return Math.round(performance.now() - started);
}
