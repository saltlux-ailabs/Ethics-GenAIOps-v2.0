// LUXIA 로그인 확인(AUTH_MODE=luxia). 브라우저가 가져온 LUXIA 토큰으로 사용자 정보 API를 한 번 불러 누구인지 확인한다.
// LUXIA 토큰은 확인에만 쓰고 저장·기록하지 않는다(캐시 키는 SHA-256). 세션 중에도 요청마다 쿠키가 같은 사용자의 것인지 LuxiaIdentity로 본다
import { createHash } from "node:crypto";
import type { LuxiaAuthConfig } from "../config.ts";
import { AppError } from "../errors.ts";
import { USER_ID } from "./users.ts";

export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0 || part.slice(0, index).trim() !== name) continue;
    const value = part.slice(index + 1).trim();
    try {
      return decodeURIComponent(value) || undefined;
    } catch {
      return value || undefined;
    }
  }
  return undefined;
}

const loginRequired = () => new AppError(401, "luxia_login_required", "LUXIA 로그인이 없거나 만료됨");
const badResponse = (message: string) => new AppError(502, "luxia_bad_response", message);

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * 사용자 정보 응답에서 사용자 ID를 꺼낸다. 로그인 응답과 같은 { res, msg, data: {...} } 형식으로 가정하고, data가 없으면 본문을 바로 본다.
 * 이메일은 대소문자를 구분하지 않으므로 소문자로 맞춘다
 */
export function parseLuxiaUserId(body: unknown, idField: string): string {
  const outer = record(body);
  if (typeof outer?.res === "string" && outer.res !== "ok") throw loginRequired();
  const raw = (record(outer?.data) ?? outer)?.[idField];
  const id = typeof raw === "string" ? raw.trim() : "";
  const normalized = idField === "email" ? id.toLowerCase() : id;
  if (!USER_ID.test(normalized)) throw badResponse(`LUXIA 사용자 정보에 ${idField}가 없거나 형식이 다름`);
  return normalized;
}

export async function fetchLuxiaUserId(config: LuxiaAuthConfig, token: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(config.myinfoUrl, {
      headers: { accept: "application/json", [config.tokenHeader]: config.tokenScheme ? `${config.tokenScheme} ${token}` : token },
      redirect: "error",
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch {
    throw new AppError(502, "luxia_unavailable", "LUXIA 로그인 확인 서버에 연결하지 못함");
  }
  if (response.status === 401 || response.status === 403) throw loginRequired();
  if (!response.ok) throw new AppError(502, "luxia_unavailable", `LUXIA 로그인 확인 실패 (${response.status})`);
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw badResponse("LUXIA 사용자 정보 응답을 읽지 못함");
  }
  return parseLuxiaUserId(body, config.userIdField);
}

const MAX_ENTRIES = 1000;

/** 쿠키의 LUXIA 토큰이 누구 것인지 알려 준다. 같은 토큰은 recheckMinutes 동안 LUXIA에 다시 묻지 않는다 */
export class LuxiaIdentity {
  private readonly entries = new Map<string, { userId: string; checkedAt: number }>();
  private readonly inFlight = new Map<string, Promise<string>>();
  private readonly config: LuxiaAuthConfig;
  private readonly now: () => number;
  private readonly lookup: (token: string) => Promise<string>;

  constructor(config: LuxiaAuthConfig, options: { now?: () => number; lookup?: (token: string) => Promise<string> } = {}) {
    this.config = config;
    this.now = options.now ?? Date.now;
    this.lookup = options.lookup ?? ((token) => fetchLuxiaUserId(config, token));
  }

  async userOf(cookieHeader: string | undefined): Promise<string> {
    const token = readCookie(cookieHeader, this.config.tokenCookie);
    if (!token) throw loginRequired();
    const key = createHash("sha256").update(token).digest("hex");
    const entry = this.entries.get(key);
    const ttl = this.config.recheckMinutes * 60_000;
    if (entry && (this.config.recheckMinutes === 0 || this.now() - entry.checkedAt < ttl)) return entry.userId;
    let pending = this.inFlight.get(key);
    if (!pending) {
      pending = this.ask(key, token).finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, pending);
    }
    return pending;
  }

  private async ask(key: string, token: string): Promise<string> {
    try {
      const userId = await this.lookup(token);
      this.entries.delete(key);
      this.entries.set(key, { userId, checkedAt: this.now() });
      if (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
      return userId;
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      if (error.code === "luxia_login_required") {
        this.entries.delete(key);
        throw error;
      }
      // LUXIA 장애: 이미 확인한 토큰은 예전 답을 한 간격 더 쓴다. 요청마다 다시 물으면 장애 동안 요청이 시간 초과만큼 늦어진다
      const stale = this.entries.get(key);
      if (error.statusCode !== 502 || !stale) throw error;
      stale.checkedAt = this.now();
      return stale.userId;
    }
  }
}
