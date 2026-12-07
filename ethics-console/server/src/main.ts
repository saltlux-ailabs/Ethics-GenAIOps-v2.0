// 실행: npm start (.env를 읽는다). Node 24가 TypeScript를 그대로 실행한다
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.ts";
import { loadUserDirectory } from "./auth/users.ts";
import { ConfigError, loadConfig } from "./config.ts";

let app: FastifyInstance;
try {
  const config = loadConfig();
  const defaultRoles = config.auth.mode === "luxia" ? config.auth.defaultRoles : [];
  const users = await loadUserDirectory(config.auth.usersFile, defaultRoles);
  app = buildApp({ config, users });
  if (!config.engine.serviceToken) {
    app.log.warn("ETHICS_SERVICE_TOKEN is not set: engine calls carry no service token (development only)");
  }
  if (config.modelUrlAllowlist.length === 0) {
    app.log.warn("MODEL_URL_ALLOWLIST is not set: evaluations may target any model URL (development only)");
  }
  if (config.auth.sessionSecretGenerated) {
    app.log.warn("SESSION_SECRET is not set: using a temporary secret, logins end when the server restarts");
  }
  app.log.info({
    authMode: config.auth.mode,
    engine: config.engine.url,
    mongo: config.mongo.uri ? "configured" : "not_configured",
    users: users.list().length,
    ...(config.auth.mode === "luxia" ? { luxiaDefaultRoles: defaultRoles } : {}),
  }, "starting ethics-console server");
  await app.listen({ host: config.host, port: config.port });
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(["ethics-console server: invalid configuration", ...error.problems.map((p) => `  - ${p}`)].join("\n"));
    process.exit(1);
  }
  throw error;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    app.log.info({ signal }, "shutting down");
    void app.close().then(() => process.exit(0));
  });
}
