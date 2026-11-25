// 평가 엔진 /ethics 호출. 경로·입력·응답 타입은 ethics-api.ts(엔진 openapi.ethics.json에서 생성)를 따른다
//
// - 모든 호출에 X-Ethics-Service-Token, 사용자 요청이면 X-Ethics-Actor를 붙인다
// - 조회(GET)만 연결 실패·시간 초과·502/503/504에서 재시도한다. POST는 중복 실행을 막기 위해 재시도하지 않는다
// - 엔진의 4xx 판단(검증 실패·없음·충돌)은 상태와 detail을 그대로 넘긴다. 규칙은 엔진에만 둔다
import type { FastifyBaseLogger } from "fastify";
import { AppError, codeForStatus } from "../errors.ts";
import type { paths } from "./ethics-api.ts";

export const TOKEN_HEADER = "X-Ethics-Service-Token";
export const ACTOR_HEADER = "X-Ethics-Actor";

type Method = "get" | "post" | "delete";
type Operation<P extends keyof paths, M extends Method> = NonNullable<paths[P][M]>;
export type EnginePath<M extends Method> = {
  [P in keyof paths]: [NonNullable<paths[P][M]>] extends [never] ? never : P;
}[keyof paths];

type Params<O> = O extends { parameters: infer X } ? X : {};
type PathParams<O> = Params<O> extends { path: infer X } ? X : never;
type QueryParams<O> = Params<O> extends { query?: infer X } ? Exclude<X, undefined> : never;
type RequestContent<O> = O extends { requestBody?: { content: infer C } } ? C : never;
type JsonBody<O> = RequestContent<O> extends { "application/json": infer B } ? B : never;
type JsonOf<R> = R extends { content: { "application/json": infer J } } ? J : undefined;
export type EngineResult<O> = O extends { responses: infer R }
  ? { [S in keyof R]: S extends 200 | 201 | 202 | 204 ? JsonOf<R[S]> : never }[keyof R]
  : unknown;
/** 화면용 API가 엔진 입력·응답 타입을 그대로 쓰도록 꺼내 둔 별칭 */
export type EngineGetQuery<P extends EnginePath<"get">> = QueryParams<Operation<P, "get">>;
export type EngineGetResult<P extends EnginePath<"get">> = EngineResult<Operation<P, "get">>;
export type EnginePostBody<P extends EnginePath<"post">> = JsonBody<Operation<P, "post">>;

interface CallOptions {
  /** Node.js가 확인한 사용자 ID. 엔진이 요청자·제출자·검토자로 기록한다 */
  actor?: string | null;
  timeoutMs?: number;
  /** GET 재시도 횟수(설정값 대신) */
  retries?: number;
  signal?: AbortSignal;
}

export type RequestOptions<O> = CallOptions
  & ([PathParams<O>] extends [never] ? { path?: undefined } : { path: PathParams<O> })
  & ([QueryParams<O>] extends [never] ? { query?: undefined } : { query?: QueryParams<O> })
  & ([JsonBody<O>] extends [never] ? { body?: undefined } : { body: JsonBody<O> });

type Args<O> = {} extends RequestOptions<O> ? [options?: RequestOptions<O>] : [options: RequestOptions<O>];

interface RawRequest extends CallOptions {
  path?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: unknown;
}

export interface EngineClientOptions {
  baseUrl: string;
  serviceToken?: string | undefined;
  timeoutMs: number;
  getRetries: number;
  retryDelayMs?: number;
  log?: FastifyBaseLogger;
  fetch?: typeof fetch;
}

export class EngineError extends AppError {
  /** 엔진이 돌려준 HTTP 상태. 연결 실패·시간 초과면 undefined */
  readonly engineStatus: number | undefined;

  constructor(statusCode: number, code: string, message: string, engineStatus?: number, details?: unknown) {
    super(statusCode, code, message, details);
    this.name = "EngineError";
    this.engineStatus = engineStatus;
  }
}

export interface Download {
  bytes: Buffer;
  contentType: string;
  contentDisposition: string | null;
}

const RETRY_STATUS = new Set([502, 503, 504]);

export class EngineClient {
  readonly baseUrl: string;
  readonly #options: EngineClientOptions;
  readonly #fetch: typeof fetch;

  constructor(options: EngineClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
  }

  get<P extends EnginePath<"get">>(path: P, ...args: Args<Operation<P, "get">>): Promise<EngineResult<Operation<P, "get">>> {
    return this.request("GET", path, args[0] as RawRequest | undefined) as Promise<EngineResult<Operation<P, "get">>>;
  }

  post<P extends EnginePath<"post">>(path: P, ...args: Args<Operation<P, "post">>): Promise<EngineResult<Operation<P, "post">>> {
    return this.request("POST", path, args[0] as RawRequest | undefined) as Promise<EngineResult<Operation<P, "post">>>;
  }

  delete<P extends EnginePath<"delete">>(path: P, ...args: Args<Operation<P, "delete">>): Promise<void> {
    return this.request("DELETE", path, args[0] as RawRequest | undefined) as Promise<void>;
  }

  async request(method: "GET" | "POST" | "DELETE", template: string, options: RawRequest = {}): Promise<unknown> {
    return readResponse(await this.#exchange(method, template, options));
  }

  async download<P extends EnginePath<"get">>(path: P, ...args: Args<Operation<P, "get">>): Promise<Download> {
    const response = await this.#exchange("GET", path, args[0] as RawRequest | undefined);
    await throwIfFailed(response);
    return {
      bytes: Buffer.from(await response.arrayBuffer()),
      contentType: response.headers.get("content-type") ?? "application/octet-stream",
      contentDisposition: response.headers.get("content-disposition"),
    };
  }

  async #exchange(method: "GET" | "POST" | "DELETE", template: string, options: RawRequest = {}): Promise<Response> {
    const url = this.#url(template, options);
    const retries = method === "GET" ? options.retries ?? this.#options.getRetries : 0;
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.#send(method, url, options);
      } catch (error) {
        const failure = toTransportError(error);
        if (attempt < retries && !options.signal?.aborted) {
          await this.#backoff(method, template, attempt, failure.code);
          continue;
        }
        throw failure;
      }
      if (RETRY_STATUS.has(response.status) && attempt < retries) {
        await response.body?.cancel();
        await this.#backoff(method, template, attempt, `status ${response.status}`);
        continue;
      }
      return response;
    }
  }

  #url(template: string, options: RawRequest): URL {
    const path = template.replace(/\{([^}]+)\}/g, (_, name: string) => {
      const value = options.path?.[name];
      if (value === undefined || value === null || value === "") {
        throw new AppError(400, "bad_request", `missing path parameter: ${name}`);
      }
      return encodeURIComponent(String(value));
    });
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item !== undefined && item !== null) url.searchParams.append(key, String(item));
      }
    }
    return url;
  }

  async #send(method: string, url: URL, options: RawRequest): Promise<Response> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.#options.serviceToken) headers[TOKEN_HEADER] = this.#options.serviceToken;
    if (options.actor) headers[ACTOR_HEADER] = options.actor;
    let body: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    const timeout = AbortSignal.timeout(options.timeoutMs ?? this.#options.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    // 응답 본문을 다 읽을 때까지 같은 signal이 시간 제한을 건다
    const response = await this.#fetch(url, { method, headers, body, signal });
    const buffered = await response.arrayBuffer();
    return new Response(buffered.byteLength > 0 ? buffered : null, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  async #backoff(method: string, template: string, attempt: number, reason: string): Promise<void> {
    this.#options.log?.warn({ method, path: template, attempt: attempt + 1, reason }, "engine request retry");
    const delay = (this.#options.retryDelayMs ?? 200) * (attempt + 1);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

function toTransportError(error: unknown): EngineError {
  if (error instanceof EngineError) return error;
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError") return new EngineError(504, "engine_timeout", "평가 엔진 응답 시간 초과");
  if (name === "AbortError") return new EngineError(503, "engine_aborted", "평가 엔진 호출이 취소됨");
  return new EngineError(503, "engine_unavailable", "평가 엔진에 연결할 수 없음");
}

async function readResponse(response: Response): Promise<unknown> {
  const data = parseBody(await response.text(), response.ok, response.status);
  if (response.ok) return data;
  throw engineFailure(response.status, data);
}

async function throwIfFailed(response: Response): Promise<void> {
  if (!response.ok) throw engineFailure(response.status, parseBody(await response.text(), false, response.status));
}

function parseBody(text: string, ok: boolean, status: number): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    if (ok) throw new EngineError(502, "engine_bad_response", "평가 엔진 응답이 JSON이 아님", status);
    return text;
  }
}

function engineFailure(status: number, data: unknown): EngineError {
  const detail = data !== null && typeof data === "object" && "detail" in data ? (data as { detail: unknown }).detail : data;
  if (status === 401 || status === 403) {
    return new EngineError(502, "engine_auth_failed", "평가 엔진 서비스 인증 실패 (ETHICS_SERVICE_TOKEN 확인)", status);
  }
  if (status >= 500) {
    return new EngineError(502, "engine_error", "평가 엔진 오류", status);
  }
  const message = typeof detail === "string" ? detail : `평가 엔진이 요청을 거부함 (${status})`;
  return new EngineError(status, codeForStatus(status), message, status, detail);
}
