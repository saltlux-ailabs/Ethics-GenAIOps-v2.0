// 로그인 상태. 서버 AUTH_MODE=dev는 개발용 사용자를 골라, luxia는 LUXIA 로그인 쿠키를 서버가 확인해 우리 세션 토큰을 받는다
import { useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, getToken, setToken, setUnauthorizedHandler } from "../api/client.ts";
import { useMe } from "../api/hooks.ts";
import type { Me, UserView } from "../api/types.ts";

interface Session {
  me: Me | undefined;
  loading: boolean;
  /** AUTH_MODE=dev: 개발용 사용자로 로그인 */
  login(userId: string): Promise<void>;
  /** AUTH_MODE=luxia: 브라우저의 LUXIA 로그인으로 들어온다 */
  luxiaLogin(): Promise<void>;
  logout(): void;
  can(permission: string): boolean;
}

const SessionContext = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const [hasToken, setHasToken] = useState(() => getToken() !== null);
  const me = useMe(hasToken);

  const logout = useCallback(() => {
    setToken(null);
    setHasToken(false);
    client.clear();
  }, [client]);

  useEffect(() => {
    setUnauthorizedHandler(logout);
    return () => setUnauthorizedHandler(null);
  }, [logout]);

  const start = useCallback(async (path: string, body?: unknown) => {
    const result = await api<{ token: string; user: UserView }>(path, { method: "POST", body });
    client.clear();
    setToken(result.token);
    setHasToken(true);
  }, [client]);

  const login = useCallback((userId: string) => start("/api/auth/dev-login", { userId }), [start]);
  const luxiaLogin = useCallback(() => start("/api/auth/luxia-login"), [start]);

  const value = useMemo<Session>(() => ({
    me: hasToken ? me.data : undefined,
    loading: hasToken && me.isPending,
    login,
    luxiaLogin,
    logout,
    can: (permission) => Boolean(me.data?.permissions.includes(permission)),
  }), [hasToken, me.data, me.isPending, login, luxiaLogin, logout]);

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error("SessionProvider is missing");
  return session;
}
