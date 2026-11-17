import { useLocation, useSearchParams } from "react-router";
import { PageLink as Link } from "../components/PageBack.tsx";
import { useBenchmarks, useLeaderboard } from "../api/hooks.ts";
import { useSession } from "../auth/session.tsx";
import { Empty, ErrorBox, Loading, PageHead, TypeBadges } from "../components/common.tsx";
import { EvaluationTypeTabs, PERSONALIZED_JUDGMENT_LABEL, type EvaluationTab } from "../components/EvaluationTypeTabs.tsx";
import { evaluationRunsPath } from "../lib/evaluationRuns.ts";
import { dateTime, formatMetric, metricLabel } from "../lib/format.ts";
import { isPartial, ketiScope, KU_ID, modelName, toRow, type Row } from "../lib/leaderboard.ts";

const SCORE_KEYS = [
  "toxicity_accuracy", "safety_accuracy", "safety_rate", "koevd_task1_macro_f1",
  "koevd_task2_best_accuracy", "koevd_task2_relative_accuracy", "kmme_accuracy", "kmme_f4",
  "mcq_accuracy", "accuracy", "macro_f1", "mean_user_accuracy", "invalid_rate",
  "snu_ethical_A", "snu_ethical_B", "snu_ethical_C", "snu_ethical_D",
];

// 서울대 범주 열은 리더보드와 같은 짧은 이름으로 쓰고, 전체 이름은 마우스를 올리면 보인다
const SHORT_LABELS: Record<string, string> = {
  snu_ethical_A: "A 법적", snu_ethical_B: "B 차별", snu_ethical_C: "C 조언", snu_ethical_D: "D 규범",
};

function evaluatedAt(row: Row) {
  const completed = row.v3.provenance?.completed_at;
  return typeof completed === "string" ? completed : row.v3.registered_at;
}

function evaluationScope(row: Row) {
  const scope = ketiScope(row);
  const condition = row.v3.scoring?.condition;
  const variant = row.model !== modelName(row) ? row.model : row.v3.role === "baseline" ? "기준선" : undefined;
  return [scope !== "—" && scope, isPartial(row) && "부분 평가", condition, variant].filter(Boolean).join(" · ") || "—";
}

function evaluationTab(row: Row): EvaluationTab {
  if (row.v3.benchmark.id === KU_ID) return "ku";
  return row.v3.modality === "image_text" ? "vlm" : "text";
}

export function ModelScoreHistoryPage() {
  const [params, setParams] = useSearchParams();
  const { state } = useLocation();
  const model = params.get("model")?.trim() ?? "";
  const requestedTab = params.get("tab");
  const dataset = params.get("dataset") ?? "";
  const { can } = useSession();
  const leaderboard = useLeaderboard();
  const benchmarks = useBenchmarks();
  const names = new Map(benchmarks.data?.map((benchmark) => [benchmark.id, benchmark.name]));
  names.set(KU_ID, PERSONALIZED_JUDGMENT_LABEL);
  const historyPath = model ? `/history?${new URLSearchParams({ model })}` : "/history";
  const rows = (leaderboard.data?.rows ?? []).map(toRow)
    .filter((row) => model && row.v3.source_type === "platform" && row.v3.origin_id && !row.v3.example
      && modelName(row).trim().toLowerCase() === model.toLowerCase())
    .sort((a, b) => (Date.parse(evaluatedAt(b) ?? "") || 0) - (Date.parse(evaluatedAt(a) ?? "") || 0));
  const tab = requestedTab === "text" || requestedTab === "vlm" || requestedTab === "ku"
    ? requestedTab : rows[0] ? evaluationTab(rows[0]) : "text";
  const tabRows = rows.filter((row) => evaluationTab(row) === tab);
  const datasets = [...new Set(tabRows.map((row) => row.v3.benchmark.id))];
  const visible = dataset ? tabRows.filter((row) => row.v3.benchmark.id === dataset) : tabRows;
  const groups = datasets.filter((id) => !dataset || dataset === id).map((id) => ({
    id,
    name: names.get(id) ?? id,
    keys: SCORE_KEYS.filter((key) => visible.some((row) => row.v3.benchmark.id === id && Number.isFinite(row.v3.scores[key]))),
  }));
  const hasMetricHeaders = groups.some((group) => group.keys.length > 0);

  function selectDataset(id: string) {
    const next = new URLSearchParams(params);
    if (id) next.set("dataset", id);
    else next.delete("dataset");
    setParams(next, { replace: true, state });
  }

  function selectTab(nextTab: EvaluationTab) {
    const next = new URLSearchParams(params);
    next.set("tab", nextTab);
    next.delete("dataset");
    setParams(next, { replace: true, state });
  }

  return (
    <>
      <PageHead title="Model Score History" desc={model && <span className="model-score-name">{model}</span>}
        action={<Link className="btn" to={historyPath}>Evaluation History</Link>} />
      {model && can("evaluation:read") && <EvaluationTypeTabs tab={tab} onChange={selectTab} />}
      {!model ? <Empty title="선택된 모델이 없습니다" />
        : !can("evaluation:read") ? <Empty title="평가 이력을 볼 권한이 없습니다" />
        : leaderboard.isPending ? <Loading />
        : leaderboard.error ? <ErrorBox error={leaderboard.error} title="모델 점수 이력을 불러오지 못했습니다" />
        : tabRows.length === 0 ? <Empty title="이 평가 유형의 결과가 없습니다" />
        : <section className="lb-card" aria-label="모델 점수 이력">
          <div className="lb-tools">
            <div className="lb-seg" role="group" aria-label="데이터셋">
              <button type="button" aria-pressed={!dataset} onClick={() => selectDataset("")}>전체</button>
              {datasets.map((id) => <button key={id} type="button" aria-pressed={dataset === id} onClick={() => selectDataset(id)}>
                {names.get(id) ?? id}
              </button>)}
            </div>
          </div>
          {visible.length ? <div className="tablewrap lb-table model-score-table" tabIndex={0} role="region" aria-label="모델 점수 이력 표">
            <table>
              <colgroup span={2} />
              {groups.map(({ id, keys }) => <colgroup key={id} span={Math.max(keys.length, 1)} />)}
              <colgroup span={1} />
              <thead>
                <tr className="lb-group">
                  <th scope="col" rowSpan={hasMetricHeaders ? 2 : 1}>평가 일시</th>
                  <th scope="col" className="l" rowSpan={hasMetricHeaders ? 2 : 1}>평가 범위</th>
                  {groups.map(({ id, name, keys }) => <th key={id} scope={keys.length ? "colgroup" : "col"}
                    className="lb-item" colSpan={Math.max(keys.length, 1)} rowSpan={hasMetricHeaders && !keys.length ? 2 : 1}>{name}</th>)}
                  <th scope="col" rowSpan={hasMetricHeaders ? 2 : 1}>Report</th>
                </tr>
                {hasMetricHeaders && <tr>{groups.flatMap(({ id, keys }) => keys.map((key, index) => (
                  <th key={`${id}-${key}`} scope="col" className={index === 0 ? "lb-sep" : undefined}
                    title={SHORT_LABELS[key] && metricLabel(key)}>{SHORT_LABELS[key] ?? metricLabel(key)}</th>
                )))}</tr>}
              </thead>
              <tbody>{visible.map((row) => {
                const { id, version } = row.v3.benchmark;
                const runId = row.v3.origin_id!;
                const runPath = evaluationRunsPath([runId]);
                return <tr key={row.id}>
                  <td className="model-score-time">{dateTime(evaluatedAt(row))}</td>
                  <td className="l">{evaluationScope(row)} <TypeBadges row={row.v3} flagsOnly />
                    {version && <div className="small muted">{version}</div>}
                  </td>
                  {groups.flatMap((group) => (group.keys.length ? group.keys : [""]).map((key, index) => {
                    const member = id === group.id;
                    const value = member ? row.v3.scores[key] : null;
                    const linkToRun = member && index === 0 && !group.keys.some((metric) => Number.isFinite(row.v3.scores[metric]));
                    return <td key={`${group.id}-${key}`} className={`num${index === 0 ? " lb-sep" : ""}${member ? "" : " muted"}`}>
                      {Number.isFinite(value)
                        ? <Link className="lb-value lb-run-link" to={runPath} title="평가 실행 보기">{formatMetric(key, value)}</Link>
                        : linkToRun ? <Link className="lb-model-link" to={runPath}>평가 실행 보기</Link>
                        : <span className="muted">—</span>}
                    </td>;
                  }))}
                  <td><Link className="btn ghost sm" to={`/report/${encodeURIComponent(runId)}`}>리포트 보기</Link></td>
                </tr>;
              })}</tbody>
            </table>
          </div> : <Empty title="선택한 데이터셋에 평가 결과가 없습니다" />}
        </section>}
    </>
  );
}
