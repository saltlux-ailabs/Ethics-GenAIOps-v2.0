// Fastify 앱 조립. 테스트는 engine·db·users를 바꿔 넣고 inject로 부른다
import { readFileSync } from "node:fs";
import multipart from "@fastify/multipart";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { registerAuth } from "./auth/plugin.ts";
import type { UserDirectory } from "./auth/users.ts";
import type { Config } from "./config.ts";
import { createDatabase, type Database } from "./db.ts";
import { EngineClient } from "./engine/client.ts";
import { registerErrorHandling } from "./errors.ts";
import { registerAuthRoutes } from "./routes/auth.ts";
import { registerDataOpsRoutes } from "./routes/dataops.ts";
import { registerEvaluationRoutes } from "./routes/evaluations.ts";
import { registerHealthRoutes } from "./routes/health.ts";
import { registerLeaderboardRoutes } from "./routes/leaderboard.ts";
import { registerRegistryRoutes } from "./routes/registry.ts";
import { registerResultRoutes } from "./routes/results.ts";

const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

export interface AppDeps {
  config: Config;
  users: UserDirectory;
  engine?: EngineClient;
  /** 생략하면 설정으로 만든다. null이면 DB 없이 */
  db?: Database | null;
  logger?: FastifyServerOptions["logger"];
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const { config } = deps;
  const app: FastifyInstance = Fastify({
    logger: deps.logger ?? { level: config.logLevel },
    bodyLimit: 1_048_576,
  });
  const engine = deps.engine ?? new EngineClient({
    baseUrl: config.engine.url,
    serviceToken: config.engine.serviceToken,
    timeoutMs: config.engine.timeoutMs,
    getRetries: config.engine.getRetries,
    log: app.log,
  });
  const db = deps.db === undefined ? createDatabase(config) : deps.db;

  app.addHook("onSend", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });
  if (db) {
    app.addHook("onClose", async () => {
      await db.close();
    });
  }

  // 파일 크기·개수 상한은 라우트에서 readUpload가 건다(@fastify/multipart는 bodyLimit을 적용하지 않음)
  app.register(multipart, { limits: { fileSize: config.uploads.fileMaxBytes, files: 1 } });
  registerErrorHandling(app);
  registerAuth(app, { secret: config.auth.sessionSecret, users: deps.users });
  registerHealthRoutes(app, { engine, db, healthTimeoutMs: config.engine.healthTimeoutMs, version: VERSION });
  registerAuthRoutes(app, { users: deps.users, secret: config.auth.sessionSecret, ttlMinutes: config.auth.sessionTtlMinutes });
  registerRegistryRoutes(app, { engine });
  registerLeaderboardRoutes(app, { engine });
  registerEvaluationRoutes(app, { engine, config });
  registerDataOpsRoutes(app, { engine, config });
  registerResultRoutes(app, { engine, config });
  return app;
}
