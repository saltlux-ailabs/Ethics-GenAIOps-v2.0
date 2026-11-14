// 임시 인증(서버 AUTH_MODE=dev): 개발용 사용자를 골라 토큰을 받는다. LUXIA 로그인 연동 때 이 파일만 바꾼다
import { useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, getToken, setToken, setUnauthorizedHandler } from "../api/client.ts";
import { useMe } from "../api/hooks.ts";
import type { Me, UserView } from "../api/types.ts";

interface Session {
  me: Me | undefined;
  loading: boolean;
  login(userId: string): Promise<void>;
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

  const login = useCallback(async (userId: string) => {
    const result = await api<{ token: string; user: UserView }>("/api/auth/dev-login", { method: "POST", body: { userId } });
    client.clear();
    setToken(result.token);
    setHasToken(true);
  }, [client]);

  const value = useMemo<Session>(() => ({
    me: hasToken ? me.data : undefined,
    loading: hasToken && me.isPending,
    login,
    logout,
    can: (permission) => Boolean(me.data?.permissions.includes(permission)),
  }), [hasToken, me.data, me.isPending, login, logout]);

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error("SessionProvider is missing");
  return session;
}
