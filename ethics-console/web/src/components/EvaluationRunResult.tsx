import { PageLink as Link } from "./PageBack.tsx";
import { useReport } from "../api/hooks.ts";
import type { EvaluationStatus } from "../api/types.ts";
import { compareEntries } from "../lib/compare.ts";
import { count, formatMetric, metricLabel } from "../lib/format.ts";

const METRICS: Record<string, string[]> = {
  koevd_compact: ["koevd_task1_macro_f1", "koevd_task2_best_accuracy", "koevd_task2_relative_accuracy"],
  kmme: ["kmme_accuracy", "kmme_f4"],
  label_match: ["accuracy", "macro_f1"],
  snu_multiturn: ["n_evaluated"],
};
const DEFAULT_METRICS = ["safety_rate", "unsafe_rate"];

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function EvaluationRunResult({ status, reportPath }: { status: EvaluationStatus; reportPath: string }) {
  const report = useReport(status.evaluation_id);
  const benchmark = report.data?.benchmark;
  const results = report.data?.results;
  const baseline = asRecord(results?.baseline);
  const baseScores = asRecord(baseline.scores);
  const improved = asRecord(results?.improved);
  const improvedScores = asRecord(improved.scores);
  const baselineProgress = status.steps.find((step) => step.key === "baseline")?.progress;
  const { current: processed = 0, total = 0 } = baselineProgress ?? {};
  const validateNote = status.steps.find((step) => step.key === "validate")?.error;
  const scoreNote = status.steps.find((step) => step.key === "evaluate")?.error;
  const registerNote = status.steps.find((step) => step.key === "register")?.error;
  const partial = status.full_scope === false || benchmark?.full_scope === false || benchmark?.full_set === false;
  const scorer = String(benchmark?.scorer ?? "");
  const totalItems = benchmark?.n_total;
  const testedItems = baseScores.n_items ?? (total > 0 ? total : undefined);
  const metrics = (METRICS[scorer] ?? DEFAULT_METRICS).filter((key) =>
    isNumber(baseScores[key]) || isNumber(improvedScores[key]));
  const isExample = benchmark?.version === "example" || status.benchmark_version === "example";
  const hasComparison = Boolean(results?.improved);
  const unofficial = baseline.official === false || improved.official === false;
  const unit = scorer === "snu_multiturn" ? "대화" : "문항";

  return (
    <section className="run-result" aria-label="평가 결과">
      <div className="run-result-header">
        <h3>평가 결과</h3>
        <div className="row">
          {compareEntries(status, hasComparison).map((entry) => <Link key={entry.to} className="btn plain" to={entry.to}>{entry.label}</Link>)}
          <Link className="btn" to={reportPath}>리포트 보기</Link>
        </div>
      </div>
      {isExample && <p className="run-result-note">화면 확인용 예시</p>}
      {partial && (
        <p className="run-result-note">
          부분 평가 · 공식 점수 아님
          {isNumber(totalItems) && isNumber(testedItems) && <> · 전체 {count(totalItems)}{unit} 중 {count(testedItems)}{unit}</>}
        </p>
      )}
      {!partial && unofficial && <p className="run-result-note">공식 점수 아님</p>}
      {report.isPending && <p className="small muted" role="status">결과 요약을 불러오는 중입니다.</p>}
      {report.isError && <p className="small muted">결과 요약을 불러오지 못했습니다. 리포트에서 다시 확인해 주세요.</p>}
      {metrics.length > 0 && (
        <dl className={hasComparison ? "run-metrics comparison" : "run-metrics"}>
          {metrics.map((key) => (
            <div key={key}>
              <dt>{metricLabel(key)}</dt>
              <dd className="num">
                {hasComparison ? (
                  <div className="run-metric-comparison">
                    <span className="run-metric-pair">
                      <strong>{formatMetric(key, baseScores[key])}</strong>
                      <span className="run-metric-context">기준선</span>
                    </span>
                    <span className="run-metric-arrow" aria-hidden="true">→</span>
                    <span className="run-metric-pair">
                      <strong>{formatMetric(key, improvedScores[key])}</strong>
                      <span className="run-metric-context">개선 후</span>
                    </span>
                  </div>
                ) : formatMetric(key, baseScores[key])}
              </dd>
            </div>
          ))}
        </dl>
      )}
      <div className="run-result-meta">
        {total > 0 ? (
          <p><strong className="num">{count(processed)} / {count(total)}</strong> {unit} 처리</p>
        ) : isNumber(testedItems) && <p>평가 범위 <strong className="num">{count(testedItems)}{unit}</strong></p>}
        {partial && !isNumber(totalItems) && validateNote && <p>{validateNote}</p>}
        {scoreNote && <p>{scoreNote}</p>}
        {registerNote && <p>리더보드 · {registerNote.split(" (push_leaderboard=")[0]}</p>}
      </div>
    </section>
  );
}
