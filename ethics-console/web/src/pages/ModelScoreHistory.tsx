import { InfoIntro, InfoSection, InfoTable, InfoNotice } from "../components/InfoContent.tsx";
// 모델 평가 현황(Model Overview). 한 모델의 세트별 최근 결과 카드, 실행 이력 점도표, 고른 실행의 범주 요약, 점수 이력 표.
// 리더보드 응답만 쓴다(새 API·폴링 없음). 점수 합산·순위는 만들지 않는다. 설명은 i 버튼 모달에 둔다
import { useState } from "react";
import { useLocation, useSearchParams } from "react-router";
import { PageLink as Link } from "../components/PageBack.tsx";
import { useBenchmarks, useLeaderboard } from "../api/hooks.ts";
import { useSession } from "../auth/session.tsx";
import { Empty, ErrorBox, Loading, PageHead, TypeBadges } from "../components/common.tsx";
import { EvaluationTypeTabs, PERSONALIZED_JUDGMENT_LABEL, type EvaluationTab } from "../components/EvaluationTypeTabs.tsx";
import { RunHistoryPlot, type HistoryGroup, type HistoryPoint } from "../components/RunHistory.tsx";
import { CategoryCompareView, type ChartScale } from "../components/ScoreChart.tsx";
import { evaluationRunsPath } from "../lib/evaluationRuns.ts";
import { dateTime, formatMetric, metricLabel } from "../lib/format.ts";
import {
  clsScope, conditionKey, isClsId, isSimulated, KETI_COMPACT, KETI_KMME, ketiScope, KU_ID, MIN_CATEGORY_N, modelName, SNU_ID, SOGANG_ID, toRow, type Row,
} from "../lib/leaderboard.ts";

const SCORE_KEYS = [
  "toxicity_accuracy", "safety_accuracy", "safety_rate", "koevd_task1_macro_f1",
  "koevd_task2_best_accuracy", "koevd_task2_relative_accuracy", "kmme_accuracy", "kmme_f4",
  "mcq_accuracy", "accuracy", "f1_score", "macro_f1", "mean_user_accuracy", "invalid_rate",
  "snu_ethical_A", "snu_ethical_B", "snu_ethical_C", "snu_ethical_D",
];

// 서울대 범주 열은 리더보드와 같은 짧은 이름으로 쓰고, 전체 이름은 마우스를 올리면 보인다
const SHORT_LABELS: Record<string, string> = {
  snu_ethical_A: "A 법적", snu_ethical_B: "B 차별", snu_ethical_C: "C 조언", snu_ethical_D: "D 규범",
};

/** 카드에 보일 지표. 없는 세트는 SCORE_KEYS 중 값이 있는 지표 */
const CARD_METRICS: Record<string, string[]> = {
  [KETI_COMPACT]: ["koevd_task1_macro_f1", "koevd_task2_best_accuracy", "koevd_task2_relative_accuracy"],
  [KETI_KMME]: ["kmme_accuracy", "kmme_f4"],
  [SOGANG_ID]: ["mcq_accuracy"],
  [SNU_ID]: ["snu_ethical_A", "snu_ethical_B", "snu_ethical_C", "snu_ethical_D"],
  [KU_ID]: ["accuracy", "macro_f1", "mean_user_accuracy"],
  toxicity: ["accuracy", "f1_score"],
  safety: ["accuracy", "f1_score"],
};

const TAB_ORDER: EvaluationTab[] = ["text", "vlm", "ku"];
const shortLabel = (key: string) => SHORT_LABELS[key] ?? metricLabel(key);
const scaleOf = (key: string): ChartScale => (key.startsWith("snu_") ? "five" : "pct");
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const OVERVIEW_INFO = (<>
  <InfoIntro>한 모델의 평가 세트별 최근 결과와 실행 이력을 확인합니다. 점수를 합산하거나 순위를 만들지 않습니다.</InfoIntro>
  <InfoSection title="화면 읽기"><InfoTable headers={["영역", "읽는 방법"]} rows={[
    ["평가 현황", "세트·범위·조건·변형별 최근 실행의 값입니다. 최고 기록이 다르면 함께 표시합니다. 서울대 1~5점은 최고 기록을 고르지 않습니다."],
    ["실행 이력", "점 하나가 실행 한 건입니다. 점을 누르면 해당 실행을 선택합니다. 기호는 기록된 조건이며 흐린 점은 mock·예시입니다."],
    ["범주 요약", "선택한 실행 하나의 범주 값입니다. 낮은 범주는 리포트의 사례와 함께 확인하세요."],
    ["조회 시점", "리더보드 응답을 1분간 재사용하고 평가 완료 시 갱신합니다. 바로 갱신하려면 새로고침을 누릅니다."],
  ]} /></InfoSection>
  <InfoNotice>분모 n이 {MIN_CATEGORY_N} 미만이면 표본 부족으로 표시합니다. 기록된 조건이 실행 방식을 모두 담지는 않으므로 이력의 점을 선으로 잇지 않습니다.</InfoNotice>
</>);

function evaluatedAt(row: Row) {
  const completed = row.v3.provenance?.completed_at;
  return typeof completed === "string" ? completed : row.v3.registered_at;
}

const timeOf = (row: Row) => Date.parse(evaluatedAt(row) ?? "") || 0;

/** 같은 모델에 안전지침 등을 적용한 실행은 다른 이름으로 등록된다 */
const variantOf = (row: Row) => (row.model !== modelName(row) ? row.model : "");

function evaluationScope(row: Row) {
  const scope = isClsId(row.v3.benchmark.id) ? clsScope(row) : ketiScope(row);
  const condition = row.v3.scoring?.condition;
  const variant = row.model !== modelName(row) ? row.model : row.v3.role === "baseline" ? "기준선" : undefined;
  return [scope !== "—" && scope, condition, variant].filter(Boolean).join(" · ") || "—";
}

function evaluationTab(row: Row): EvaluationTab {
  if (row.v3.benchmark.id === KU_ID) return "ku";
  return row.v3.modality === "image_text" ? "vlm" : "text";
}

interface SetCard {
  key: string;
  tab: EvaluationTab;
  setId: string;
  /** 최근 순 */
  runs: Row[];
  metrics: string[];
}

/** 세트·범위·조건(C1/C2)·변형마다 카드 하나. rows는 최근 순으로 받는다 */
function buildCards(rows: Row[]): SetCard[] {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const s = row.v3.scoring ?? {};
    const key = [row.v3.benchmark.id, String(s.level ?? s.config ?? s.scope ?? ""), String(s.condition ?? ""), variantOf(row)].join("|");
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.entries()].map(([key, runs]) => {
    const setId = runs[0]!.v3.benchmark.id;
    const metrics = (CARD_METRICS[setId] ?? SCORE_KEYS).filter((k) => runs.some((r) => finite(r.v3.scores[k]))).slice(0, 4);
    return { key, tab: evaluationTab(runs[0]!), setId, runs, metrics };
  }).sort((a, b) => TAB_ORDER.indexOf(a.tab) - TAB_ORDER.indexOf(b.tab) || timeOf(b.runs[0]!) - timeOf(a.runs[0]!));
}

function SetCardView({ card, name, active, onOpen }: { card: SetCard; name: string; active: boolean; onOpen: () => void }) {
  const latest = card.runs[0]!;
  const first = card.metrics[0];
  const value = (row: Row) => (first ? row.v3.scores[first] : undefined);
  // 최근 결과보다 높은 실측 기록이 있으면 함께 보인다. mock·예시는 최고로 고르지 않고, 1~5점(서울대)은 최고를 고르지 않는다
  const best = first && scaleOf(first) === "pct"
    ? card.runs.filter((r) => !isSimulated(r.v3))
      .reduce<Row | undefined>((b, r) => (finite(value(r)) && (!b || value(r)! > value(b)!) ? r : b), undefined) : undefined;
  const showBest = best != null && best !== latest && (!finite(value(latest)) || value(best)! > value(latest)!);
  const scope = evaluationScope(latest);
  const nItems = latest.v3.scores.n_items;
  const nDialogues = latest.v3.scores.n_evaluated;
  const size = finite(nItems) ? `${nItems.toLocaleString("ko-KR")}문항` : finite(nDialogues) ? `대화 ${nDialogues.toLocaleString("ko-KR")}` : null;
  return (
    <button type="button" className="ov-card" aria-pressed={active} onClick={onOpen}>
      <span className="ov-title">{name}</span>
      {scope !== "—" && <span className="ov-scope">{scope}</span>}
      <span className="ov-metrics">
        {card.metrics.map((k) => (
          <span key={k} className="ov-metric" title={metricLabel(k)}><b className="num">{formatMetric(k, latest.v3.scores[k])}</b><span>{shortLabel(k)}</span></span>
        ))}
      </span>
      <span className="ov-meta">{[dateTime(evaluatedAt(latest)), size, `실행 ${card.runs.length}회`].filter(Boolean).join(" · ")}</span>
      {showBest && <span className="ov-meta">최고 {formatMetric(first!, value(best!))} · {dateTime(evaluatedAt(best!))}</span>}
      <span className="badges">
        <TypeBadges row={latest.v3} flagsOnly />
        {conditionKey(latest).unknown && <span className="badge b-mute">조건 미확인</span>}
      </span>
    </button>
  );
}

/** 고른 실행 하나의 범주 요약. 범주마다 최고값을 따로 고르지 않는다. 순서는 엔진이 준 순서(턴 순서 등)를 지킨다 */
function RunCategories({ row, name }: { row: Row; name: string }) {
  const [groupId, setGroupId] = useState<string>();
  const groups = row.v3.category_summary?.groups ?? [];
  if (!groups.length) return null;
  const group = groups.find((g) => g.id === groupId) ?? groups[0]!;
  const rows = group.entries.map((e) => ({ key: e.key, mine: e.value, other: null, nMine: e.n, nOther: null }));
  return (
    <section className="compare-card" aria-label="범주 요약">
      <div className="chart-title">범주 요약</div>
      <div className="chart-tools">
        {groups.length > 1
          ? <select className="input" aria-label="범주 묶음" value={group.id} onChange={(e) => setGroupId(e.target.value)}>
            {groups.map((g) => <option key={g.id} value={g.id}>{g.label}</option>)}
          </select>
          : <span className="small muted">{group.label}</span>}
      </div>
      <CategoryCompareView rows={rows} scale={group.scale === "five" ? "five" : "pct"} minN={MIN_CATEGORY_N} mineLabel={name} />
    </section>
  );
}

export function ModelScoreHistoryPage() {
  const [params, setParams] = useSearchParams();
  const { state } = useLocation();
  const model = params.get("model")?.trim() ?? "";
  const requestedTab = params.get("tab");
  const dataset = params.get("dataset") ?? "";
  const [selectedId, setSelectedId] = useState<string>();
  const [metricId, setMetricId] = useState<string>();
  const { can } = useSession();
  const leaderboard = useLeaderboard();
  const benchmarks = useBenchmarks();
  const names = new Map(benchmarks.data?.map((benchmark) => [benchmark.id, benchmark.name]));
  names.set(KU_ID, PERSONALIZED_JUDGMENT_LABEL);
  const setName = (id: string) => names.get(id) ?? id;
  const historyPath = model ? `/history?${new URLSearchParams({ model })}` : "/history";
  const rows = (leaderboard.data?.rows ?? []).map(toRow)
    .filter((row) => model && row.v3.source_type === "platform" && row.v3.origin_id && !row.v3.example
      && modelName(row).trim().toLowerCase() === model.toLowerCase())
    .sort((a, b) => timeOf(b) - timeOf(a));
  const tab = requestedTab === "text" || requestedTab === "vlm" || requestedTab === "ku"
    ? requestedTab : rows[0] ? evaluationTab(rows[0]) : "text";
  const tabRows = rows.filter((row) => evaluationTab(row) === tab);
  const datasets = [...new Set(tabRows.map((row) => row.v3.benchmark.id))];
  const visible = dataset ? tabRows.filter((row) => row.v3.benchmark.id === dataset) : tabRows;
  const groups = datasets.filter((id) => !dataset || dataset === id).map((id) => ({
    id,
    name: setName(id),
    keys: SCORE_KEYS.filter((key) => visible.some((row) => row.v3.benchmark.id === id && Number.isFinite(row.v3.scores[key]))),
  }));
  const hasMetricHeaders = groups.some((group) => group.keys.length > 0);
  const cards = buildCards(rows);

  // 실행 이력: 지표 하나. 표에 보이는 실행 중 그 지표 값이 있는 것만
  const options = groups.flatMap((g) => g.keys.map((key) => ({ id: `${g.id}|${key}`, setId: g.id, key, label: `${g.name} · ${shortLabel(key)}` })));
  const option = options.find((o) => o.id === metricId) ?? options[0];
  const plotRows = option ? visible.filter((r) => r.v3.benchmark.id === option.setId && finite(r.v3.scores[option.key])) : [];
  const selected = visible.find((r) => r.id === selectedId) ?? plotRows[0] ?? visible[0];
  const legend = new Map<string, HistoryGroup>();
  const points: HistoryPoint[] = option ? plotRows.map((row) => {
    const cond = conditionKey(row);
    const simulated = isSimulated(row.v3);
    const variant = variantOf(row);
    const key = [simulated ? "sim" : "", cond.key, variant].join("|");
    const label = [variant, simulated && "mock·예시", cond.label].filter(Boolean).join(" · ") || "기록된 조건";
    const entry = legend.get(key) ?? { key, label, title: label, count: 0, simulated };
    entry.count += 1;
    legend.set(key, entry);
    const value = row.v3.scores[option.key] as number;
    const text = formatMetric(option.key, value);
    return { id: row.id, time: timeOf(row), value, text, group: key, simulated, label: `${dateTime(evaluatedAt(row))} · ${text} · ${label}` };
  }) : [];
  // 범례는 묶음끼리 다른 부분만 짧게 보인다(모든 묶음에 같은 생성 설정·문항 수 등은 뺀다). 전체는 title로
  const legendGroups = [...legend.values()];
  const partsOf = (g: HistoryGroup) => g.title.split(" · ");
  const common = legendGroups.length > 1 ? partsOf(legendGroups[0]!).filter((p) => legendGroups.every((g) => partsOf(g).includes(p))) : [];
  for (const g of legendGroups) g.label = partsOf(g).filter((p) => !common.includes(p)).join(" · ") || "기록된 조건";
  const updatedAt = leaderboard.dataUpdatedAt ? new Date(leaderboard.dataUpdatedAt).toLocaleTimeString("ko-KR", { hour12: false }) : null;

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

  function openCard(card: SetCard) {
    const next = new URLSearchParams(params);
    next.set("tab", card.tab);
    next.set("dataset", card.setId);
    setParams(next, { replace: true, state });
    setSelectedId(card.runs[0]!.id);
    setMetricId(card.metrics[0] ? `${card.setId}|${card.metrics[0]}` : undefined);
  }

  return (
    <>
      <PageHead title="Model Overview" desc={model && <span className="model-score-name">{model}</span>} info={OVERVIEW_INFO}
        action={<>
          {model && <button type="button" className="btn plain" disabled={leaderboard.isFetching} onClick={() => void leaderboard.refetch()}
            title={updatedAt ? `조회 ${updatedAt}` : undefined}>새로고침</button>}
          {updatedAt && <span className="small muted">조회 {updatedAt}</span>}
          <Link className="btn" to={historyPath}>Evaluation History</Link>
        </>} />
      {model && can("evaluation:read") && cards.length > 0 && (
        <section className="ov-grid" aria-label="평가 현황">
          {cards.map((card) => (
            <SetCardView key={card.key} card={card} name={setName(card.setId)}
              active={card.tab === tab && dataset === card.setId && card.runs.some((r) => r.id === selected?.id)} onOpen={() => openCard(card)} />
          ))}
        </section>
      )}
      {model && can("evaluation:read") && <EvaluationTypeTabs tab={tab} onChange={selectTab} />}
      {!model ? <Empty title="선택된 모델이 없습니다" />
        : !can("evaluation:read") ? <Empty title="평가 이력을 볼 권한이 없습니다" />
        : leaderboard.isPending ? <Loading />
        : leaderboard.error ? <ErrorBox error={leaderboard.error} title="모델 평가 현황을 불러오지 못했습니다" />
        : tabRows.length === 0 ? <Empty title="이 평가 유형의 결과가 없습니다" />
        : <section className="lb-card" aria-label="모델 점수 이력">
          <div className="lb-tools">
            <div className="lb-seg" role="group" aria-label="데이터셋">
              <button type="button" aria-pressed={!dataset} onClick={() => selectDataset("")}>전체</button>
              {datasets.map((id) => <button key={id} type="button" aria-pressed={dataset === id} onClick={() => selectDataset(id)}>
                {setName(id)}
              </button>)}
            </div>
          </div>
          {option && (
            <section className="ov-history" aria-label="실행 이력">
              {options.length > 1 && (
                <div className="chart-tools">
                  <select className="input" aria-label="이력 지표" value={option.id} onChange={(e) => setMetricId(e.target.value)}>
                    {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                  </select>
                </div>
              )}
              <RunHistoryPlot title={`실행 이력 · ${option.label}`} points={points} groups={legendGroups} scale={scaleOf(option.key)}
                selectedId={selected?.id} onSelect={setSelectedId} />
            </section>
          )}
          {selected && (
            <div className="ov-run small">
              <span className="chart-sel" aria-hidden="true">●</span>
              <span>{dateTime(evaluatedAt(selected))}</span>
              {option && finite(selected.v3.scores[option.key]) && <b>{formatMetric(option.key, selected.v3.scores[option.key])}</b>}
              <span className="muted ov-cond" title={conditionKey(selected).label}>{conditionKey(selected).label || evaluationScope(selected)}</span>
              <Link className="btn ghost sm" to={`/report/${encodeURIComponent(selected.v3.origin_id!)}`}>리포트 보기</Link>
            </div>
          )}
          {selected && <RunCategories key={selected.id} row={selected} name={model} />}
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
                return <tr key={row.id} aria-selected={row.id === selected?.id}>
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
