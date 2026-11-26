import { InfoIntro, InfoSection, InfoSteps, InfoTable, InfoNotice } from "./InfoContent.tsx";
import { useId, useState, type FormEvent } from "react";
import { Link } from "react-router";
import { useAddReproduction, useDeleteReproduction, useReproductions, type ReproductionInput } from "../api/hooks.ts";
import type { Reproduction, ReproductionKind } from "../api/types.ts";
import { useSession } from "../auth/session.tsx";
import { comparePath } from "../lib/compare.ts";
import { DASH, dateTime } from "../lib/format.ts";
import { Empty, ErrorBox, InfoButton, Loading } from "./common.tsx";

const KINDS: Record<ReproductionKind, { label: string; badge: string }> = {
  install_check: { label: "설치 확인 (mock)", badge: "b-mute" },
  procedure_repro: { label: "평가 절차 재현", badge: "b-plat" },
};

const REPRODUCTION_INFO = (<>
  <InfoIntro>다른 환경에서 설치를 확인하거나 평가 절차를 다시 실행한 사실을 남깁니다. 기록은 증빙 ZIP에도 포함됩니다.</InfoIntro>
  <InfoSection title="종류 선택"><InfoTable headers={["종류", "언제 사용하나요?", "결과 실행 ID"]} rows={[["설치 확인 (mock)", "mock 모델로 설치와 실행 흐름을 확인했을 때", "점수 비교용 결과 없음"], ["평가 절차 재현", "같은 절차를 다른 환경에서 실제로 실행했을 때", "재현 환경에서 나온 실행 ID"]]} /></InfoSection>
  <InfoSection title="기록 방법"><InfoSteps items={["환경에 기관·장비 등 실행 장소를 적습니다.", "종류를 선택하고 결과 실행 ID와 메모를 입력합니다.", "기록을 저장한 뒤 증빙 ZIP의 manifest에서도 확인합니다."]} /><InfoNotice>이 콘솔에서 볼 수 있는 결과 실행은 비교로 연결됩니다. 다른 PC 엔진의 실행은 ID만 남습니다.</InfoNotice></InfoSection>
  <InfoSection title="권한·삭제"><InfoTable headers={["작업", "허용 범위"]} rows={[["추가", "평가 요청 권한이 있는 사용자"], ["삭제", "기록한 사람 또는 관리자"], ["기록자 정보 조회", "평가 요청자·승인자·기록자 본인·관리자"]]} /></InfoSection>
</>);

function AddForm({ runId, onDone }: { runId: string; onDone: () => void }) {
  const add = useAddReproduction(runId);
  const id = useId();
  const [environment, setEnvironment] = useState("");
  const [kind, setKind] = useState<ReproductionKind>("install_check");
  const [result, setResult] = useState("");
  const [note, setNote] = useState("");
  const procedure = kind === "procedure_repro";
  const ready = environment.trim() !== "" && (!procedure || result.trim() !== "");

  function submit(event: FormEvent) {
    event.preventDefault();
    const body: ReproductionInput = { environment: environment.trim(), kind, ...(note && { note }), ...(result.trim() && { result_evaluation_id: result.trim() }) };
    add.mutate(body, { onSuccess: onDone });
  }

  return (
    <form className="box soft" onSubmit={submit} aria-label="재현 기록 추가">
      <div className="grid2">
        <div className="field">
          <label htmlFor={`${id}-environment`}>환경</label>
          <input id={`${id}-environment`} value={environment} maxLength={200} onChange={(e) => setEnvironment(e.target.value)} placeholder="기관·장비" />
        </div>
        <div className="field">
          <label htmlFor={`${id}-kind`}>종류</label>
          <select id={`${id}-kind`} value={kind} onChange={(e) => setKind(e.target.value as ReproductionKind)}>
            {Object.entries(KINDS).map(([value, { label }]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor={`${id}-result`}>{procedure ? "결과 실행 ID (필수)" : "결과 실행 ID (선택)"}</label>
          <input id={`${id}-result`} value={result} onChange={(e) => setResult(e.target.value)} className="mono" required={procedure} />
        </div>
        <div className="field">
          <label htmlFor={`${id}-note`}>메모</label>
          <input id={`${id}-note`} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
        </div>
      </div>
      {add.error && <div className="alert" role="alert">{add.error.message}</div>}
      <div className="row">
        <button type="submit" className="btn" disabled={!ready || add.isPending}>{add.isPending ? "기록하는 중…" : "기록"}</button>
        <button type="button" className="btn plain" onClick={onDone}>취소</button>
      </div>
    </form>
  );
}

function ResultCell({ row }: { row: Reproduction }) {
  return row.result_evaluation_id ? <span className="mono">{row.result_evaluation_id}</span> : <span className="muted">{DASH}</span>;
}

function DiffCell({ runId, row }: { runId: string; row: Reproduction }) {
  if (row.kind === "install_check") return <span className="muted">해당 없음</span>;
  if (row.result_link && row.result_evaluation_id) return <Link to={comparePath(runId, row.result_evaluation_id)}>비교 보기</Link>;
  return <span className="muted">{DASH}</span>;
}

function DeleteCell({ runId, row }: { runId: string; row: Reproduction }) {
  const del = useDeleteReproduction(runId);
  const [confirming, setConfirming] = useState(false);
  if (!row.can_delete) return null;
  if (!confirming) return <button type="button" className="btn plain sm" onClick={() => setConfirming(true)}>삭제</button>;
  return (
    <span className="row">
      <button type="button" className="btn sm ev-danger" disabled={del.isPending} onClick={() => del.mutate(row.reproduction_id)}>삭제 확인</button>
      <button type="button" className="btn plain sm" onClick={() => setConfirming(false)}>취소</button>
      {del.error && <span className="small" role="alert">{del.error.message}</span>}
    </span>
  );
}

export function Reproductions({ runId }: { runId: string }) {
  const list = useReproductions(runId);
  const { can } = useSession();
  const [adding, setAdding] = useState(false);
  return (
    <section className="col" aria-labelledby="reproductions-title">
      <div className="sec-head">
        <div className="row"><h2 className="h2" id="reproductions-title">재현 기록</h2><InfoButton title="재현 기록">{REPRODUCTION_INFO}</InfoButton></div>
        {can("evaluation:request") && !adding && <button type="button" className="btn plain" onClick={() => setAdding(true)}>기록 추가</button>}
      </div>
      {adding && <AddForm runId={runId} onDone={() => setAdding(false)} />}
      {list.isPending ? <Loading /> : list.error ? <ErrorBox error={list.error} title="재현 기록을 불러오지 못했습니다" />
        : list.data.length === 0 ? <Empty title="재현 기록이 없습니다" />
        : (
          <div className="tablewrap">
            <table>
              <thead><tr><th className="l">환경</th><th className="l">종류</th><th className="l">결과 실행</th><th className="l">원 실행과 차이</th><th className="l">기록자</th><th className="l">시각</th><th><span className="sr">삭제</span></th></tr></thead>
              <tbody>
                {list.data.map((row) => (
                  <tr key={row.reproduction_id}>
                    <td className="l nowrap" title={row.note || undefined}>{row.environment}</td>
                    <td className="l"><span className={`badge ${KINDS[row.kind].badge}`}>{KINDS[row.kind].label}</span></td>
                    <td className="l nowrap"><ResultCell row={row} /></td>
                    <td className="l"><DiffCell runId={runId} row={row} /></td>
                    <td className="l nowrap">{row.recorded_by ?? <span className="muted">{DASH}</span>}</td>
                    <td className="l nowrap">{dateTime(row.created_at)}</td>
                    <td><DeleteCell runId={runId} row={row} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
    </section>
  );
}
