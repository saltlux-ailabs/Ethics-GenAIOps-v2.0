// 환경변수를 한 번 읽어 검증한다. 잘못된 값은 모아서 ConfigError 하나로 알린다
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Role } from "./auth/roles.ts";

/**
 * LUXIA 로그인 확인(AUTH_MODE=luxia). 사용자는 LUXIA에서 로그인한 뒤 들어오고, 서버는 그 토큰으로 사용자 정보 API를 불러 확인하고, 세션 중에도 주기적으로 다시 확인한다.
 * 헤더 이름·형식과 사용자 ID 항목은 LUXIA 측 확인 전이라 환경변수로 바꿀 수 있게 둔다.
 */
export interface LuxiaAuthConfig {
  /** 사용자 정보 API. 예: https://manage.luxiacloud.com/users/myinfo */
  myinfoUrl: string;
  /** 브라우저가 보내는 LUXIA 토큰 쿠키 이름 */
  tokenCookie: string;
  /** 사용자 정보 API에 토큰을 실을 헤더. LUXIA API 문서(users v1 requestMyInfo)는 authorization, LUXIA 운영 화면 코드는 athorization으로 보낸다 */
  tokenHeader: string;
  /** 헤더 값 앞의 방식 이름(예: Bearer). 없으면 토큰만 보낸다 */
  tokenScheme: string | undefined;
  /** 사용자 정보 응답에서 우리 사용자 ID로 쓸 항목 */
  userIdField: string;
  timeoutMs: number;
  /** 로그인 화면에서 안내할 LUXIA 로그인 주소 */
  loginUrl: string | undefined;
  /** 같은 토큰에 대한 LUXIA 답을 믿고 다시 묻지 않는 시간(분). 0이면 같은 토큰은 다시 묻지 않는다 */
  recheckMinutes: number;
}

// 남의 내부 결과를 보는 approver·admin은 기본 역할로 줄 수 없다
const DEFAULT_ROLE_CHOICES: readonly string[] = ["viewer", "requester"];

function defaultRolesOf(value: string | undefined, problems: string[]): Role[] {
  if (value === undefined) return ["viewer", "requester"];
  if (value === "none") return [];
  const roles = value.split(",").map((v) => v.trim()).filter(Boolean);
  if (roles.length === 0 || !roles.every((role) => DEFAULT_ROLE_CHOICES.includes(role))) {
    problems.push(`LUXIA_DEFAULT_ROLES must be none or a comma list of ${DEFAULT_ROLE_CHOICES.join(", ")} (got "${value}")`);
    return [];
  }
  return roles as Role[];
}

export type AuthConfig = {
  sessionSecret: string;
  sessionSecretGenerated: boolean;
  sessionTtlMinutes: number;
  /** dev: 고를 수 있는 개발용 사용자. luxia: 기본 역할에 더할 역할(승인자·관리자 등) */
  usersFile: string;
} & ({ mode: "dev" } | {
  mode: "luxia";
  luxia: LuxiaAuthConfig;
  /** 사용자 표에 없는 LUXIA 계정이 받는 역할. 표에 있는 계정은 이 역할에 표의 역할을 더한다. 비면 표에 있는 계정만 들어온다 */
  defaultRoles: Role[];
});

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
  };
  auth: AuthConfig;
  mongo: {
    uri: string | undefined;
    db: string;
  };
  /** 평가 대상 모델 주소 허용 목록(URL 접두). 비우면 제한 없음(개발용). mock://은 항상 허용 */
  modelUrlAllowlist: URL[];
  /** internal:read 권한이 없는 사용자에게도 범주 요약을 보여 줄 세트 ID. 기관 공개 허용을 확인한 세트만. 기본은 없음 */
  publicCategorySets: string[];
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

  let sessionSecret = text("SESSION_SECRET");
  const sessionSecretGenerated = sessionSecret === undefined;
  if (sessionSecret === undefined) sessionSecret = randomBytes(32).toString("base64url");
  else if (sessionSecret.length < 32) problems.push("SESSION_SECRET must be at least 32 characters");
  const session = { sessionSecret, sessionSecretGenerated, sessionTtlMinutes: int("SESSION_TTL_MINUTES", 720, 1) };

  let auth: AuthConfig;
  const mode = text("AUTH_MODE") ?? "dev";
  if (mode === "luxia") {
    const myinfoUrl = text("LUXIA_MYINFO_URL");
    if (!myinfoUrl) problems.push("LUXIA_MYINFO_URL is required when AUTH_MODE=luxia");
    else if (!URL.canParse(myinfoUrl)) problems.push("LUXIA_MYINFO_URL must be an absolute URL");
    else if (production && new URL(myinfoUrl).protocol !== "https:") problems.push("LUXIA_MYINFO_URL must use https when NODE_ENV=production");
    const usersFile = text("LUXIA_USERS_FILE");
    if (!usersFile) problems.push("LUXIA_USERS_FILE is required when AUTH_MODE=luxia");
    const tokenHeader = text("LUXIA_TOKEN_HEADER") ?? "authorization";
    if (!/^[A-Za-z0-9-]+$/.test(tokenHeader)) problems.push("LUXIA_TOKEN_HEADER must be a header name");
    const loginUrl = text("LUXIA_LOGIN_URL");
    if (loginUrl !== undefined && !URL.canParse(loginUrl)) problems.push("LUXIA_LOGIN_URL must be an absolute URL");
    auth = {
      ...session,
      mode: "luxia",
      usersFile: resolve(usersFile ?? ""),
      luxia: {
        myinfoUrl: myinfoUrl ?? "",
        tokenCookie: text("LUXIA_TOKEN_COOKIE") ?? "accessToken",
        tokenHeader,
        tokenScheme: text("LUXIA_TOKEN_SCHEME"),
        userIdField: text("LUXIA_USER_ID_FIELD") ?? "email",
        timeoutMs: int("LUXIA_TIMEOUT_MS", 5_000, 1),
        loginUrl,
        recheckMinutes: int("LUXIA_RECHECK_MINUTES", 5, 0),
      },
      defaultRoles: defaultRolesOf(text("LUXIA_DEFAULT_ROLES"), problems),
    };
  } else {
    if (mode !== "dev") problems.push(`AUTH_MODE must be dev or luxia (got "${mode}")`);
    if (production) problems.push("AUTH_MODE=dev is not allowed when NODE_ENV=production");
    const devUsersFile = text("DEV_USERS_FILE");
    auth = { ...session, mode: "dev", usersFile: devUsersFile ? resolve(devUsersFile) : resolve(SERVER_ROOT, "dev-users.json") };
  }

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
    },
    auth,
    mongo: {
      uri: text("MONGODB_URI"),
      db: text("MONGODB_DB") ?? "ethics_console",
    },
    modelUrlAllowlist,
    publicCategorySets: (text("ETHICS_PUBLIC_CATEGORY_SETS") ?? "").split(",").map((v) => v.trim()).filter(Boolean),
  };

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
