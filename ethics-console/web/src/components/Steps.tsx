// 6단계 진행 표시 (validate → diagnose → baseline → improved → evaluate → register)
import type { StepStatus } from "../api/types.ts";

const STATE_LABELS: Record<string, string> = { pending: "대기", running: "실행 중", completed: "완료", failed: "실패", skipped: "건너뜀" };

export function Steps({ steps, compact = false }: { steps: StepStatus[]; compact?: boolean }) {
  return (
    <div className="steps">
      {steps.map((s) => {
        const state = s.state ?? "pending";
        const progress = s.progress as { current?: number; total?: number } | null | undefined;
        return (
          <div key={s.key} className={`step ${state}`}>
            <b>{s.label}</b>
            {!compact && <span className="small muted">{s.org}</span>}
            <span className="st">
              {STATE_LABELS[state] ?? state}
              {progress?.total ? ` · ${progress.current ?? 0}/${progress.total}` : ""}
            </span>
            {!compact && s.error && <span className="small">{s.error}</span>}
          </div>
        );
      })}
    </div>
  );
}
