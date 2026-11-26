import { InfoIntro, InfoSection, InfoDetails, InfoSteps, InfoTable, InfoNotice } from "../components/InfoContent.tsx";
import { useRef, useState, type ReactNode, type RefObject } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { ApiError } from "../api/client.ts";
import { useBenchmarks, useCompare, useCompareItem, type CompareTarget } from "../api/hooks.ts";
import type { CompareCondition, CompareCount, CompareItem, CompareResult, CompareRow, CompareRun } from "../api/types.ts";
import { Empty, ErrorBox, Loading, PageHead } from "../components/common.tsx";
import { EvidenceExport } from "../components/EvidenceExport.tsx";
import { PageLink as Link } from "../components/PageBack.tsx";
import {
  CHANGES, canOpenOutput, changedValues, comparePath, CONDITION_STATES, conditionLabel, conditionText, defaultFilter, excerptMeta, filterCounts,
  filterRows, FILTERS, groupCounts, intervalText, invalidOf, itemId, metricDirection, metricNameInTask, outcomeLabels, runsPathOf, scorerOf,
  sortRows, splitConditions, taskCounts, taskLabel, VERDICTS, verdictChips, type ChangeFilter, type ListFilter,
} from "../lib/compare.ts";
import { DASH, count, dateTime, pct, pp } from "../lib/format.ts";
import { scopeLabel } from "../lib/leaderboard.ts";

const PAGE_SIZE = 50;
const reportPath = (id: string) => `/report/${encodeURIComponent(id)}`;

const COMPARE_INFO = (<>
  <InfoIntro>같은 평가 세트의 두 실행을 문항별로 맞대어 봅니다. 바뀐 조건·점수 차이·문항 변화·두 출력을 함께 확인하세요.</InfoIntro>
  <InfoSection title="비교하는 순서"><InfoSteps items={["Evaluation History에서 두 실행을 선택합니다.", "먼저 시작한 실행이 기준, 나중 실행이 비교입니다. ‘기준·비교 바꾸기’로 뒤집을 수 있습니다.", "판정과 실행 조건을 먼저 확인한 뒤 지표·문항 변화를 읽습니다."]} /><p>개선 기법을 쓴 평가는 개선 출력을 비교합니다. 한 실행의 개선 전·후 비교는 기준선 출력과 개선 출력을 맞댑니다.</p></InfoSection>
  <InfoSection title="비교 판정"><InfoTable headers={["판정", "조건·읽는 방법"]} rows={[
    ["비교 가능", "세트·범위·문항이 같고 바뀐 조건이 하나 이하이며 모델 버전이 기록된 비교입니다."],
    ["확인 필요", "모델 버전 기록이 없거나 바뀐 조건이 둘 이상입니다. 원인을 하나로 좁혀 읽지 마세요. 옆 칩에서 이유를 확인합니다."],
    ["비교 불가", "세트·채점 방식·범위·문항 집합이 다릅니다. 조건표만 표시하고 문항 변화는 계산하지 않습니다."],
  ]} /></InfoSection>
  <InfoSection title="문항 변화 읽기"><InfoTable headers={["변화", "기준 → 비교"]} rows={[["나빠짐", "정답 → 오답 또는 형식 오류"], ["좋아짐", "오답·형식 오류 → 정답"], ["그대로 맞음", "두 실행 모두 정답"], ["그대로 틀림", "두 실행 모두 오답. 형식 오류 포함"], ["결과 없음", "호출·판정 실패 등으로 한쪽 결과가 없음. 위 네 가지에서 제외"]]} /><InfoNotice>형식 오류는 답을 지정 형식으로 읽지 못한 경우입니다. 기준에서 정답이었다면 ‘나빠짐’에 포함됩니다. 지표 표의 ‘기준 → 비교’는 실행별 형식 오류 수입니다.</InfoNotice></InfoSection>
  <InfoSection title="지표와 구간"><p><strong>Δ = 비교 − 기준</strong>입니다. 같은 문항끼리 짝지은 차이를 봅니다.</p><InfoDetails title="95% 구간과 좋아짐·나빠짐 배지"><ul><li>정답 비율 차이의 95% 구간이 0을 지나지 않을 때만 좋아짐·나빠짐 배지를 표시합니다.</li><li>0을 지나면 우연한 차이일 수 있습니다.</li><li>Macro F1처럼 구간을 계산하지 않는 지표에는 배지를 붙이지 않습니다.</li></ul></InfoDetails></InfoSection>
  <InfoSection title="Evaluation Runs와의 차이"><InfoTable headers={["화면", "목적"]} rows={[["Evaluation Runs", "실행별 진행 단계·점수 요약·재실행·삭제"], ["Run Comparison", "두 실행의 조건·지표·문항·출력 차이. 진행·재시도·삭제 기능 없음"]]} /></InfoSection>
</>);

function RunCard({ run, label, tone, setName, changes }: { run: CompareRun; label: string; tone: string; setName: string; changes: string[] }) {
  const detail = [setName, run.scope && scopeLabel(run.scope), `${count(run.n_items)}문항`].filter(Boolean).join(" · ");
  return (
    <div className="box cmp-card">
      <div className="row">
        <span className={`badge ${tone}`}>{label}</span>
        {run.role === "improved" && <span className="badge b-mute">개선 출력</span>}
      </div>
      <b className="cmp-card-name">{run.model_name ?? "(모델 이름 없음)"}</b>
      {run.model_revision && <div><span className="badge b-mute" title="모델 버전">{run.model_revision}</span></div>}
      <div className="small muted">{detail}</div>
      {changes.length > 0 && <div className="badges">{changes.map((text) => <span key={text} className="badge b-imp">{text}</span>)}</div>}
      <details className="cmp-run-details"><summary>실행 상세</summary><div className="col small">
        <span className="muted">{dateTime(run.created_at)}</span>
        <span className="mono muted">{run.evaluation_id}</span>
        {run.model_host && <span className="muted">{run.model_host}</span>}
        <Link className="link-btn" to={reportPath(run.evaluation_id)} aria-label={`${label} 리포트`}>리포트 보기</Link>
      </div></details>
    </div>
  );
}

function Verdict({ result }: { result: CompareResult }) {
  const { verdict, pairing } = result;
  const state = VERDICTS[verdict.state];
  const tones = { mute: "b-mute", warn: "b-imp", bad: "b-bad" } as const;
  return (
    <div className="box cmp-verdict" data-state={verdict.state} role="status">
      <div className="row">
        <span className={`badge cmp-verdict-badge ${state.badge}`}>{state.label}</span>
        {verdictChips(verdict, result.counts).map((chip) => <span key={chip.text} className={`badge cmp-chip ${tones[chip.tone]}`}>{chip.text}</span>)}
      </div>
      <span className="small muted">
        {verdict.state === "incomparable" ? `겹치는 문항 ${count(pairing.n_paired)}개` : `짝지은 문항 ${count(pairing.n_paired)} / ${count(Math.max(pairing.n_base, pairing.n_cand))}`}
      </span>
    </div>
  );
}

function Cell({ row, side }: { row: CompareCondition; side: "base" | "cand" }) {
  const value = row[side];
  if (row.state === "not_applicable") return <span className="muted">{DASH}</span>;
  if (value === null || value === undefined) return <span className="muted">기록 없음</span>;
  return <>{conditionText(row.key, value)}</>;
}

function Conditions({ rows }: { rows: CompareCondition[] }) {
  const [all, setAll] = useState(false);
  const { lead, rest } = splitConditions(rows);
  const shown = all ? [...lead, ...rest] : lead;
  return (
    <section className="col" aria-labelledby="cmp-conditions">
      <h2 className="h2" id="cmp-conditions">실행 조건</h2>
      {shown.length > 0 && (
        <div className="tablewrap">
          <table>
            <thead><tr><th className="l">조건</th><th className="l">기준</th><th className="l">비교</th><th>상태</th></tr></thead>
            <tbody>
              {shown.map((row) => {
                const state = CONDITION_STATES[row.state];
                return (
                  <tr key={row.key} className={row.state === "different" ? "cmp-changed" : undefined}>
                    <td className="l">{row.state === "different" ? <b>{conditionLabel(row)}</b> : conditionLabel(row)}</td>
                    <td className="l"><Cell row={row} side="base" /></td>
                    <td className="l"><Cell row={row} side="cand" /></td>
                    <td><span className={`badge ${state.badge}`}>{state.label}</span></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {rest.length > 0 && (
        <div><button type="button" className="btn plain sm cmp-toggle" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "접기" : `나머지 조건 ${rest.length}개`}
        </button></div>
      )}
    </section>
  );
}

function Metrics({ result }: { result: CompareResult }) {
  if (result.metrics.length === 0) return null;
  const scorer = scorerOf(result);
  return (
    <section className="col" aria-labelledby="cmp-metrics">
      <h2 className="h2" id="cmp-metrics">지표 변화</h2>
      <div className="cmp-score-summary">
        {result.metrics.map((m) => <div className="cmp-score" key={`${m.task}/${m.metric}`}>
          <div className="cmp-score-label">{taskLabel(m.task)} <strong>{metricNameInTask(m, scorer)}</strong></div>
          <div className="cmp-score-values"><span><small>기준</small>{pct(m.base)}</span><span aria-hidden="true">→</span><span className="cmp-candidate"><small>비교</small>{pct(m.cand)}</span>
            <b className="cmp-score-delta">{pp(m.delta)}</b></div>
        </div>)}
      </div>
      <p className="small muted">Δ = 비교 − 기준 · 점수 변화이며, 개선 효과의 원인 확정을 뜻하지 않습니다.</p>
      <details className="cmp-metric-details"><summary>95% 구간·형식 오류 상세</summary><div className="tablewrap">
        <table>
          <thead><tr><th className="l">과업</th><th className="l">지표</th><th>기준</th><th>비교</th><th>Δ<div className="small">비교 − 기준</div></th><th>95% 구간</th><th>형식 오류<div className="small">기준 → 비교</div></th></tr></thead>
          <tbody>
            {result.metrics.map((m) => {
              const direction = metricDirection(m);
              const invalid = invalidOf(result.counts, m.task);
              return (
                <tr key={`${m.task}/${m.metric}`}>
                  <td className="l">{taskLabel(m.task)}</td>
                  <td className="l">{metricNameInTask(m, scorer)}</td>
                  <td className="num">{pct(m.base)}</td>
                  <td className="num">{pct(m.cand)}</td>
                  <td className="num">
                    {pp(m.delta)}
                    {direction && <> <span className={`badge ${CHANGES[direction].badge}`}>{CHANGES[direction].label}</span></>}
                  </td>
                  <td className="num">{intervalText(m.ci)}</td>
                  <td className="num">{invalid.base} → {invalid.cand}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div></details>
    </section>
  );
}

const SEGMENTS = ["worsened", "improved", "kept_good", "kept_bad"] as const;

type Pick = (change: ChangeFilter, where: { task?: string; level?: string }) => void;

function CountButton({ n, label, onClick }: { n: number; label: string; onClick: () => void }) {
  return <button type="button" className="link-btn num" aria-label={label} onClick={onClick}>{count(n)}</button>;
}

function ChangeBars({ counts, pick }: { counts: CompareCount[]; pick: Pick }) {
  return (
    <div className="col cmp-bars">
      {taskCounts(counts).map((c) => {
        const name = taskLabel(c.task);
        const total = SEGMENTS.reduce((sum, key) => sum + c[key], 0) + c.unavailable;
        return (
          <div key={c.task ?? "all"} className="cmp-bar-row">
            <b>{name} <span className="small muted">{count(total)}</span></b>
            <div className="cmp-bar" role="group" aria-label={`${name} 문항 변화`}>
              {SEGMENTS.filter((key) => c[key] > 0).map((key) => {
                const style = { width: `${(c[key] / total) * 100}%` };
                const label = `${name} ${CHANGES[key].label} ${c[key]}`;
                return <button key={key} type="button" className={`cmp-seg ${key}`} style={style} aria-label={label} title={label} onClick={() => pick(key, { task: c.task ?? "" })} />;
              })}
            </div>
            <div className="row small cmp-counts">
              {[...SEGMENTS, ...(c.unavailable > 0 ? ["unavailable" as const] : [])].map((key) => (
                <span key={key}>{CHANGES[key].label}{" "}
                  <CountButton n={c[key]} label={`${name} ${CHANGES[key].label} ${c[key]}건 보기`} onClick={() => pick(key, { task: c.task ?? "" })} />
                </span>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function GroupTable({ counts, pick }: { counts: CompareCount[]; pick: Pick }) {
  const groups = groupCounts(counts);
  if (groups.length === 0) return null;
  const net = (c: CompareCount) => c.improved - c.worsened;
  return (
    <div className="tablewrap">
      <table>
        <thead><tr><th className="l">과업</th><th>난이도·범주</th><th>나빠짐</th><th>좋아짐</th><th>순변화</th></tr></thead>
        <tbody>
          {groups.map((c) => {
            const where = { task: c.task ?? "", ...(c.level ? { level: c.level } : {}) };
            const name = `${taskLabel(c.task)} ${c.level ?? c.category}`;
            return (
              <tr key={`${c.task}/${c.level}/${c.category}`}>
                <td className="l">{taskLabel(c.task)}</td>
                <td>{c.level ?? c.category}</td>
                {(["worsened", "improved"] as const).map((key) => (
                  <td key={key} className="num">{c.level
                    ? <CountButton n={c[key]} label={`${name} ${CHANGES[key].label} ${c[key]}건 보기`} onClick={() => pick(key, where)} />
                    : count(c[key])}</td>
                ))}
                <td className="num">{net(c) > 0 ? "+" : ""}{net(c)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function OutputPane({ label, tone, excerpt }: { label: string; tone: string; excerpt: CompareItem["base"] }) {
  const text = excerpt && typeof excerpt.text === "string" ? excerpt.text.trim() : null;
  return (
    <div className="col">
      <div className="row small">
        <span className={`badge ${tone}`}>{label}</span>
        {excerpt?.truncated === true && <span className="badge b-mute">앞 500자</span>}
        <span className="muted">{excerptMeta(excerpt).join(" · ")}</span>
      </div>
      <div className="resp cmp-resp">{text || <span className="muted">{excerpt ? "저장된 응답 내용이 없습니다" : "출력 없음"}</span>}</div>
    </div>
  );
}

function ItemOutputs({ target, itemKey }: { target: CompareTarget; itemKey: string }) {
  const item = useCompareItem(target, itemKey);
  if (item.isPending) return <Loading />;
  if (item.error instanceof ApiError && item.error.status === 403) return <span className="small muted" role="status">이 문항의 출력은 볼 수 없습니다</span>;
  if (item.error) return <ErrorBox error={item.error} title="문항 출력을 불러오지 못했습니다" />;
  return (
    <div className="grid2">
      <OutputPane label="기준" tone="b-mute" excerpt={item.data.base} />
      <OutputPane label="비교" tone="b-plat" excerpt={item.data.cand} />
    </div>
  );
}

const OUTCOME_BADGE: Record<string, string> = { good: "b-ok", bad: "b-bad", invalid: "b-imp", unavailable: "b-mute" };

function ItemList({ result, target, view, setView, listRef }: {
  result: CompareResult; target: CompareTarget; view: ListFilter; setView: (view: ListFilter) => void; listRef: RefObject<HTMLElement>;
}) {
  const tasks = [...new Set(result.rows.map((row) => row.task).filter((t): t is string => Boolean(t)))];
  const levels = [...new Set(result.rows.map((row) => row.level).filter((l): l is string => Boolean(l)))];
  const counts = filterCounts(result.rows, view);
  const outcome = outcomeLabels(scorerOf(result));
  const rows = sortRows(filterRows(result.rows, view));
  const change = (next: Partial<ListFilter>) => setView({ ...view, ...next });
  return (
    <section className="col" aria-labelledby="cmp-items" ref={listRef}>
      <div className="row cmp-items-head">
        <h2 className="h2" id="cmp-items">문항 목록</h2>
        {result.outputs !== "none" && <span className="small muted">밑줄이 있는 문항 ID를 누르면 기준·비교 출력을 확인할 수 있습니다.</span>}
        <div className="row" role="group" aria-label="변화 보기">
          {FILTERS.filter(([key]) => key !== "unavailable" || counts.unavailable > 0).map(([key, label]) => (
            <button key={key} type="button" className="pill" aria-pressed={view.filter === key} onClick={() => change({ filter: key })}>
              {label} <span className="num">{counts[key]}</span>
            </button>
          ))}
        </div>
        {tasks.length > 1 && (
          <select className="input cmp-select" aria-label="과업" value={view.task} onChange={(e) => change({ task: e.target.value })}>
            <option value="">과업 전체</option>
            {tasks.map((t) => <option key={t} value={t}>{taskLabel(t)}</option>)}
          </select>
        )}
        {levels.length > 0 && (
          <select className="input cmp-select" aria-label="난이도" value={view.level} onChange={(e) => change({ level: e.target.value })}>
            <option value="">난이도 전체</option>
            {levels.map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
        )}
      </div>
      <ItemTable key={`${view.filter}/${view.task}/${view.level}`} result={result} target={target} rows={rows} outcome={outcome} />
    </section>
  );
}

function ItemTable({ result, target, rows, outcome }: {
  result: CompareResult; target: CompareTarget; rows: CompareRow[]; outcome: Record<string, string>;
}) {
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const openable = result.outputs !== "none";
  const start = page * PAGE_SIZE;
  const visible = rows.slice(start, start + PAGE_SIZE);
  const turn = (to: number) => { setPage(to); setOpen(null); };
  return (
    <>
      {rows.length === 0 ? <Empty title="조건에 맞는 문항이 없습니다" /> : (
        <div className="tablewrap">
          <table>
            <thead><tr><th className="l">문항</th><th>과업</th><th>난이도</th><th>기준</th><th>비교</th><th>변화</th></tr></thead>
            <tbody>
              {visible.map((row) => {
                const expanded = open === row.key;
                return [
                  <tr key={row.key} aria-selected={expanded || undefined}>
                    <td className="l mono small">{openable && canOpenOutput(result.outputs, row.task)
                      ? <button type="button" className="link-btn cmp-item-link" aria-expanded={expanded} aria-label={`${row.key} 출력 ${expanded ? "접기" : "보기"}`}
                        title="기준·비교 출력 보기" onClick={() => setOpen(expanded ? null : row.key)}>{itemId(row)}</button>
                      : itemId(row)}</td>
                    <td>{taskLabel(row.task)}</td>
                    <td>{row.level ?? row.category ?? DASH}</td>
                    <td><span className={`badge ${OUTCOME_BADGE[row.base]}`}>{outcome[row.base]}</span></td>
                    <td><span className={`badge ${OUTCOME_BADGE[row.cand]}`}>{outcome[row.cand]}</span></td>
                    <td><span className={`badge ${CHANGES[row.change].badge}`}>{CHANGES[row.change].label}</span></td>
                  </tr>,
                  expanded && <tr key={`${row.key}/output`}><td colSpan={6} className="cmp-detail"><ItemOutputs target={target} itemKey={row.key} /></td></tr>,
                ];
              })}
            </tbody>
          </table>
        </div>
      )}
      {rows.length > PAGE_SIZE && (
        <div className="row small">
          <span className="muted">{count(rows.length)}건 중 {count(start + 1)}–{count(Math.min(rows.length, start + PAGE_SIZE))}</span>
          <button type="button" className="btn plain sm" disabled={start === 0} onClick={() => turn(page - 1)}>이전</button>
          <button type="button" className="btn plain sm" disabled={start + PAGE_SIZE >= rows.length} onClick={() => turn(page + 1)}>다음</button>
        </div>
      )}
    </>
  );
}

function ItemChanges({ result, target }: { result: CompareResult; target: CompareTarget }) {
  const [view, setView] = useState<ListFilter>(() => ({ filter: defaultFilter(result.rows), task: "", level: "" }));
  const listRef = useRef<HTMLElement>(null);
  const totals = filterCounts(result.rows, { task: view.task, level: "" });
  const tasks = [...new Set(result.rows.map((row) => row.task).filter((task): task is string => Boolean(task)))];
  const counts = view.task ? result.counts.filter((row) => row.task === view.task) : result.counts;
  const pick: Pick = (change, where) => {
    setView({ filter: change as ChangeFilter, task: where.task ?? "", level: where.level ?? "" });
    listRef.current?.scrollIntoView?.({ block: "start" });
  };
  return (
    <>
      <section className="col" aria-labelledby="cmp-changes">
        <div className="row cmp-section-head"><h2 className="h2" id="cmp-changes">문항 변화</h2>
          {tasks.length > 1 && <label className="row small">과업 선택<select className="input cmp-select" aria-label="문항 변화 과업" value={view.task}
            onChange={(e) => setView({ filter: view.filter, task: e.target.value, level: "" })}><option value="">과업 전체</option>
            {tasks.map((task) => <option key={task} value={task}>{taskLabel(task)}</option>)}</select></label>}
        </div>
        <div className="cmp-change-summary">
          {(["worsened", "improved", "unchanged", "unavailable"] as const).map((key) => {
            const n = key === "unchanged" ? totals.kept_good + totals.kept_bad : totals[key];
            return <button type="button" className={`cmp-change-total ${key}`} key={key}
              aria-label={`${key === "unchanged" ? "변화 없음" : CHANGES[key].label} ${count(n)}건 보기`}
              aria-pressed={view.filter === key && !view.level}
              onClick={() => pick(key, { task: view.task })}>
              <span>{key === "unchanged" ? "변화 없음" : CHANGES[key].label}</span><b>{count(n)}<small>건</small></b>
              {key === "unchanged" && <small>맞음·틀림 유지 포함</small>}
            </button>;
          })}
        </div>
        <ChangeBars counts={counts} pick={pick} />
        <details className="cmp-group-details"><summary>난이도·범주별 변화 상세</summary><GroupTable counts={counts} pick={pick} /></details>
      </section>
      <ItemList result={result} target={target} view={view} setView={setView} listRef={listRef} />
    </>
  );
}

function ComparisonBody({ result, target }: { result: CompareResult; target: CompareTarget }) {
  const benchmarks = useBenchmarks();
  const names = new Map(benchmarks.data?.map((b) => [b.id, b.name]));
  const setName = (run: CompareRun) => names.get(run.benchmark_id ?? "") ?? run.benchmark_id ?? DASH;
  const navigate = useNavigate();
  const { state } = useLocation();
  const swappable = target.run === undefined;
  const { base, cand, verdict } = result;
  const [detailTab, setDetailTab] = useState<"items" | "conditions">("items");
  const comparable = verdict.state !== "incomparable";
  return (
    <>
      <PageHead title="Run Comparison" info={COMPARE_INFO} inlineInfo
        action={<div className="row">
          {swappable && <button type="button" className="btn plain" onClick={() => navigate(comparePath(cand.evaluation_id, base.evaluation_id), { replace: true, state })}>기준·비교 바꾸기</button>}
          <EvidenceExport runId={cand.evaluation_id} fixed={target.run === undefined ? { kind: "runs", base: base.evaluation_id } : { kind: "within" }} />
          <Link className="btn plain" to={runsPathOf([base.evaluation_id, cand.evaluation_id])}>Evaluation Runs</Link>
          <Link className="btn plain" to="/history">Evaluation History</Link>
        </div>} />
      <div className="cmp-page-content">
      <div className="cmp-cards">
        <RunCard run={base} label="기준" tone="b-mute" setName={setName(base)} changes={changedValues(result, "base")} />
        <span className="cmp-arrow" aria-hidden="true">→</span>
        <RunCard run={cand} label="비교" tone="b-plat" setName={setName(cand)} changes={changedValues(result, "cand")} />
      </div>
      <Verdict result={result} />
      {comparable && result.supported && <Metrics result={result} />}
      {!comparable && <p className="cmp-blocked-note">문항 비교를 계산할 수 없습니다. 실행 조건에서 차이를 확인하거나 Evaluation History에서 다른 실행을 선택하세요.</p>}
      <div className="cmp-detail-tabs" role="group" aria-label="비교 상세 전환">
        {comparable && result.supported && <button type="button" aria-pressed={detailTab === "items"} onClick={() => setDetailTab("items")}>문항 변화</button>}
        <button type="button" aria-pressed={detailTab === "conditions" || !comparable || !result.supported} onClick={() => setDetailTab("conditions")}>실행 조건</button>
      </div>
      {(detailTab === "conditions" || !comparable || !result.supported) && <Conditions rows={result.conditions} />}
      {verdict.state !== "incomparable" && !result.supported && (
        <Empty title="이 평가 세트는 문항 비교를 아직 지원하지 않습니다">
          <div className="row">
            <Link className="btn plain sm" to={reportPath(base.evaluation_id)}>기준 리포트</Link>
            <Link className="btn plain sm" to={reportPath(cand.evaluation_id)}>비교 리포트</Link>
          </div>
        </Empty>
      )}
      {comparable && result.supported && <div className="cmp-item-content" style={{ display: detailTab === "items" ? "flex" : "none" }}>
          <ItemChanges key={`${base.evaluation_id}|${cand.evaluation_id}`} result={result} target={target} />
      </div>}
      </div>
    </>
  );
}

function Frame({ children }: { children: ReactNode }) {
  return <><PageHead title="Run Comparison" info={COMPARE_INFO} inlineInfo action={<Link className="btn plain" to="/history">Evaluation History</Link>} />{children}</>;
}

export function RunComparisonPage() {
  const [params] = useSearchParams();
  const run = params.get("run");
  const base = params.get("base");
  const cand = params.get("cand");
  const target: CompareTarget | null = run ? { run } : base && cand ? { base, cand } : null;
  const compare = useCompare(target);
  if (!target) return <Frame><Empty title="비교할 실행을 고르세요">
    <Link className="btn plain sm" to="/history">Evaluation History</Link>
  </Empty></Frame>;
  if (compare.isPending) return <Frame><Loading /></Frame>;
  if (compare.error) return <Frame><ErrorBox error={compare.error} title="비교하지 못했습니다" /></Frame>;
  return <ComparisonBody result={compare.data} target={target} />;
}
