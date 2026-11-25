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
  sortRows, splitConditions, taskCounts, taskLabel, VERDICTS, verdictChips, type Change, type ChangeFilter, type ListFilter,
} from "../lib/compare.ts";
import { DASH, count, dateTime, pct, pp } from "../lib/format.ts";
import { scopeLabel } from "../lib/leaderboard.ts";

const PAGE_SIZE = 50;
const reportPath = (id: string) => `/report/${encodeURIComponent(id)}`;

const COMPARE_INFO = (
  <>
    <section>
      <h3>무엇을 비교하나</h3>
      <p>같은 평가 세트의 두 실행을 문항 단위로 맞대어, 바뀐 실행 조건과 문항 변화를 보여 줍니다. 개선 기법을 쓴 평가는 개선 출력을 비교합니다. Δ는 늘 비교 − 기준입니다.</p>
    </section>
    <section>
      <h3>기준과 비교</h3>
      <p>Evaluation History에서 두 실행을 골라 오면 먼저 시작한 실행이 기준, 나중에 시작한 실행이 비교입니다. 「기준·비교 바꾸기」로 뒤집을 수 있습니다. 한 평가의 개선 전·후 비교에서는 기준선 출력이 기준, 개선 출력이 비교입니다.</p>
    </section>
    <section>
      <h3>판정 세 가지</h3>
      <dl className="kv">
        <dt>비교 가능</dt><dd>평가 세트·범위·문항이 같고, 바뀐 조건이 하나 이하이며 모델 버전이 기록되어 있습니다. 차이를 바뀐 조건 탓으로 읽을 수 있습니다</dd>
        <dt>확인 필요</dt><dd>비교는 되지만 모델 버전이 기록되지 않았거나 바뀐 조건이 둘 이상이라 차이의 원인을 하나로 좁힐 수 없습니다. 배지 옆 칩이 바뀐 조건과 확인이 필요한 이유를 하나씩 보여 줍니다</dd>
        <dt>비교 불가</dt><dd>평가 세트·채점 방식·범위·문항 집합이 달라 같은 시험으로 볼 수 없습니다. 조건표만 보여 주고 문항 변화는 계산하지 않습니다</dd>
      </dl>
    </section>
    <section>
      <h3>문항 변화 네 가지</h3>
      <dl className="kv">
        <dt>나빠짐</dt><dd>기준에서 맞았다가 비교에서 틀렸거나 형식 오류가 난 문항</dd>
        <dt>좋아짐</dt><dd>기준에서 틀렸다가 비교에서 맞은 문항</dd>
        <dt>그대로 맞음</dt><dd>두 실행 모두 맞은 문항</dd>
        <dt>그대로 틀림</dt><dd>두 실행 모두 틀린 문항(형식 오류 포함)</dd>
        <dt>결과 없음</dt><dd>호출 실패나 판정 실패로 한쪽 결과가 없는 문항. 위 네 가지에 세지 않습니다</dd>
        <dt>형식 오류</dt><dd>답을 정해진 형식으로 읽지 못한 문항. 맞은 것이 아니므로 기준에서 맞았다면 나빠짐에 셉니다. 칩과 지표 표의 「기준 → 비교」가 실행마다 센 수입니다</dd>
      </dl>
    </section>
    <section>
      <h3>95% 구간</h3>
      <p>같은 문항끼리 짝지어 구한 정답 비율 차이(비교 − 기준)의 구간입니다. 구간이 0을 지나지 않을 때만 좋아짐·나빠짐 배지를 붙입니다. 0을 지나면 우연한 차이일 수 있습니다. Macro F1처럼 구간을 계산하지 않는 지표는 배지가 없습니다.</p>
    </section>
    <section>
      <h3>Evaluation Runs와의 차이</h3>
      <p>Evaluation Runs(선택 상세 보기)는 실행마다 진행 단계와 점수 요약, 재실행·삭제를 봅니다. 이 화면은 두 실행을 나란히 놓고 조건 차이, 지표 변화, 문항별 이동, 두 출력을 봅니다. 진행·재시도·삭제는 없습니다.</p>
    </section>
  </>
);

function RunCard({ run, label, tone, setName, changes }: { run: CompareRun; label: string; tone: string; setName: string; changes: string[] }) {
  const detail = [setName, run.scope && scopeLabel(run.scope), `${count(run.n_items)}문항`, dateTime(run.created_at)].filter(Boolean).join(" · ");
  return (
    <div className="box cmp-card">
      <div className="row">
        <span className={`badge ${tone}`}>{label}</span>
        {run.role === "improved" && <span className="badge b-mute">개선 출력</span>}
      </div>
      <b className="cmp-card-name">{run.model_name ?? "(모델 이름 없음)"}</b>
      <div className="small muted">{detail}</div>
      {changes.length > 0 && <div className="badges">{changes.map((text) => <span key={text} className="badge b-imp">{text}</span>)}</div>}
      <div className="row small">
        <span className="mono muted">{run.evaluation_id}</span>
        {run.model_revision && <span className="badge b-mute" title="모델 버전">{run.model_revision}</span>}
        {run.model_host && <span className="muted">{run.model_host}</span>}
      </div>
      <div><Link className="btn plain sm" to={reportPath(run.evaluation_id)} aria-label={`${label} 리포트`}>리포트</Link></div>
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
      <div className="tablewrap">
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
      </div>
    </section>
  );
}

const SEGMENTS = ["worsened", "improved", "kept_good", "kept_bad"] as const;

type Pick = (change: Change, where: { task?: string; level?: string }) => void;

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
      <div className="resp cmp-resp">{text ?? <span className="muted">출력 없음</span>}</div>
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
            <thead><tr><th className="l">문항</th><th>과업</th><th>난이도</th><th>기준</th><th>비교</th><th>변화</th>{openable && <th aria-label="출력" />}</tr></thead>
            <tbody>
              {visible.map((row) => {
                const expanded = open === row.key;
                return [
                  <tr key={row.key} aria-selected={expanded || undefined}>
                    <td className="l mono small">{itemId(row)}</td>
                    <td>{taskLabel(row.task)}</td>
                    <td>{row.level ?? row.category ?? DASH}</td>
                    <td><span className={`badge ${OUTCOME_BADGE[row.base]}`}>{outcome[row.base]}</span></td>
                    <td><span className={`badge ${OUTCOME_BADGE[row.cand]}`}>{outcome[row.cand]}</span></td>
                    <td><span className={`badge ${CHANGES[row.change].badge}`}>{CHANGES[row.change].label}</span></td>
                    {openable && <td>{canOpenOutput(result.outputs, row.task) && (
                      <button type="button" className="btn plain sm" aria-expanded={expanded} aria-label={`${row.key} 출력 ${expanded ? "접기" : "보기"}`}
                        onClick={() => setOpen(expanded ? null : row.key)}>{expanded ? "접기" : "보기"}</button>)}</td>}
                  </tr>,
                  expanded && <tr key={`${row.key}/output`}><td colSpan={openable ? 7 : 6} className="cmp-detail"><ItemOutputs target={target} itemKey={row.key} /></td></tr>,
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
  const pick: Pick = (change, where) => {
    setView({ filter: change as ChangeFilter, task: where.task ?? "", level: where.level ?? "" });
    listRef.current?.scrollIntoView?.({ block: "start" });
  };
  return (
    <>
      <section className="col" aria-labelledby="cmp-changes">
        <h2 className="h2" id="cmp-changes">문항 변화</h2>
        <ChangeBars counts={result.counts} pick={pick} />
        <GroupTable counts={result.counts} pick={pick} />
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
  return (
    <>
      <PageHead title="Run Comparison" info={COMPARE_INFO} inlineInfo
        action={<div className="row">
          {swappable && <button type="button" className="btn plain" onClick={() => navigate(comparePath(cand.evaluation_id, base.evaluation_id), { replace: true, state })}>기준·비교 바꾸기</button>}
          <EvidenceExport runId={cand.evaluation_id} fixed={target.run === undefined ? { kind: "runs", base: base.evaluation_id } : { kind: "within" }} />
          <Link className="btn plain" to={runsPathOf([base.evaluation_id, cand.evaluation_id])}>Evaluation Runs</Link>
          <Link className="btn plain" to="/history">Evaluation History</Link>
        </div>} />
      <div className="cmp-cards">
        <RunCard run={base} label="기준" tone="b-mute" setName={setName(base)} changes={changedValues(result, "base")} />
        <span className="cmp-arrow" aria-hidden="true">→</span>
        <RunCard run={cand} label="비교" tone="b-plat" setName={setName(cand)} changes={changedValues(result, "cand")} />
      </div>
      <Verdict result={result} />
      <Conditions rows={result.conditions} />
      {verdict.state !== "incomparable" && !result.supported && (
        <Empty title="이 평가 세트는 문항 비교를 아직 지원하지 않습니다">
          <div className="row">
            <Link className="btn plain sm" to={reportPath(base.evaluation_id)}>기준 리포트</Link>
            <Link className="btn plain sm" to={reportPath(cand.evaluation_id)}>비교 리포트</Link>
          </div>
        </Empty>
      )}
      {verdict.state !== "incomparable" && result.supported && (
        <>
          <Metrics result={result} />
          <ItemChanges key={`${base.evaluation_id}|${cand.evaluation_id}`} result={result} target={target} />
        </>
      )}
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
