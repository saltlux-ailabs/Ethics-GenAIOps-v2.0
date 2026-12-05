// 로그인. 서버 AUTH_MODE에 따라 개발용 사용자 고르기(dev, 비밀번호 없음) 또는 LUXIA 로그인 확인(luxia)
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { ApiError } from "../api/client.ts";
import { useAuthMode, useDevUsers } from "../api/hooks.ts";
import { useSession } from "../auth/session.tsx";
import { ErrorBox, Loading } from "../components/common.tsx";

const ROLE_LABELS: Record<string, string> = { viewer: "열람자", requester: "요청자", approver: "승인자", admin: "관리자" };

export function LoginPage() {
  const mode = useAuthMode();
  const { state } = useLocation();
  const from = state?.from;
  const destination = typeof from === "string" && /^\/(?![\/\\])/.test(from) ? from : "/leaderboard";

  if (mode.isPending) return <div className="login panel"><Loading label="로그인 방식 확인 중" /></div>;
  if (mode.error) return <div className="login panel"><ErrorBox error={mode.error} title="로그인 방식을 불러오지 못했습니다" /></div>;
  return mode.data.mode === "luxia"
    ? <LuxiaLogin destination={destination} loginUrl={mode.data.loginUrl} />
    : <DevLogin destination={destination} />;
}

function LuxiaLogin({ destination, loginUrl }: { destination: string; loginUrl: string | null }) {
  const { luxiaLogin } = useSession();
  const navigate = useNavigate();
  const [error, setError] = useState<unknown>(null);
  const [checking, setChecking] = useState(true);

  const check = useCallback(async () => {
    setChecking(true);
    setError(null);
    try {
      await luxiaLogin();
      navigate(destination, { replace: true });
    } catch (e) {
      setError(e);
      setChecking(false);
    }
  }, [luxiaLogin, navigate, destination]);

  // 들어오면 바로 한 번 확인한다. StrictMode에서 효과가 두 번 돌아도 한 번만 부른다
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void check();
  }, [check]);

  const status = error instanceof ApiError ? error.status : 0;
  return (
    <div className="login panel">
      {checking && <Loading label="LUXIA 로그인 확인 중" />}
      {!checking && status === 401 && <h1 className="h1">LUXIA 로그인이 필요합니다</h1>}
      {!checking && status === 403 && <h1 className="h1">사용 권한이 없는 계정입니다</h1>}
      {!checking && status !== 401 && status !== 403 && <ErrorBox error={error} title="LUXIA 로그인을 확인하지 못했습니다" />}
      {!checking && (
        <div className="row">
          {loginUrl && status === 401 && <a className="btn" href={loginUrl}>LUXIA 로그인</a>}
          <button type="button" className="btn plain" onClick={() => void check()}>다시 확인</button>
        </div>
      )}
    </div>
  );
}

function DevLogin({ destination }: { destination: string }) {
  const users = useDevUsers();
  const { login } = useSession();
  const navigate = useNavigate();
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function choose(id: string) {
    setBusy(id);
    setError(null);
    try {
      await login(id);
      navigate(destination, { replace: true });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="login panel">
      <h1 className="h1">개발용 로그인</h1>
      {users.isPending && <Loading />}
      {users.error && <ErrorBox error={users.error} title="사용자 목록을 불러오지 못했습니다" />}
      {error != null && <ErrorBox error={error} title="로그인하지 못했습니다" />}
      <div className="col">
        {users.data?.map((user) => (
          <button key={user.id} type="button" className="choice" onClick={() => choose(user.id)} disabled={busy !== null}>
            <span>
              <b>{user.name}</b>
              <span className="mono">{user.id}</span> · <span>{user.roles.map((r) => ROLE_LABELS[r] ?? r).join("·")}</span>
            </span>
            {busy === user.id && <span className="spinner" aria-label="로그인 중" />}
          </button>
        ))}
      </div>
    </div>
  );
}
