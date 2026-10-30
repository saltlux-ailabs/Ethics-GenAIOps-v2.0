// 임시 인증: 개발용 사용자 선택. 비밀번호 없음(서버 AUTH_MODE=dev에서만 열림)
import { useState } from "react";
import { useNavigate } from "react-router";
import { useDevUsers } from "../api/hooks.ts";
import { useSession } from "../auth/session.tsx";
import { ErrorBox, Loading } from "../components/common.tsx";

const ROLE_LABELS: Record<string, string> = { viewer: "열람자", requester: "요청자", approver: "승인자", admin: "관리자" };

export function LoginPage() {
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
      navigate("/leaderboard", { replace: true });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="login panel">
      <div className="head">
        <div>
          <h1 className="h1">개발용 로그인</h1>
          <p>LUXIA 로그인을 연결하기 전까지 쓰는 임시 인증입니다. 역할에 따라 볼 수 있는 결과와 할 수 있는 작업이 달라집니다.</p>
        </div>
      </div>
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
