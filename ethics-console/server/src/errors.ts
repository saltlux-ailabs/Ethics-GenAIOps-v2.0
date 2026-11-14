// 모든 오류 응답을 { error: { code, message, requestId, details? } } 하나로 맞춘다
import type { FastifyError, FastifyInstance, FastifyRequest } from "fastify";

export interface ErrorBody {
  error: {
    code: string;
    message: string;
    requestId: string;
    details?: unknown;
  };
}

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

const CODE_BY_STATUS: Record<number, string> = {
  400: "bad_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  405: "method_not_allowed",
  406: "not_acceptable",
  409: "conflict",
  413: "payload_too_large",
  415: "unsupported_media_type",
  422: "validation_error",
  429: "too_many_requests",
};

export function codeForStatus(status: number): string {
  return CODE_BY_STATUS[status] ?? (status >= 500 ? "internal_error" : "request_error");
}

export function errorBody(request: FastifyRequest, code: string, message: string, details?: unknown): ErrorBody {
  const error: ErrorBody["error"] = { code, message, requestId: request.id };
  if (details !== undefined) error.details = details;
  return { error };
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError | AppError, request, reply) => {
    if (error instanceof AppError) {
      if (error.statusCode >= 500) request.log.error({ err: error }, "request failed");
      return reply.status(error.statusCode).send(errorBody(request, error.code, error.message, error.details));
    }
    if (error.validation) {
      return reply.status(400).send(errorBody(request, "validation_error", error.message, error.validation));
    }
    const status = typeof error.statusCode === "number" && error.statusCode >= 400 && error.statusCode < 500
      ? error.statusCode
      : 500;
    if (status >= 500) {
      request.log.error({ err: error }, "request failed");
      return reply.status(500).send(errorBody(request, "internal_error", "서버 내부 오류"));
    }
    return reply.status(status).send(errorBody(request, codeForStatus(status), error.message,
      error.code ? { fastifyCode: error.code } : undefined));
  });

  app.setNotFoundHandler((request, reply) => {
    reply.status(404).send(errorBody(request, "not_found", `${request.method} ${request.url} not found`));
  });
}
