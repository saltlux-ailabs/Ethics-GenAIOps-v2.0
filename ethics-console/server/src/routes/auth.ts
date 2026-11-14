// 임시 인증(AUTH_MODE=dev): 개발용 사용자를 골라 토큰을 받는다. 비밀번호는 없다
import type { FastifyInstance } from "fastify";
import { currentUser } from "../auth/plugin.ts";
import { permissionsOf, type AuthUser } from "../auth/roles.ts";
import { issueToken } from "../auth/session.ts";
import type { UserDirectory } from "../auth/users.ts";
import { AppError } from "../errors.ts";

function view(user: AuthUser) {
  return { id: user.id, name: user.name, roles: user.roles };
}

export function registerAuthRoutes(app: FastifyInstance, deps: {
  users: UserDirectory;
  secret: string;
  ttlMinutes: number;
}): void {
  app.get("/api/auth/dev-users", { config: { public: true } }, async () => deps.users.list().map(view));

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
    const user = deps.users.get(request.body.userId);
    if (!user) throw new AppError(400, "bad_request", "개발용 사용자 목록에 없는 ID");
    request.log.info({ userId: user.id }, "dev login");
    return { ...issueToken(deps.secret, user.id, deps.ttlMinutes), user: view(user) };
  });

  app.get("/api/me", async (request) => {
    const user = currentUser(request);
    return { ...view(user), permissions: permissionsOf(user) };
  });
}
