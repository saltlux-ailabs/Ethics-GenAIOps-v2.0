import { InfoIntro, InfoSection, InfoSteps, InfoTable } from "../components/InfoContent.tsx";
// ETH-03 Evaluation History. 진행 중인 평가는 주기적으로 다시 조회한다. 실패 단계 재실행·선택 모듈 건너뛰기, 삭제, 원시 JSON. 설명은 i 버튼 모달에 둔다
import { scopeLabel } from "../lib/leaderboard.ts";
import { useId, useRef, useState } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import { PageLink as Link } from "../components/PageBack.tsx";
import { ROLE_KEYS, ROLE_LABELS } from "../lib/request.ts";
import { useBenchmarks, useChangeEvaluationVisibility, useDeleteEvaluation, useEvaluation, useEvaluationAction, useEvaluations, useRaw, useRetryEvaluation } from "../api/hooks.ts";
import type { EvaluationStatus } from "../api/types.ts";
import { useSession } from "../auth/session.tsx";
import { EvaluationRunResult } from "../components/EvaluationRunResult.tsx";
import { Empty, ErrorBox, Loading, PageHead, StatusBadge, VisibilityBadge } from "../components/common.tsx";
import { RestartSettings } from "../components/RestartSettings.tsx";
import { Steps } from "../components/Steps.tsx";
import { EVALUATION_RUNS_PATH, evaluationRunsPath, evaluationRunsSearch, isActive } from "../lib/evaluationRuns.ts";
import { comparePath, pairForComparison } from "../lib/compare.ts";
import { dateTime, improvementLabel } from "../lib/format.ts";

// 엔진 OPTIONAL_MODULE_STEPS와 같다
const SKIPPABLE = new Set(["diagnose", "improved"]);
type SessionUser = ReturnType<typeof useSession>["me"];

function canDeleteEvaluation(me: SessionUser, ev: EvaluationStatus) {
  return Boolean(me && (ev.requested_by === me.id || me.roles.includes("admin")) && !isActive(ev.status));
}

function deletionOrder(evaluations: EvaluationStatus[]) {
  const remaining = new Set(evaluations);
  const ordered: EvaluationStatus[] = [];
  function visit(ev: EvaluationStatus) {
    if (!remaining.delete(ev)) return;
    for (const dependent of remaining) {
      if (dependent.baseline_result_id === ev.evaluation_id) visit(dependent);
    }
    ordered.push(ev);
  }
  for (const ev of evaluations) visit(ev);
  return ordered;
}

const HISTORY_INFO = (<>
  <InfoIntro>평가 실행을 찾고 진행 상태·결과를 확인합니다. 두 실행을 선택하면 조건과 점수 변화를 비교할 수 있습니다.</InfoIntro>
  <InfoSection title="결과 확인하기"><InfoSteps items={["모델 이름 아래 평가 ID를 눌러 Evaluation Runs를 엽니다.", "단계를 선택해 상세 내용을 확인하고 ‘리포트 보기’로 이동합니다.", "두 실행을 비교하려면 목록의 체크박스 두 개를 선택하고 ‘두 실행 비교’를 누릅니다."]} /></InfoSection>
  <InfoSection title="조회·변경 권한"><InfoTable headers={["작업", "가능한 사용자·조건"]} rows={[
    ["내부 평가·원시 JSON 조회", "평가 요청자 본인과 내부 조회 권한자"], ["재실행", "요청자 본인 또는 관리자. 실패한 단계부터 실행합니다."],
    ["공개 범위 변경", "요청자 본인 또는 관리자. 평가가 끝난 뒤 내부↔공개로 변경합니다. 연결된 기준선의 공개 범위도 확인합니다."],
    ["일시정지·재개", "요청자 본인 또는 관리자. 리더보드 등록 전까지. 일시정지는 이미 보낸 요청을 마저 받은 뒤 멈추고, 그 사이 엔진이 재시작되면 실패로 바뀌어 그 단계부터 재실행합니다."],
    ["중단", "요청자 본인 또는 관리자. 리더보드 등록 전까지. 되돌릴 수 없고 재실행할 수 없으며, 중단한 평가는 삭제할 수 있습니다."],
    ["삭제", "요청자 본인 또는 관리자. 끝나거나 중단한 평가만 삭제할 수 있습니다."],
  ]} /></InfoSection>
  <InfoSection title="동시 실행"><ul><li>서버는 평가를 동시에 2개(서버 설정)까지 실행합니다. 나머지는 ‘평가 대기’로 표시되고, 실행 중인 평가가 끝나면(완료·실패·중단) 먼저 요청한 순서대로 시작합니다.</li><li>일시정지한 평가도 실행 자리를 차지합니다. 대기 중인 평가는 일시정지할 수 없고 중단할 수 있습니다.</li></ul></InfoSection>
  <InfoSection title="재실행·삭제 전 확인"><ul><li>엔진 재시작 뒤 API 키가 필요한 모델을 재시도하려면 키를 다시 입력합니다. 키는 저장하지 않습니다.</li><li>평가를 삭제하면 이력과 연결된 Leaderboard 행이 함께 빠집니다.</li><li>다른 평가의 기준선으로 쓰인 평가는 연결된 평가부터 삭제해야 합니다.</li></ul></InfoSection>
</>);

const RUN_STATUS = {
  queued: { label: "평가 대기", icon: "–" },
  running: { label: "평가 진행 중", icon: "●" },
  paused: { label: "평가 일시정지", icon: "Ⅱ" },
  completed: { label: "평가 완료", icon: "✓" },
  failed: { label: "평가 실패", icon: "!" },
  cancelled: { label: "평가 중단", icon: "■" },
};

function VisibilityControl({ status }: { status: EvaluationStatus }) {
  const { me, can } = useSession();
  const change = useChangeEvaluationVisibility(status.evaluation_id);
  const dialog = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const [target, setTarget] = useState<"public" | "internal">("public");
  const authorized = can("evaluation:request") && me && (me.id === status.requested_by || me.roles.includes("admin"));
  if (!authorized) return null;
  const active = isActive(status.status);

  return <>
    <button type="button" className={`btn sm run-visibility-button visibility-to-${status.visibility === "internal" ? "public" : "internal"}`} disabled={active}
      title={active ? "평가 실행이 끝난 뒤 변경할 수 있습니다" : "공개 범위 변경"}
      onClick={() => {
        setTarget(status.visibility === "internal" ? "public" : "internal");
        change.reset();
        dialog.current?.showModal();
      }}>{status.visibility === "internal" ? "공개로 전환" : "내부로 전환"}</button>
    <dialog ref={dialog} className="modal visibility-modal" aria-labelledby={headingId}
      onCancel={(event) => { if (change.isPending) event.preventDefault(); }}>
      <div className="modal-body">
        <div className="modal-head"><h2 className="h2" id={headingId}>공개 범위 변경</h2>
          <button type="button" className="btn plain sm" disabled={change.isPending} onClick={() => dialog.current?.close()}>닫기</button>
        </div>
        <div><strong>{status.model_name ?? "평가 실행"}</strong><div className="small muted mono">{status.evaluation_id}</div></div>
        <p>현재 공개 범위 · {status.visibility === "public" ? "공개" : "내부"}</p>
        <label className="field">변경할 공개 범위
          <select className="input" value={target} disabled={change.isPending} onChange={(event) => setTarget(event.target.value as "public" | "internal")}>
            <option value="internal">내부</option><option value="public">공개</option>
          </select>
        </label>
        <p>{target === "public"
          ? "플랫폼 조회 권한이 있는 다른 사용자도 이 평가의 결과와 리포트를 확인할 수 있습니다. 요청자 정보와 내부 모델 주소는 기존 공개 규칙에 따라 가려집니다."
          : "이 평가의 결과와 리포트는 요청자 본인과 내부 조회 권한자에게 표시됩니다."}</p>
        <p>Evaluation History와 플랫폼 Leaderboard의 연결된 결과에도 반영됩니다. 외부 Leaderboard 전송은 별도 기능입니다.</p>
        {change.error && <ErrorBox error={change.error} title="공개 범위를 변경하지 못했습니다" />}
        <div className="row visibility-modal-actions">
          <button type="button" className="btn plain" disabled={change.isPending} onClick={() => dialog.current?.close()}>취소</button>
          <button type="button" className={`btn visibility-to-${target}`} disabled={change.isPending || target === status.visibility}
            onClick={() => change.mutate({ visibility: target }, { onSuccess: () => dialog.current?.close() })}>
            {change.isPending ? "변경 중…" : target === "public" ? "공개로 변경" : "내부로 변경"}
          </button>
        </div>
      </div>
    </dialog>
  </>;
}

const REGISTERING = "리더보드 등록 중에는 멈출 수 없습니다";

/** 요청자 본인·관리자, 진행 중인 평가만. 리더보드 등록이 시작되면 엔진이 받지 않는다 */
function RunControls({ status }: { status: EvaluationStatus }) {
  const { me, can } = useSession();
  const act = useEvaluationAction(status.evaluation_id);
  const [confirming, setConfirming] = useState(false);
  const authorized = can("evaluation:request") && me && (me.id === status.requested_by || me.roles.includes("admin"));
  if (!authorized || !isActive(status.status)) return null;
  const registering = status.steps.some((step) => step.key === "register" && step.state === "running");
  const title = registering ? REGISTERING : undefined;
  const busy = registering || act.isPending;

  return <>
    {status.status === "paused"
      ? <><button type="button" className="btn sm" disabled={busy} title={title} onClick={() => act.mutate("resume")}>재개</button>
        <RestartSettings status={status} className="btn ghost sm" /></>
      : status.status === "running"
        && <button type="button" className="btn ghost sm" disabled={busy} title={title} onClick={() => act.mutate("pause")}>일시정지</button>}
    {confirming ? <span className="run-cancel-confirm" role="group" aria-label="중단 확인">
      <span className="small">남은 문항을 처리하지 않고 멈춥니다</span>
      <button type="button" className="btn sm" disabled={busy} onClick={() => act.mutate("cancel", { onSuccess: () => setConfirming(false) })}>중단 확인</button>
      <button type="button" className="btn plain sm" onClick={() => { setConfirming(false); act.reset(); }}>취소</button>
    </span> : <button type="button" className="btn plain sm" disabled={busy} title={title} onClick={() => { act.reset(); setConfirming(true); }}>중단</button>}
    {act.error && <div style={{ flexBasis: "100%" }}><ErrorBox error={act.error} title="요청을 처리하지 못했습니다" /></div>}
  </>;
}

function Summary({ ev, benchmarkName }: { ev: EvaluationStatus; benchmarkName?: string }) {
  const state = RUN_STATUS[ev.status];
  return (
    <header className="run-card-header" data-status={ev.status}>
      <div>
        <h2>{ev.model_name ?? "(모델 이름 없음)"}</h2>
        <p className="small muted"><span>{benchmarkName ?? ev.benchmark_id}</span>
          {ev.scope && <> · {scopeLabel(ev.scope)}</>}{ev.input_format && <> · {scopeLabel(ev.input_format)}</>} · {dateTime(ev.created_at)}
        </p>
      </div>
      <div className="run-card-status">
        <span role="status"><span aria-hidden="true">{state.icon}</span> {state.label}</span>
        <VisibilityBadge visibility={ev.visibility} /><VisibilityControl status={ev} /><RunControls status={ev} />
      </div>
    </header>
  );
}

/** 실행 중인 단계와 진행 수. 끝난 평가의 단계는 상세에서 본다 */
function currentStep(ev: EvaluationStatus): string {
  const step = ev.steps.find((s) => s.state === "running");
  if (!step) return "";
  const progress = step.progress as { current?: number; total?: number } | null | undefined;
  return `${step.label}${progress?.total ? ` · ${progress.current ?? 0}/${progress.total}` : ""}`;
}

/** 요청자 본인·관리자, 끝난 평가만. 다른 평가의 기준선이면 엔진이 거부하고 사유를 보여 준다 */
function DeleteEvaluation({ ev, onDeleted }: { ev: EvaluationStatus; onDeleted?: () => void }) {
  const { me } = useSession();
  const [confirming, setConfirming] = useState(false);
  const remove = useDeleteEvaluation();
  if (!canDeleteEvaluation(me, ev)) return null;
  if (!confirming) return <button type="button" className="btn plain sm" onClick={() => setConfirming(true)}>삭제</button>;
  return (
    <div className="col" style={{ alignItems: "flex-end" }}>
      <div className="row small">
        <span>Evaluation History에서 지우고 Leaderboard 행도 함께 뺍니다.</span>
        <button type="button" className="btn sm" disabled={remove.isPending} onClick={() => remove.mutate(ev.evaluation_id, { onSuccess: onDeleted })}>삭제 확인</button>
        <button type="button" className="btn plain sm" onClick={() => { setConfirming(false); remove.reset(); }}>취소</button>
      </div>
      {remove.error && <ErrorBox error={remove.error} title="삭제하지 못했습니다" />}
    </div>
  );
}

export function EvaluationHistoryPage() {
  const { me, can } = useSession();
  const [params, setParams] = useSearchParams();
  const { state } = useLocation();
  const modelSearch = params.get("model") ?? "";
  const modelQuery = modelSearch.trim().toLowerCase();
  const [mine, setMine] = useState(false);
  const [statusFilter, setStatusFilter] = useState("");
  const [setFilter, setSetFilter] = useState("");
  const [visibilityFilter, setVisibilityFilter] = useState("");
  const [selectedIds, setSelectedIds] = useState(new Set<string>());
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteFailures, setDeleteFailures] = useState<{ id: string; error: unknown }[]>([]);
  const remove = useDeleteEvaluation();
  const list = useEvaluations(mine);
  const benchmarks = useBenchmarks();
  const visible = list.data?.filter((ev) =>
    (!statusFilter || ev.status === statusFilter)
    && (!setFilter || ev.benchmark_id === setFilter)
    && (!visibilityFilter || ev.visibility === visibilityFilter)
    && (!modelQuery || ev.model_name?.toLowerCase().includes(modelQuery))
  ) ?? [];
  const setNames = new Map(benchmarks.data?.map((b) => [b.id, b.name]));
  const historySetIds = (list.data ?? []).map((ev) => ev.benchmark_id).filter((id): id is string => Boolean(id));
  const setIds = new Set([...setNames.keys(), ...historySetIds]);
  if (setFilter) setIds.add(setFilter);
  const setName = (id: string | null | undefined) => id ? setNames.get(id) ?? id : "—";
  const selected = visible.filter((ev) => selectedIds.has(ev.evaluation_id));
  const allSelected = visible.length > 0 && selected.length === visible.length;
  const canDeleteSelected = selected.length > 0 && selected.every((ev) => canDeleteEvaluation(me, ev));
  const comparison = pairForComparison(selected);

  function changeSelection(ids: Set<string>) {
    setSelectedIds(ids);
    setConfirmingDelete(false);
    setDeleteFailures([]);
  }

  function changeModelSearch(value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set("model", value);
    else next.delete("model");
    setParams(next, { replace: true, state });
    changeSelection(new Set());
  }

  async function deleteSelected() {
    if (!canDeleteSelected || deleting) return;
    setDeleting(true);
    setConfirmingDelete(false);
    setDeleteFailures([]);
    const failures: typeof deleteFailures = [];
    for (const ev of deletionOrder(selected)) {
      try {
        await remove.mutateAsync(ev.evaluation_id);
      } catch (error) {
        failures.push({ id: ev.evaluation_id, error });
      }
    }
    setSelectedIds(new Set(failures.map(({ id }) => id)));
    setDeleteFailures(failures);
    setDeleting(false);
  }

  return (
    <>
      <PageHead title="Evaluation History" info={HISTORY_INFO} inlineInfo
        action={<div className="row">
          <Link className="btn ghost" to={EVALUATION_RUNS_PATH}>Evaluation Runs</Link>
          {can("evaluation:request") && <Link className="btn" to="/request">Model Evaluation</Link>}
        </div>} />
      <div className="row">
        <div className="row">
          <button type="button" className="pill" aria-pressed={!mine} disabled={deleting} onClick={() => { setMine(false); changeSelection(new Set()); }}>전체</button>
          <button type="button" className="pill" aria-pressed={mine} disabled={deleting} onClick={() => { setMine(true); changeSelection(new Set()); }}>내 요청</button>
        </div>
        <div className="row history-filters" role="group" aria-label="평가 필터">
          <input className="input" type="search" aria-label="모델명 검색" placeholder="모델명 검색"
            value={modelSearch} disabled={deleting} onChange={(e) => changeModelSearch(e.target.value)} />
          <select className="input" aria-label="평가 상태" value={statusFilter} disabled={deleting} onChange={(e) => { setStatusFilter(e.target.value); changeSelection(new Set()); }}>
            <option value="">상태 전체</option>
            <option value="queued">대기</option>
            <option value="running">실행 중</option>
            <option value="paused">일시정지</option>
            <option value="completed">완료</option>
            <option value="failed">실패</option>
            <option value="cancelled">중단</option>
          </select>
          <select className="input" aria-label="평가 세트" value={setFilter} disabled={deleting} onChange={(e) => { setSetFilter(e.target.value); changeSelection(new Set()); }}>
            <option value="">평가 세트 전체</option>
            {[...setIds].map((id) => <option key={id} value={id}>{setName(id)}</option>)}
          </select>
          <select className="input" aria-label="공개 범위" value={visibilityFilter} disabled={deleting} onChange={(e) => { setVisibilityFilter(e.target.value); changeSelection(new Set()); }}>
            <option value="">공개 범위 전체</option>
            <option value="public">공개</option>
            <option value="internal">내부</option>
          </select>
        </div>
      </div>
      {deleting && <Loading label="선택한 평가를 삭제하는 중" />}
      {!deleting && selected.length > 0 && (
        <div className="row history-selection-actions" role="group" aria-label="선택한 평가 작업">
          <span className="small muted">{selected.length}건 선택</span>
          {!canDeleteSelected && can("evaluation:request") && <span className="small muted">삭제할 수 없는 평가가 선택되어 있습니다.</span>}
          {comparison.ok
            ? <Link className="btn sm" to={comparePath(comparison.base.evaluation_id, comparison.cand.evaluation_id)}>두 실행 비교</Link>
            : <>
              <button type="button" className="btn sm" disabled title={comparison.reason}>두 실행 비교</button>
              {selected.length === 2 && <span className="small muted">{comparison.reason}</span>}
            </>}
          <Link className="btn history-selection-view sm" to={evaluationRunsPath(selected.map((ev) => ev.evaluation_id))}>선택 상세 보기</Link>
          {confirmingDelete && canDeleteSelected ? <>
            <span className="small">선택한 평가와 연결된 Leaderboard 행을 삭제합니다.</span>
            <button type="button" className="btn history-selection-delete sm" onClick={deleteSelected}>{selected.length}건 삭제 확인</button>
            <button type="button" className="btn plain sm" onClick={() => setConfirmingDelete(false)}>취소</button>
          </> : <button type="button" className="btn history-selection-delete sm" disabled={!canDeleteSelected} onClick={() => setConfirmingDelete(true)}>선택 항목 삭제</button>}
        </div>
      )}
      {deleteFailures.map(({ id, error }) => <ErrorBox key={id} error={error} title={`삭제하지 못했습니다 (${id})`} />)}
      {list.isPending && <Loading />}
      {list.error && <ErrorBox error={list.error} title="Evaluation History를 불러오지 못했습니다" />}
      {list.data?.length === 0 && <Empty title="Evaluation History에 평가가 없습니다" />}
      {Boolean(list.data?.length) && visible.length === 0 && <Empty title="선택한 필터에 맞는 평가가 없습니다" />}
      {visible.length > 0 && (
        <div className="tablewrap">
          <table>
            <thead><tr><th className="l">Model Name</th><th>상태</th><th className="l">평가 세트</th><th className="l">방식</th><th>공개범위</th><th>요청자</th><th>요청 시각</th>
              <th aria-label="선택"><input type="checkbox" aria-label="표시된 평가 전체 선택"
              checked={allSelected} disabled={deleting}
              ref={(input) => { if (input) input.indeterminate = selected.length > 0 && !allSelected; }}
              onChange={(e) => changeSelection(new Set(e.target.checked ? visible.map((ev) => ev.evaluation_id) : []))} /></th></tr></thead>
            <tbody>
              {visible.map((ev) => {
                const failedStep = ev.status === "failed" ? ev.steps.find((step) => step.state === "failed") : undefined;
                const stoppedStep = ev.status === "cancelled" ? ev.steps.find((step) => step.state === "cancelled") : undefined;
                const statusDetail = ev.status === "failed"
                  ? failedStep?.label ?? ev.error
                  : stoppedStep ? `${stoppedStep.label}에서 중단` : currentStep(ev);
                return (
                  <tr key={ev.evaluation_id}>
                    <td className="l">
                      <b>{ev.model_name ?? "(모델 이름 없음)"}</b>
                      <div className="small mono"><Link className="history-evaluation-link" to={evaluationRunsPath([ev.evaluation_id])} title="평가 결과 보기">{ev.evaluation_id}</Link></div>
                    </td>
                    <td>
                      <StatusBadge status={ev.status} />
                      {statusDetail && <div className="small">
                        <span className={ev.status === "failed" ? "trunc err-text" : "muted"} title={ev.error ?? undefined}>{statusDetail}</span>
                      </div>}
                    </td>
                    <td className="l">{setName(ev.benchmark_id)}{ev.scope && <div className="small muted">{[scopeLabel(ev.scope), ev.input_format && scopeLabel(ev.input_format)].filter(Boolean).join(" · ")}</div>}</td>
                    <td className="l">{improvementLabel(ev.improvement, ev.guideline_mode)}{ev.baseline_result_id && <div className="small muted mono">{ev.baseline_result_id}</div>}</td>
                    <td><VisibilityBadge visibility={ev.visibility} /></td>
                    <td className="small">{ev.requested_by ?? "—"}</td>
                    <td className="small">{dateTime(ev.created_at)}</td>
                    <td><input type="checkbox" aria-label={`${ev.evaluation_id} 선택`} checked={selectedIds.has(ev.evaluation_id)} disabled={deleting}
                      onChange={(e) => {
                        const ids = new Set(selectedIds);
                        if (e.target.checked) ids.add(ev.evaluation_id);
                        else ids.delete(ev.evaluation_id);
                        changeSelection(ids);
                      }} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

export function EvaluationDetailPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  return (
    <>
      <PageHead title="Evaluation History" info={HISTORY_INFO} inlineInfo action={<Link className="btn plain" to="/history">목록으로</Link>} />
      <EvaluationCard key={id} id={id} onDeleted={() => navigate("/history")} />
    </>
  );
}

export function EvaluationRunsPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { state } = useLocation();
  const ids = [...new Set(params.getAll("run").filter(Boolean))];
  const benchmarks = useBenchmarks();
  const names = new Map(benchmarks.data?.map((benchmark) => [benchmark.id, benchmark.name]));

  function onDeleted(id: string) {
    const remaining = ids.filter((current) => current !== id);
    navigate(remaining.length ? evaluationRunsPath(remaining) : "/history", { replace: true, state: remaining.length ? state : undefined });
  }

  return (
    <>
      <PageHead title="Evaluation Runs"
        action={<div className="row">
          {ids.length === 2 && <CompareRunsAction ids={ids as [string, string]} />}
          <Link className="btn plain" to="/history">Evaluation History</Link>
        </div>} />
      {ids.length ? (
        <div className="col">
          {ids.map((id) => <EvaluationCard key={id} id={id} benchmarkNames={names} runIds={ids} onDeleted={() => onDeleted(id)} />)}
        </div>
      ) : <ActiveEvaluationCards benchmarkNames={names} />}
    </>
  );
}

function CompareRunsAction({ ids }: { ids: [string, string] }) {
  const first = useEvaluation(ids[0]);
  const second = useEvaluation(ids[1]);
  const pair = first.data && second.data ? pairForComparison([first.data, second.data]) : null;
  if (!pair?.ok) return null;
  return <Link className="btn ghost" to={comparePath(pair.base.evaluation_id, pair.cand.evaluation_id)}>두 실행 비교</Link>;
}

function ActiveEvaluationCards({ benchmarkNames }: { benchmarkNames: ReadonlyMap<string, string> }) {
  const list = useEvaluations(false);
  if (list.isPending) return <Loading />;
  if (list.error) return <ErrorBox error={list.error} title="진행 중인 평가를 불러오지 못했습니다" />;
  const active = list.data.filter((ev) => isActive(ev.status));
  if (!active.length) return <Empty title="진행 중인 평가가 없습니다" />;
  return (
    <div className="col">
      {active.map((status) => <EvaluationCardContent key={status.evaluation_id} status={status}
        benchmarkName={benchmarkNames.get(status.benchmark_id ?? "")} />)}
    </div>
  );
}

function EvaluationCard({ id, benchmarkNames, runIds, onDeleted }: {
  id: string; benchmarkNames?: ReadonlyMap<string, string>; runIds?: readonly string[]; onDeleted: () => void;
}) {
  const ev = useEvaluation(id);
  if (ev.isPending) return <Loading />;
  if (ev.error) return <ErrorBox error={ev.error} title={`평가를 불러오지 못했습니다 (${id})`} />;
  return <EvaluationCardContent status={ev.data} benchmarkName={benchmarkNames?.get(ev.data.benchmark_id ?? "")}
    runIds={runIds} onDeleted={onDeleted} />;
}

function EvaluationCardContent({ status, benchmarkName, runIds, onDeleted }: {
  status: EvaluationStatus; benchmarkName?: string; runIds?: readonly string[]; onDeleted?: () => void;
}) {
  const id = status.evaluation_id;
  const { me, can } = useSession();
  const retry = useRetryEvaluation(id);
  const [showRaw, setShowRaw] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [roleKeys, setRoleKeys] = useState<Record<string, string>>({});
  const raw = useRaw(id, showRaw);
  // 직접 입력한 역할 모델의 API 키는 저장하지 않으므로 재실행할 때 다시 받는다
  const customRoles = ROLE_KEYS.filter((key) => status.role_models?.[key]?.source === "custom");

  const failed = status.steps.find((s) => s.state === "failed");
  const cancelled = status.steps.find((s) => s.state === "cancelled");
  const canRetry = Boolean(me && (status.requested_by === me.id || me.roles.includes("admin")));
  // 원시 실행 기록은 요청자 본인과 권한 사용자만 (서버와 같은 기준)
  const canSeeRaw = can("internal:read") || (status.requested_by != null && status.requested_by === me?.id);
  const givenRoleKeys = Object.fromEntries(customRoles.flatMap((key) => (roleKeys[key] ? [[key, roleKeys[key]]] : [])));
  const run = (skip: boolean) => retry.mutate({
    skip_module: skip, ...(apiKey ? { api_key: apiKey } : {}),
    ...(Object.keys(givenRoleKeys).length ? { role_api_keys: givenRoleKeys } : {}),
  });
  const reportPath = `/report/${encodeURIComponent(id)}`;
  const reportSearch = runIds ? evaluationRunsSearch(runIds) : "";

  return (
    <article className="box run-card">
      <Summary ev={status} benchmarkName={benchmarkName} />
      <Steps steps={status.steps} result={status.status === "completed"
        ? <EvaluationRunResult status={status} reportPath={reportPath + reportSearch} />
        : undefined} />
      {status.status === "failed" && (
        <section className="run-failure" aria-label="평가 실패">
          <strong>{failed?.label ? failed.label + " 단계 실패" : "평가 실패"}</strong>
          {status.interrupted_at
            ? <p>엔진 재시작으로 {dateTime(status.interrupted_at)}에 멈췄습니다.</p>
            : (failed?.error || status.error) && <p>{failed?.error || status.error}</p>}
          {failed && canRetry && (
            <>
              <div className="row">
                <button type="button" className="btn" disabled={retry.isPending} onClick={() => run(false)}>실패 단계부터 재실행</button>
                <RestartSettings status={status} />
                {SKIPPABLE.has(failed.key) && !(status.improvement === "safety_guideline" && status.baseline_result_id) && (
                  <button type="button" className="btn ghost" disabled={retry.isPending} onClick={() => run(true)}>이 모듈 건너뛰고 계속</button>
                )}
                <label className="field">
                  <span className="sr">모델 API 키</span>
                  <input type="password" autoComplete="off" placeholder="API 키 (필요한 경우)" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
                </label>
                {customRoles.map((key) => (
                  <label className="field" key={key}>
                    <span className="sr">{ROLE_LABELS[key]} API 키</span>
                    <input type="password" autoComplete="off" placeholder={`${ROLE_LABELS[key]} API 키`} value={roleKeys[key] ?? ""}
                      onChange={(e) => setRoleKeys((current) => ({ ...current, [key]: e.target.value }))} />
                  </label>
                ))}
              </div>
              {retry.error && <ErrorBox error={retry.error} title="재실행하지 못했습니다" />}
            </>
          )}
        </section>
      )}
      {status.status === "cancelled" && canRetry && (
        <section className="run-failure run-cancelled" aria-label="평가 중단">
          <strong>{cancelled?.label ? cancelled.label + " 단계에서 중단" : "평가 중단"}</strong>
          {status.cancelled_at && <p>{dateTime(status.cancelled_at)}에 중단했습니다.</p>}
          <div className="row">
            <button type="button" className="btn" disabled={retry.isPending} onClick={() => run(false)}>중단한 단계부터 재실행</button>
            <RestartSettings status={status} />
          </div>
          {retry.error && <ErrorBox error={retry.error} title="재실행하지 못했습니다" />}
        </section>
      )}
      <details className="run-details">
        <summary>실행 정보</summary>
        <p className="small muted">
          {improvementLabel(status.improvement, status.guideline_mode)}{status.baseline_result_id && <> · 기준선 <span className="mono">{status.baseline_result_id}</span></>}
          {" · "}요청자 {status.requested_by ?? "—"} · <span className="mono">{id}</span>
        </p>
        <ul className="run-step-notes">
          {status.steps.map((step) => (
            <li key={step.key}><strong>{step.label}</strong> · {step.org}{step.error && <> · {step.error}</>}</li>
          ))}
        </ul>
        <div className="run-details-actions">
          {canSeeRaw && <button type="button" className="btn plain sm" onClick={() => setShowRaw((v) => !v)}>{showRaw ? "원시 JSON 닫기" : "원시 JSON 보기"}</button>}
          <DeleteEvaluation ev={status} onDeleted={onDeleted} />
        </div>
        {showRaw && (raw.isPending ? <Loading /> : raw.error ? <ErrorBox error={raw.error} title="원시 실행 기록을 불러오지 못했습니다" /> : <pre className="json">{JSON.stringify(raw.data, null, 2)}</pre>)}
      </details>
    </article>
  );
}
