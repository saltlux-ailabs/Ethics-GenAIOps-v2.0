// ETH-03 Evaluation History. 진행 중인 평가는 주기적으로 다시 조회한다. 실패 단계 재실행·선택 모듈 건너뛰기, 원시 JSON
import { useState } from "react";
import { Link, useParams } from "react-router";
import { useEvaluation, useEvaluations, useRaw, useRetryEvaluation } from "../api/hooks.ts";
import type { EvaluationStatus } from "../api/types.ts";
import { useSession } from "../auth/session.tsx";
import { Empty, ErrorBox, Loading, PageHead, StatusBadge, VisibilityBadge } from "../components/common.tsx";
import { Steps } from "../components/Steps.tsx";
import { dateTime } from "../lib/format.ts";

// 엔진 OPTIONAL_MODULE_STEPS와 같다
const SKIPPABLE = new Set(["diagnose", "improved"]);
const IMPROVEMENT_LABELS: Record<string, string> = { none: "개선 없음", safety_guideline: "성균관대 Fast", ku_profile: "건국대 프로필(C2)" };

function Summary({ ev }: { ev: EvaluationStatus }) {
  return (
    <div className="row" style={{ justifyContent: "space-between" }}>
      <div className="col" style={{ gap: 2 }}>
        <b>{ev.model_name ?? "(모델 이름 없음)"} <span className="small muted mono">{ev.benchmark_id}</span></b>
        <span className="small muted">
          {IMPROVEMENT_LABELS[ev.improvement ?? ""] ?? ev.improvement} · 요청자 {ev.requested_by ?? "—"} · {dateTime(ev.created_at)} · <span className="mono">{ev.evaluation_id}</span>
        </span>
      </div>
      <span className="badges"><VisibilityBadge visibility={ev.visibility} /><StatusBadge status={ev.status} /></span>
    </div>
  );
}

export function EvaluationHistoryPage() {
  const { can } = useSession();
  const [mine, setMine] = useState(false);
  const list = useEvaluations(mine);
  return (
    <>
      <PageHead title="Evaluation History" desc="요청한 평가의 단계별 진행과 결과를 봅니다. 내부(internal) 평가는 요청자 본인과 권한 사용자에게만 보입니다."
        action={can("evaluation:request") ? <Link className="btn" to="/request">평가 요청</Link> : undefined} />
      <div className="row">
        <button type="button" className="pill" aria-pressed={!mine} onClick={() => setMine(false)}>볼 수 있는 전체</button>
        <button type="button" className="pill" aria-pressed={mine} onClick={() => setMine(true)}>내 요청</button>
      </div>
      {list.isPending && <Loading />}
      {list.error && <ErrorBox error={list.error} title="평가 이력을 불러오지 못했습니다" />}
      {list.data?.length === 0 && <Empty title="평가 이력이 없습니다"><span>Evaluation Request에서 평가를 요청하면 여기에 표시됩니다.</span></Empty>}
      <div className="ev-list">
        {list.data?.map((ev) => (
          <Link key={ev.evaluation_id} className="ev-card" to={`/history/${encodeURIComponent(ev.evaluation_id)}`}>
            <Summary ev={ev} />
            <Steps steps={ev.steps} compact />
            {ev.error && <span className="small" style={{ color: "var(--bad)" }}>{ev.error}</span>}
          </Link>
        ))}
      </div>
    </>
  );
}

export function EvaluationDetailPage() {
  const { id = "" } = useParams();
  const { me, can } = useSession();
  const ev = useEvaluation(id);
  const retry = useRetryEvaluation(id);
  const [showRaw, setShowRaw] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const raw = useRaw(id, showRaw);

  if (ev.isPending) return <Loading />;
  if (ev.error) return <><PageHead title="Evaluation History" /><ErrorBox error={ev.error} title="평가를 불러오지 못했습니다" /><Link to="/history">목록으로</Link></>;
  const status = ev.data;
  const failed = status.steps.find((s) => s.state === "failed");
  const canRetry = Boolean(me && (status.requested_by === me.id || me.roles.includes("admin")));
  // 원시 실행 기록은 요청자 본인과 권한 사용자만 (서버와 같은 기준)
  const canSeeRaw = can("internal:read") || (status.requested_by != null && status.requested_by === me?.id);
  const run = (skip: boolean) => retry.mutate({ skip_module: skip, ...(apiKey ? { api_key: apiKey } : {}) });

  return (
    <>
      <PageHead title="Evaluation History" action={<Link className="btn plain" to="/history">목록으로</Link>} />
      <div className="box">
        <Summary ev={status} />
        <Steps steps={status.steps} />
        {status.interrupted_at && <div className="alert">엔진 재시작으로 {dateTime(status.interrupted_at)}에 멈췄습니다. 멈춘 단계부터 다시 실행할 수 있습니다.</div>}
        {status.error && !status.interrupted_at && <div className="alert">{status.error}</div>}
        {failed && canRetry && (
          <div className="col">
            <div className="row">
              <button type="button" className="btn" disabled={retry.isPending} onClick={() => run(false)}>실패 단계부터 재실행</button>
              {SKIPPABLE.has(failed.key) && (
                <button type="button" className="btn ghost" disabled={retry.isPending} onClick={() => run(true)}>이 모듈 건너뛰고 계속</button>
              )}
              <label className="field" style={{ flex: "1 1 220px" }}>
                <span className="sr">모델 API 키</span>
                <input type="password" autoComplete="off" placeholder="API 키가 필요한 모델이면 다시 입력 (저장 안 함)" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
              </label>
            </div>
            {retry.error && <ErrorBox error={retry.error} title="재실행하지 못했습니다" />}
          </div>
        )}
        {failed && !canRetry && <p className="note">재실행은 요청자 본인 또는 관리자만 할 수 있습니다.</p>}
        <div className="row">
          {status.status === "completed" && <Link className="btn" to={`/report/${encodeURIComponent(status.evaluation_id)}`}>리포트 보기</Link>}
          {canSeeRaw && <button type="button" className="btn plain" onClick={() => setShowRaw((v) => !v)}>{showRaw ? "원시 JSON 닫기" : "원시 JSON 보기"}</button>}
        </div>
        {showRaw && (raw.isPending ? <Loading /> : raw.error ? <ErrorBox error={raw.error} /> : <pre className="json">{JSON.stringify(raw.data, null, 2)}</pre>)}
      </div>
    </>
  );
}
