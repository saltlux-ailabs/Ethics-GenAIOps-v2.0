import { Link, useLocation, useNavigate, useResolvedPath, type LinkProps } from "react-router";
import { evaluationRunsPath } from "../lib/evaluationRuns.ts";

export const CONSOLE_NAVIGATION = { fromConsolePage: true };

export function PageLink(props: LinkProps) {
  const location = useLocation();
  const destination = useResolvedPath(props.to);
  const samePage = destination.pathname === location.pathname;
  return <Link {...props} replace={props.replace ?? samePage}
    state={samePage || props.replace ? location.state : CONSOLE_NAVIGATION} />;
}

function directEntryParent(pathname: string, search: string): string | undefined {
  if (pathname === "/history/model") {
    const tab = new URLSearchParams(search).get("tab");
    return tab === "text" || tab === "vlm" || tab === "ku" ? `/leaderboard?tab=${tab}` : "/leaderboard";
  }
  if (pathname.startsWith("/history/")) return "/history";
  if (pathname.startsWith("/report/")) {
    const runIds = new URLSearchParams(search).getAll("run").filter(Boolean);
    return runIds.length ? evaluationRunsPath(runIds) : `/history/${pathname.slice("/report/".length)}`;
  }
  return undefined;
}

export function PageBack() {
  const location = useLocation();
  const navigate = useNavigate();
  const parent = directEntryParent(location.pathname, location.search);
  const label = <><span className="page-back-arrow" aria-hidden="true">←</span>이전 페이지로 이동</>;

  if (location.state?.fromConsolePage === true) {
    return <button type="button" className="page-back" onClick={() => navigate(-1)}>{label}</button>;
  }
  return parent ? <Link className="page-back" to={parent} replace>{label}</Link> : null;
}
