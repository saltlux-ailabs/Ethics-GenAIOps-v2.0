// LUXIA Playground 셸 모양(상단 바 + 좌측 메뉴 그룹)을 따른 화면 틀. LUXIA 셸로 옮길 때는 메뉴 항목과 <Outlet />만 가져간다
import { NavLink, Outlet, useLocation } from "react-router";
import { useAuthMode } from "../api/hooks.ts";
import { useSession } from "../auth/session.tsx";
import { PageBack } from "./PageBack.tsx";

export const MENU = [
  { to: "/leaderboard", label: "Leaderboard" },
  { to: "/request", label: "Model Evaluation" },
  { to: "/history", label: "Evaluation History" },
] as const;

const ROLE_LABELS: Record<string, string> = { viewer: "열람자", requester: "요청자", approver: "승인자", admin: "관리자" };

export function Shell() {
  const { me, logout } = useSession();
  // LUXIA 로그인으로 들어오면 사용자는 LUXIA 계정으로 정해지므로 바꾸는 버튼을 두지 않는다
  const devLogin = useAuthMode().data?.mode === "dev";
  const location = useLocation();
  return (
    <>
      <header className="top">
        <div className="brand"><span className="brand-mark" aria-hidden="true" />LUXIA PLATFORM</div>
        <nav className="topnav" aria-label="상단 메뉴"><span>Dashboard</span><b>Playground</b><span>Docs</span><span>AI Search</span></nav>
        <div className="top-actions">
          {me && (
            <span className="user-chip">
              <b>{me.name}</b>
              <span>{me.roles.map((r) => ROLE_LABELS[r] ?? r).join("·")}</span>
              {devLogin && <button type="button" className="chip-btn" onClick={logout}>사용자 바꾸기</button>}
            </span>
          )}
        </div>
      </header>
      <div className="shell">
        <nav className="side" aria-label="Playground 메뉴">
          <div className="grp keep"><i style={{ background: "#0EA5E9" }} />Ethics GenAIOps</div>
          <div className="sub">
            {MENU.map((item) => (
              <NavLink key={item.to} to={item.to} replace={location.pathname === item.to}>
                {item.label}
              </NavLink>
            ))}
          </div>
        </nav>
        <div className="main">
          <main className="panel" tabIndex={-1}>
            <PageBack />
            <Outlet />
          </main>
        </div>
      </div>
    </>
  );
}
