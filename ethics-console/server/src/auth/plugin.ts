// 인증은 기본으로 요구한다. 로그인 전에 열어야 하는 경로만 route config에 public: true를 둔다
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from "fastify";
import { AppError } from "../errors.ts";
import { can, type AuthUser, type Permission } from "./roles.ts";
import { verifyToken } from "./session.ts";
import type { UserDirectory } from "./users.ts";

declare module "fastify" {
  interface FastifyRequest {
    user: AuthUser | null;
  }
  interface FastifyContextConfig {
    public?: boolean;
  }
}

export function registerAuth(app: FastifyInstance, options: { secret: string; users: UserDirectory }): void {
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (request: FastifyRequest) => {
    const header = request.headers.authorization;
    const token = header ? /^Bearer\s+(\S+)$/i.exec(header)?.[1] : undefined;
    const userId = token ? verifyToken(options.secret, token) : null;
    const user = userId ? options.users.get(userId) : undefined;
    if (user) {
      request.user = user;
      return;
    }
    // public 경로는 만료된 토큰이 붙어 와도 로그인 전 상태로 처리한다
    if (request.routeOptions.config?.public) return;
    throw new AppError(401, "unauthorized", header ? "로그인 정보가 없거나 만료됨" : "로그인 필요");
  });
}

export function currentUser(request: FastifyRequest): AuthUser {
  if (!request.user) throw new AppError(401, "unauthorized", "로그인 필요");
  return request.user;
}

export function requirePermission(permission: Permission): preHandlerAsyncHookHandler {
  return async (request: FastifyRequest, _reply: FastifyReply) => {
    if (!can(currentUser(request), permission)) {
      throw new AppError(403, "forbidden", `권한 없음: ${permission}`);
    }
  };
}
