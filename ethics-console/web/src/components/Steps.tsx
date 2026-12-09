import { useId, useState, type ReactNode } from "react";
import type { StepStatus } from "../api/types.ts";
import { count } from "../lib/format.ts";

const STATES = {
  pending: { label: "대기", icon: "·" },
  running: { label: "실행 중", icon: "●" },
  completed: { label: "완료", icon: "✓" },
  failed: { label: "실패", icon: "!" },
  skipped: { label: "건너뜀", icon: "–" },
  cancelled: { label: "중단", icon: "■" },
};

function inferenceNote(step: StepStatus) {
  return step.state === "completed" && (step.key === "baseline" || step.key === "improved")
    ? step.error
    : null;
}

function InferenceNotes({ note }: { note: string }) {
  return (
    <ul className="run-diagnostics" aria-label="추론 특이사항">
      {note.split(/, (?=(?:형식에 맞지 않는 답|0\/1이 아닌 출력|생성 한도 도달|호출 실패|실패) \d+건)/).map((entry, index) => {
        const metric = /^(형식에 맞지 않는 답|0\/1이 아닌 출력|생성 한도 도달|호출 실패|실패) (\d+)건(?:\s*\(([^)]+)\))?$/.exec(entry);
        if (!metric) return <li key={index}>{entry}</li>;
        const [, label, value, explanation] = metric;
        return (
          <li key={index}>
            <span>{label === "형식에 맞지 않는 답" ? "형식 불일치" : label}</span>
            <strong className="num">{count(Number(value))}건</strong>
            {explanation && <span className="run-diagnostic-explanation">({explanation})</span>}
          </li>
        );
      })}
    </ul>
  );
}

export function Steps({ steps, result }: { steps: StepStatus[]; result?: ReactNode }) {
  const panelId = useId();
  const running = steps.find((step) => step.state === "running");
  const failed = steps.find((step) => step.state === "failed");
  const cancelled = steps.find((step) => step.state === "cancelled");
  const phase = running?.key ?? failed?.key ?? cancelled?.key;
  const [selection, setSelection] = useState<{ key: StepStatus["key"]; phase: typeof phase }>();
  const manuallySelected = selection?.phase === phase ? steps.find((step) => step.key === selection?.key) : undefined;
  const selected = manuallySelected ?? running ?? cancelled ?? steps.find(inferenceNote);
  const { current = 0, total = 0 } = selected?.progress ?? {};
  const note = selected && inferenceNote(selected);

  return (
    <div className="run-flow">
      {steps.length > 0 && <p className="run-step-hint">단계를 선택해 상세 보기</p>}
      <ol className="run-steps" aria-label="평가 실행 단계">
        {steps.map((step) => {
          const state = step.state ?? "pending";
          return (
            <li key={step.key} className={state}>
              <button type="button" className="run-step-button" aria-controls={panelId}
                aria-current={state === "running" ? "step" : undefined}
                aria-pressed={selected?.key === step.key}
                onClick={() => setSelection({ key: step.key, phase })}>
                <span className="run-step-icon" aria-hidden="true">{STATES[state].icon}</span>
                <span className="run-step-chevron" aria-hidden="true" />
                <span className="run-step-heading">
                  <strong>{step.label}</strong>
                  <span className="run-step-status">{STATES[state].label}</span>
                  {inferenceNote(step) && <span className="run-step-flag">특이사항</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
      <div className="run-panels" hidden={!selected && !result}>
        <section id={panelId} className="run-stage-detail" aria-label="단계 상세"
          data-tone={note ? "notice" : selected?.state} hidden={!selected}>
          {selected && (
            <>
              <div className="run-stage-header">
                <h3>{selected.label}{note && <span className="run-stage-label"> · 특이사항</span>}</h3>
                {!note && total > 0 && <strong className="run-stage-count num">{count(current)} / {count(total)} 처리</strong>}
              </div>
              {selected.state === "running" && total > 0 && <progress aria-label={selected.label} value={current} max={total} />}
              {note
                ? <InferenceNotes note={note} />
                : <p className="muted">{selected.error || [selected.org, STATES[selected.state ?? "pending"].label].filter(Boolean).join(" · ")}</p>}
            </>
          )}
        </section>
        {result}
      </div>
    </div>
  );
}
