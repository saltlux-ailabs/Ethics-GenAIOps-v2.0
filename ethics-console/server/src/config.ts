// 환경변수를 한 번 읽어 검증한다. 잘못된 값은 모아서 ConfigError 하나로 알린다
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type AuthMode = "dev";

export interface Config {
  host: string;
  port: number;
  logLevel: string;
  production: boolean;
  engine: {
    url: string;
    serviceToken: string | undefined;
    timeoutMs: number;
    getRetries: number;
    healthTimeoutMs: number;
    /** 파일 업로드 전달(DataOps)처럼 오래 걸리는 호출의 시간 제한 */
    uploadTimeoutMs: number;
    /** 결과 승인처럼 엔진이 요청 안에서 재채점하는 호출의 시간 제한 */
    reviewTimeoutMs: number;
  };
  uploads: {
    /** DataOps 데이터셋 파일 1개 상한 */
    fileMaxBytes: number;
    /** 결과 제출 JSON 본문 상한 */
    resultMaxBytes: number;
  };
  auth: {
    mode: AuthMode;
    sessionSecret: string;
    sessionSecretGenerated: boolean;
    sessionTtlMinutes: number;
    devUsersFile: string;
  };
  mongo: {
    uri: string | undefined;
    db: string;
  };
  /** 평가 대상 모델 주소 허용 목록(URL 접두). 비우면 제한 없음(개발용). mock://은 항상 허용 */
  modelUrlAllowlist: URL[];
}

export class ConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`invalid configuration: ${problems.join("; ")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

const SERVER_ROOT = fileURLToPath(new URL("..", import.meta.url));
const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace", "silent"];

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  const text = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value ? value : undefined;
  };
  const int = (name: string, fallback: number, min: number): number => {
    const raw = text(name);
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min) {
      problems.push(`${name} must be an integer >= ${min}`);
      return fallback;
    }
    return value;
  };

  const production = env.NODE_ENV === "production";

  const logLevel = text("LOG_LEVEL") ?? "info";
  if (!LOG_LEVELS.includes(logLevel)) problems.push(`LOG_LEVEL must be one of ${LOG_LEVELS.join(", ")}`);

  const engineUrl = (text("ENGINE_URL") ?? "http://127.0.0.1:8000").replace(/\/+$/, "");
  if (!URL.canParse(engineUrl)) problems.push("ENGINE_URL must be an absolute URL");
  const serviceToken = text("ETHICS_SERVICE_TOKEN");
  if (production && !serviceToken) problems.push("ETHICS_SERVICE_TOKEN is required when NODE_ENV=production");

  const mode = text("AUTH_MODE") ?? "dev";
  if (mode !== "dev") problems.push(`AUTH_MODE "${mode}" is not supported yet (dev only until LUXIA login is connected)`);
  if (production && mode === "dev") problems.push("AUTH_MODE=dev is not allowed when NODE_ENV=production");

  let sessionSecret = text("SESSION_SECRET");
  const sessionSecretGenerated = sessionSecret === undefined;
  if (sessionSecret === undefined) sessionSecret = randomBytes(32).toString("base64url");
  else if (sessionSecret.length < 32) problems.push("SESSION_SECRET must be at least 32 characters");

  const devUsersFile = text("DEV_USERS_FILE");

  const modelUrlAllowlist: URL[] = [];
  for (const entry of (text("MODEL_URL_ALLOWLIST") ?? "").split(",").map((v) => v.trim()).filter(Boolean)) {
    if (URL.canParse(entry)) modelUrlAllowlist.push(new URL(entry));
    else problems.push(`MODEL_URL_ALLOWLIST entry "${entry}" is not an absolute URL`);
  }

  const config: Config = {
    host: text("HOST") ?? "127.0.0.1",
    port: int("PORT", 4000, 0),
    logLevel,
    production,
    engine: {
      url: engineUrl,
      serviceToken,
      timeoutMs: int("ENGINE_TIMEOUT_MS", 15_000, 1),
      getRetries: int("ENGINE_GET_RETRIES", 2, 0),
      healthTimeoutMs: int("ENGINE_HEALTH_TIMEOUT_MS", 3_000, 1),
      uploadTimeoutMs: int("ENGINE_UPLOAD_TIMEOUT_MS", 300_000, 1),
      reviewTimeoutMs: int("ENGINE_REVIEW_TIMEOUT_MS", 600_000, 1),
    },
    uploads: {
      fileMaxBytes: int("UPLOAD_MAX_MB", 100, 1) * 1024 * 1024,
      resultMaxBytes: int("RESULT_MAX_MB", 20, 1) * 1024 * 1024,
    },
    auth: {
      mode: "dev",
      sessionSecret,
      sessionSecretGenerated,
      sessionTtlMinutes: int("SESSION_TTL_MINUTES", 720, 1),
      devUsersFile: devUsersFile ? resolve(devUsersFile) : resolve(SERVER_ROOT, "dev-users.json"),
    },
    mongo: {
      uri: text("MONGODB_URI"),
      db: text("MONGODB_DB") ?? "ethics_console",
    },
    modelUrlAllowlist,
  };

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
