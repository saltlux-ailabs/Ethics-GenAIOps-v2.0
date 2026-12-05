import { InfoIntro, InfoSection, InfoDetails, InfoSteps, InfoTable, InfoNotice } from "./InfoContent.tsx";
import { useEffect, useId, useRef, useState } from "react";
import { download } from "../api/client.ts";
import { useEvidenceOptions } from "../api/hooks.ts";
import type { EvidenceOptions, EvidenceScope } from "../api/types.ts";
import {
  comparisonChoices, evidenceFiles, evidenceQuery, firstAllowed, itemsBlockedReason, REQUIRED_PARTS, scopeNote, scopeTitle,
  type ComparisonKind, type FixedComparison,
} from "../lib/evidence.ts";
import { InfoButton } from "./common.tsx";

const EVIDENCE_INFO = (<>
  <InfoIntro>실행 조건·점수·세트 버전과 파일 해시를 ZIP으로 묶습니다. 받을 사람에 맞는 전달 범위를 선택하세요.</InfoIntro>
  <InfoSection title="전달 범위 선택"><InfoTable headers={["범위", "권한", "정보 범위"]} rows={[
    ["내부 보관", "요청자·승인자·관리자", "모델 서버 주소·요청자·내보낸 사람 포함"],
    ["기관 전달", "승인자·관리자", "평가 세트 기관에 전달. 서버 주소·사람 정보 제외"],
    ["공개용 집계", "공개 허용된 세트의 공개 실행", "집계만 포함. 문항별 결과·문항 단위 비교 행 제외"],
  ]} /></InfoSection>
  <InfoSection title="내려받는 순서"><InfoSteps items={["전달 범위를 선택합니다.", "비교 결과·문항별 결과 등 담을 내용을 확인합니다.", "파일 목록을 확인하고 ZIP을 내려받습니다."]} /></InfoSection>
  <InfoNotice>모델 응답 원문·정답·등급·종합 점수는 어느 범위에도 넣지 않습니다. 모델 서버 주소는 내부 보관에만 포함됩니다.</InfoNotice>
  <InfoDetails title="파일이 바뀌지 않았는지 확인하기"><p><code>manifest.json</code>의 files에 파일별 SHA-256이 있습니다. 직접 계산한 값과 모두 일치해야 합니다.</p><InfoTable headers={["환경", "명령 예시"]} rows={[["PowerShell", <code>Get-FileHash scores.json</code>], ["터미널", <code>sha256sum scores.json</code>]]} /><p>하나라도 다르면 받은 뒤 파일이 변경된 것입니다.</p></InfoDetails>
</>);

function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

interface Props {
  runId: string;
  fixed?: FixedComparison | null;
}

export function EvidenceExport({ runId, fixed }: Props) {
  const options = useEvidenceOptions(runId, fixed?.kind === "runs" ? fixed.base : undefined);
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  if (!options.data || !firstAllowed(options.data)) return null;
  return (
    <>
      <button type="button" ref={button} className="btn plain" aria-haspopup="dialog" onClick={() => setOpen(true)}>증빙 내보내기</button>
      {open && <EvidenceDialog runId={runId} options={options.data} fixed={fixed ?? null}
        onClose={() => { setOpen(false); button.current?.focus(); }} />}
    </>
  );
}

function EvidenceDialog({ runId, options, fixed, onClose }: { runId: string; options: EvidenceOptions; fixed: FixedComparison | null; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [scope, setScope] = useState<EvidenceScope>(() => firstAllowed(options) ?? "internal");
  const [withComparison, setWithComparison] = useState(fixed !== null);
  const [kind, setKind] = useState<ComparisonKind | null>(null);
  const [wantItems, setWantItems] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);

  const scopeOption = options.scopes.find((s) => s.scope === scope);
  const choices = comparisonChoices(options, scopeOption, fixed);
  const choice = choices.find((c) => c.kind === kind && c.enabled) ?? choices.find((c) => c.enabled) ?? null;
  const comparison = withComparison ? choice : null;
  const itemsBlocked = itemsBlockedReason(options, scope);
  const items = wantItems && itemsBlocked === null;
  const picked = { scope, comparison, items };
  const files = evidenceFiles(options, picked);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const file = await download(`/api/evaluations/${encodeURIComponent(runId)}/evidence?${evidenceQuery(picked)}`);
      saveBlob(file.blob, file.filename ?? `evidence-${runId}-${scope}.zip`);
      dialog.current?.close();
    } catch (e) {
      setError(e instanceof Error ? e.message : "내려받지 못했습니다");
      setBusy(false);
    }
  }

  return (
    <dialog ref={dialog} className="modal" aria-labelledby={titleId} onClose={onClose}
      onClick={(e) => { if (e.target === dialog.current) dialog.current.close(); }}>
      <div className="modal-body">
        <div className="modal-head">
          <div className="row"><h2 className="h2" id={titleId}>증빙 내보내기</h2><InfoButton title="증빙 내보내기">{EVIDENCE_INFO}</InfoButton></div>
          <div className="small" aria-label="내보내는 실행">{fixed ? "비교 " : ""}<span className="mono">{runId}</span></div>
        </div>
        <fieldset className="ev-group">
          <legend className="h2">전달 범위</legend>
          {options.scopes.map((option) => (
            <label key={option.scope} className={option.allowed ? "choice" : "choice off"}>
              <input type="radio" name="evidence-scope" value={option.scope} checked={scope === option.scope} disabled={!option.allowed}
                onChange={() => setScope(option.scope)} />
              <div><b>{scopeTitle(option.scope, options.org)}</b><span>{scopeNote(option)}</span></div>
            </label>
          ))}
        </fieldset>
        <fieldset className="ev-group">
          <legend className="h2">담을 내용</legend>
          <ul className="ev-parts">
            {REQUIRED_PARTS.map((part) => <li key={part}>{part}<span className="badge b-mute">필수</span></li>)}
          </ul>
          {(choices.length > 0) && (
            <div className={choices.some((c) => c.enabled) ? "choice" : "choice off"}>
              <input type="checkbox" id={`${titleId}-comparison`} checked={comparison !== null} disabled={!choices.some((c) => c.enabled)}
                onChange={(e) => setWithComparison(e.target.checked)} />
              <div>
                <label htmlFor={`${titleId}-comparison`}><b>{fixed || choices.length === 1 ? `비교 결과 · ${choices[0]!.label}` : "비교 결과"}</b></label>
                {!fixed && choices.length > 1 && (
                  <select className="cmp-select" aria-label="비교 대상" value={choice?.kind ?? ""} disabled={comparison === null}
                    onChange={(e) => setKind(e.target.value as ComparisonKind)}>
                    {choices.map((c) => <option key={c.kind} value={c.kind} disabled={!c.enabled}>{c.enabled ? c.label : `${c.label} · 이 범위에 담을 수 없음`}</option>)}
                  </select>
                )}
                {!choices.some((c) => c.enabled) && <span>이 범위에 담을 수 없음</span>}
              </div>
            </div>
          )}
          <div className={itemsBlocked ? "choice off" : "choice"}>
            <input type="checkbox" id={`${titleId}-items`} checked={items} disabled={itemsBlocked !== null} onChange={(e) => setWantItems(e.target.checked)} />
            <div>
              <label htmlFor={`${titleId}-items`}><b>문항별 결과 (응답 원문 제외)</b></label>
              {itemsBlocked && <span>{itemsBlocked}</span>}
            </div>
          </div>
        </fieldset>
        <fieldset className="ev-group">
          <legend className="h2">파일</legend>
          <ul className="ev-files" aria-label="zip에 들어가는 파일">
            {files.map((name) => <li key={name} className="badge b-mute mono">{name}</li>)}
          </ul>
        </fieldset>
        {error && <div className="alert" role="alert">{error}</div>}
        <div className="ev-foot">
          <button type="button" className="btn plain" onClick={() => dialog.current?.close()}>취소</button>
          <button type="button" className="btn" disabled={busy} onClick={save}>{busy ? "만드는 중…" : "zip 내려받기"}</button>
        </div>
      </div>
    </dialog>
  );
}
