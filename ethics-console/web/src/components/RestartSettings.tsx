// 실패·중단·일시정지한 평가를 설정을 바꿔 같은 평가 ID로 다시 시작한다. 설명은 i 버튼 모달에 둔다
import { useEffect, useId, useRef, useState } from "react";
import { useRetryEvaluation, useRunConfig } from "../api/hooks.ts";
import type { EvaluationStatus } from "../api/types.ts";
import { dateTime } from "../lib/format.ts";
import { buildRestart, restartDraft, type GenerationFields, type RestartDraft, type RoleDraft, type RoleKey } from "../lib/request.ts";
import { Field, GenerationSettings, RoleModels } from "../pages/EvaluationRequest.tsx";
import { ErrorBox, InfoButton, Loading } from "./common.tsx";

const FIELD_LABELS: Record<string, string> = {
  "model.name": "모델 이름", "model.url": "URL", "model.revision": "revision", "model.timeout_s": "시간 제한",
  "model.extra_body": "extra_body", generation_config: "생성 설정", role_models: "채점·공격·보고서 모델", max_workers: "동시 실행 수",
};

const RESTART_INFO = (<>
  <section>
    <h3>이어서 재실행</h3>
    <p>URL·시간 제한·동시 실행 수만 바꾸면 멈춘 단계부터 이어 갑니다. 끝난 문항 결과는 그대로 둡니다.</p>
  </section>
  <section>
    <h3>처음부터 재실행</h3>
    <p>모델 이름·revision·생성 설정·채점·공격·보고서 모델을 바꾸거나 mock 주소와 실제 주소를 서로 바꾸면 같은 평가 ID에서 요청 검증부터 다시 합니다. 한 평가 안에 조건이 섞이지 않도록 끝난 문항 결과는 지웁니다.</p>
    <p>리더보드에 등록된 결과가 있는 평가는 평가 조건을 바꿀 수 없습니다.</p>
  </section>
  <section>
    <h3>API 키</h3>
    <p>API 키는 저장하지 않습니다. 엔진이 재시작된 뒤에는 다시 입력해야 합니다.</p>
  </section>
  <section>
    <h3>일시정지한 평가</h3>
    <p>지금 실행을 끝내고 새 설정으로 다시 띄웁니다. 이미 보낸 요청의 응답은 버립니다.</p>
  </section>
  <section>
    <h3>기록</h3>
    <p>재실행할 때마다 시각·요청자·바뀐 항목을 실행 기록에 남깁니다.</p>
  </section>
</>);

export function RestartSettings({ status, className = "btn ghost" }: { status: EvaluationStatus; className?: string }) {
  const id = status.evaluation_id;
  const dialog = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<RestartDraft | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const config = useRunConfig(id, open);
  const retry = useRetryEvaluation(id);

  useEffect(() => {
    if (open && config.data && !draft) setDraft(restartDraft(config.data));
  }, [open, config.data, draft]);

  const plan = config.data && draft ? buildRestart(config.data, draft) : null;
  const errors = submitted && plan ? plan.errors : {};
  const set = <K extends keyof RestartDraft>(key: K, value: RestartDraft[K]) =>
    setDraft((current) => current && { ...current, [key]: value });
  const setGeneration = <K extends keyof GenerationFields>(key: K, value: GenerationFields[K]) =>
    setDraft((current) => current && { ...current, [key]: value });
  const setRole = (key: RoleKey, update: Partial<RoleDraft>) =>
    setDraft((current) => current && { ...current, roles: { ...current.roles, [key]: { ...current.roles[key], ...update } } });

  function show() {
    setDraft(null);
    setSubmitted(false);
    retry.reset();
    setOpen(true);
    dialog.current?.showModal();
  }
  function submit() {
    setSubmitted(true);
    if (plan?.body) retry.mutate(plan.body, { onSuccess: () => dialog.current?.close() });
  }
  const restarts = config.data?.restarts ?? [];
  const action = !plan || plan.changed.length === 0 ? "재실행" : plan.revalidate ? "처음부터 재실행" : "이어서 재실행";
  const stopped = status.steps.find((step) => step.state === "failed" || step.state === "cancelled")
    ?? status.steps.find((step) => step.state === "running");

  return <>
    <button type="button" className={className} onClick={show}>설정 변경</button>
    <dialog ref={dialog} className="modal restart-modal" aria-labelledby={headingId}
      onClose={() => setOpen(false)} onCancel={(event) => { if (retry.isPending) event.preventDefault(); }}>
      <div className="modal-body">
        <div className="modal-head">
          <div className="row">
            <h2 className="h2" id={headingId}>재실행 설정</h2>
            <InfoButton title="재실행 설정">{RESTART_INFO}</InfoButton>
          </div>
          <button type="button" className="btn plain sm" disabled={retry.isPending} onClick={() => dialog.current?.close()}>닫기</button>
        </div>
        <div>
          <strong>{status.model_name ?? "평가 실행"}</strong>
          <div className="small muted"><span className="mono">{id}</span>{stopped && <> · 멈춘 단계 {stopped.label}</>}</div>
        </div>
        {config.isPending ? <Loading /> : config.error ? <ErrorBox error={config.error} title="설정을 불러오지 못했습니다" /> : draft && <>
          <div className="restart-fields">
            <Field label="모델 이름" error={errors.modelName} required>
              <input required value={draft.modelName} onChange={(e) => set("modelName", e.target.value)} />
            </Field>
            <Field label="Chat Completions URL" error={errors.modelUrl} required>
              <input required value={draft.modelUrl} onChange={(e) => set("modelUrl", e.target.value)} />
            </Field>
            <Field label="API 키 (선택)">
              <input type="password" autoComplete="off" value={draft.apiKey} onChange={(e) => set("apiKey", e.target.value)} />
            </Field>
            <Field label="revision (선택)">
              <input value={draft.modelRevision} onChange={(e) => set("modelRevision", e.target.value)} />
            </Field>
            <Field label="시간 제한(초)" error={errors.timeoutS}>
              <input inputMode="decimal" value={draft.timeoutS} onChange={(e) => set("timeoutS", e.target.value)} />
            </Field>
            <Field label="동시 실행 수" error={errors.maxWorkers}>
              <input inputMode="numeric" value={draft.maxWorkers} onChange={(e) => set("maxWorkers", e.target.value)} />
            </Field>
          </div>
          <GenerationSettings fields={draft} errors={errors} set={setGeneration} />
          {status.role_models && <RoleModels roles={draft.roles} errors={errors} set={setRole} />}
          {plan && plan.changed.length > 0 && (
            <p className="small" aria-live="polite">
              바뀐 항목 · {plan.changed.map((field) => FIELD_LABELS[field] ?? field).join(", ")}
              {plan.revalidate && <> · <strong>끝난 문항 결과는 지워집니다</strong></>}
            </p>
          )}
          {restarts.length > 0 && (
            <details className="small">
              <summary>재실행 기록 {restarts.length}건</summary>
              <ul>
                {restarts.map((record) => (
                  <li key={record.at}>
                    {dateTime(record.at)} · {record.by ?? "—"} · {record.restart_step === "validate" ? "처음부터" : "이어서"}
                    {(record.changes ?? []).length > 0 && <> · {(record.changes ?? []).map((c) => FIELD_LABELS[c.field] ?? c.field).join(", ")}</>}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>}
        {retry.error && <ErrorBox error={retry.error} title="재실행하지 못했습니다" />}
        <div className="row restart-modal-actions">
          <button type="button" className="btn plain" disabled={retry.isPending} onClick={() => dialog.current?.close()}>취소</button>
          <button type="button" className="btn" disabled={!plan || retry.isPending} onClick={submit}>
            {retry.isPending ? "재실행 중…" : action}
          </button>
        </div>
      </div>
    </dialog>
  </>;
}
