// 콘솔 서버(/api) 호출. 오류는 서버의 { error: { code, message, requestId, details } } 형식을 ApiError로 바꾼다
const TOKEN_KEY = "ethics-console.token";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | undefined;
  readonly details: unknown;

  constructor(status: number, code: string, message: string, requestId?: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
  }
}

// 개발용 임시 인증 토큰. 탭을 닫으면 지운다. 저장소를 못 쓰는 환경에서는 메모리에만 둔다
let memoryToken: string | null = null;

export function getToken(): string | null {
  try {
    return sessionStorage.getItem(TOKEN_KEY) ?? memoryToken;
  } catch {
    return memoryToken;
  }
}

export function setToken(token: string | null): void {
  memoryToken = token;
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    // 저장소 사용 불가: 메모리 값만 쓴다
  }
}

let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorized = handler;
}

async function send(path: string, init: { method?: string; body?: unknown }, accept: string): Promise<Response> {
  const headers: Record<string, string> = { accept };
  const token = getToken();
  if (token) headers.authorization = `Bearer ${token}`;
  let body: string | undefined;
  if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  try {
    return await fetch(path, { method: init.method ?? "GET", headers, body });
  } catch {
    throw new ApiError(0, "network_error", "콘솔 서버에 연결할 수 없습니다");
  }
}

function failure(response: Response, data: unknown): ApiError {
  const error = (data as { error?: { code?: string; message?: string; requestId?: string; details?: unknown } } | null)?.error;
  if (response.status === 401 && onUnauthorized) onUnauthorized();
  return new ApiError(response.status, error?.code ?? "request_error", error?.message ?? `요청 실패 (${response.status})`,
    error?.requestId, error?.details);
}

export async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const response = await send(path, init, "application/json");
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (response.ok) return data as T;
  throw failure(response, data);
}

/** 파일 내려받기. Bearer 헤더가 필요해 링크 대신 fetch로 받는다. 이름은 Content-Disposition에서 읽는다 */
export async function download(path: string): Promise<{ blob: Blob; filename: string | null }> {
  const response = await send(path, {}, "*/*");
  if (!response.ok) {
    const text = await response.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    throw failure(response, data);
  }
  const named = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "");
  return { blob: await response.blob(), filename: named?.[1] ?? null };
}
