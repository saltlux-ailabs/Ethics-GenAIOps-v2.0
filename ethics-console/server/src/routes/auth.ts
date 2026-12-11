// 로그인. AUTH_MODE=dev는 개발용 사용자를 골라(비밀번호 없음), luxia는 LUXIA 로그인 토큰 쿠키를 확인해 우리 세션 토큰을 받는다.
// 모드에 맞지 않는 로그인 경로는 등록하지 않는다
import type { FastifyInstance } from "fastify";
import type { LuxiaIdentity } from "../auth/luxia.ts";
import { currentUser } from "../auth/plugin.ts";
import { permissionsOf, type AuthUser } from "../auth/roles.ts";
import { issueToken } from "../auth/session.ts";
import type { UserDirectory } from "../auth/users.ts";
import type { AuthConfig } from "../config.ts";
import { AppError } from "../errors.ts";

function view(user: AuthUser) {
  return { id: user.id, name: user.name, roles: user.roles };
}

export function registerAuthRoutes(app: FastifyInstance, deps: { users: UserDirectory; auth: AuthConfig; identity?: LuxiaIdentity }): void {
  const { auth, users } = deps;
  const signIn = (user: AuthUser) => ({ ...issueToken(auth.sessionSecret, user.id, auth.sessionTtlMinutes), user: view(user) });

  app.get("/api/auth/mode", { config: { public: true } }, async () => ({
    mode: auth.mode,
    loginUrl: auth.mode === "luxia" ? auth.luxia.loginUrl ?? null : null,
  }));

  if (auth.mode === "dev") {
    app.get("/api/auth/dev-users", { config: { public: true } }, async () => users.list().map(view));

    app.post<{ Body: { userId: string } }>("/api/auth/dev-login", {
      config: { public: true },
      schema: {
        body: {
          type: "object",
          required: ["userId"],
          additionalProperties: false,
          properties: { userId: { type: "string", minLength: 1, maxLength: 128 } },
        },
      },
    }, async (request) => {
      const user = users.get(request.body.userId);
      if (!user) throw new AppError(400, "bad_request", "개발용 사용자 목록에 없는 ID");
      request.log.info({ userId: user.id }, "dev login");
      return signIn(user);
    });
  } else {
    const { identity } = deps;
    app.post("/api/auth/luxia-login", { config: { public: true } }, async (request) => {
      if (!identity) throw new AppError(500, "internal_error", "LUXIA 확인이 설정되지 않음");
      const userId = await identity.userOf(request.headers.cookie);
      const user = users.get(userId);
      if (!user) {
        request.log.warn({ userId }, "luxia login refused: not in users file");
        throw new AppError(403, "forbidden", "이 서비스를 쓸 수 있는 계정이 아님");
      }
      request.log.info({ userId }, "luxia login");
      return signIn(user);
    });
  }

  app.get("/api/me", async (request) => {
    const user = currentUser(request);
    return { ...view(user), permissions: permissionsOf(user) };
  });
}
