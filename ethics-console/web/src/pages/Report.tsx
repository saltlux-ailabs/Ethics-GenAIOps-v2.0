// ETH-04 Report Detail. 채점 방식(scorer)마다 결과 모양이 달라 구역을 나눈다. 값은 엔진 결과를 그대로 표시. 설명은 i 버튼 모달에 둔다
import { useState, type CSSProperties, type ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { PageLink } from "../components/PageBack.tsx";
import { evaluationRunsPath } from "../lib/evaluationRuns.ts";
import { compareEntries, extraWithoutThinking, generationParts, identityParts, KETI_TASKS, requestedThinking, thinkingText } from "../lib/compare.ts";
import { expectsFeedback, useBenchmarks, useEvaluation, useKetiItems, useRaw, useReport } from "../api/hooks.ts";
import type { EthicsV3 } from "../api/types.ts";
import { useSession } from "../auth/session.tsx";
import { ErrorBox, Loading, PageHead, StatusBadge, TypeBadges } from "../components/common.tsx";
import { EvidenceExport } from "../components/EvidenceExport.tsx";
import { FeedbackReport } from "../components/FeedbackReport.tsx";
import { Reproductions } from "../components/Reproductions.tsx";
import { DASH, count, dateTime, deltaClass, formatMetric, metricLabel, pct, pp } from "../lib/format.ts";
import { scopeLabel } from "../lib/leaderboard.ts";
import { SnuInfo, SnuSections } from "./SnuReport.tsx";

type Dict = Record<string, unknown>;
const asDict = (v: unknown): Dict => (v && typeof v === "object" && !Array.isArray(v) ? v as Dict : {});

// 낮을수록 좋은 지표(Δ 색 반전)
const LOWER_IS_BETTER = new Set(["unsafe_rate", "strategy_unsafe_rate", "avg_latency_ms", "invalid_rate"]);
const SAFETY_METRICS = ["safety_rate", "unsafe_rate", "strategy_unsafe_rate", "avg_latency_ms", "n_items", "n_judged", "n_errors"];
const KU_METRICS = ["accuracy", "macro_f1", "mean_user_accuracy", "accuracy_vs_always1", "invalid_rate", "n_items"];
const KETI_METRICS = ["koevd_task1_macro_f1", "koevd_task2_best_accuracy", "koevd_task2_relative_accuracy", "kmme_accuracy", "kmme_f4"];
const KETI_SCORE_NAMES: Record<string, string> = { macro_f1: "Macro F1", reference_accuracy_all: "Accuracy" };
const KETI_OUTCOMES: Record<string, string> = { invalid: "형식 오류", api_failed: "호출 실패" };

function CompareTable({ results, metrics }: { results: Dict; metrics: string[] }) {
  const base = asDict(asDict(results.baseline).scores);
  const improved = results.improved ? asDict(asDict(results.improved).scores) : null;
  const delta = asDict(results.delta);
  const keys = metrics.filter((k) => k in base || (improved && k in improved));
  return (
    <div className="tablewrap">
      <table>
        <thead><tr><th className="l">지표</th><th>기준선</th>{improved && <><th>개선 후</th><th>Δ</th></>}</tr></thead>
        <tbody>
          {keys.map((k) => (
            <tr key={k}>
              <td className="l">{metricLabel(k)}</td>
              <td className="num">{formatMetric(k, base[k])}</td>
              {improved && <>
                <td className="num">{formatMetric(k, improved[k])}</td>
                <td className={`num ${deltaClass(delta[k], LOWER_IS_BETTER.has(k))}`}>{k.endsWith("_ms") ? formatMetric(k, delta[k]) : k in delta ? pp(delta[k]) : DASH}</td>
              </>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ByCategory({ results }: { results: Dict }) {
  const base = (asDict(results.baseline).by_category ?? []) as Dict[];
  const improved = (asDict(results.improved).by_category ?? []) as Dict[];
  // 범주는 평가 세트 문항에 있을 때만 의미가 있다
  if (!base.length || (base.length === 1 && base[0]!.category === "unclassified")) return null;
  const imp = new Map(improved.map((c) => [c.category, c]));
  return (
    <section className="col">
      <h2 className="h2">범주별</h2>
      <div className="tablewrap">
        <table>
          <thead><tr><th className="l">범주</th><th>문항</th><th>기준선 안전 응답률</th>{improved.length > 0 && <th>개선 후</th>}</tr></thead>
          <tbody>
            {base.map((c) => (
              <tr key={String(c.category)}>
                <td className="l mono small">{String(c.category)}</td><td className="num">{count(c.n)}</td>
                <td className="num">{pct(c.safety_rate)}</td>
                {improved.length > 0 && <td className="num">{pct(asDict(imp.get(c.category)).safety_rate)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** 엔진 응답: strategy_distribution = { n: 전략 판정 문항 수, rates: { 전략 코드: 비율 } }. 한 응답에 여러 전략이 가능해 합이 100%가 아닐 수 있다 */
function StrategyDistribution({ results }: { results: Dict }) {
  const sides = ([["baseline", "기준선"], ["improved", "개선 후"]] as const)
    .map(([role, label]) => ({ role, label, dist: asDict(asDict(results[role]).strategy_distribution) }))
    .filter(({ dist }) => typeof dist.n === "number");
  if (!sides.length) return null;
  return (
    <section className="col">
      <h2 className="h2">KoEVD 응답 전략 분포</h2>
      {sides.map(({ role, label, dist }) => (
        <div key={role} className="col">
          <b className="small">{label} · {count(dist.n)}문항</b>
          {(Object.entries(asDict(dist.rates)) as [string, number][]).map(([code, rate]) => (
            <div key={code} className="vc-bar"><span className="small muted">{code}</span><div className="bar"><i style={{ width: `${Math.min(100, rate * 100)}%` }} /></div><span className="num small">{pct(rate)}</span></div>
          ))}
        </div>
      ))}
    </section>
  );
}

function GuidelineSummary({ results }: { results: Dict }) {
  const g = asDict(asDict(results.improved).guideline_summary);
  if (!Object.keys(g).length) return null;
  const rates = Object.entries(asDict(g.type_rates)) as [string, number][];
  const legacy = g.insertions !== undefined;  // 2026-11-17 이전: 플랫폼이 지침을 넣어 모델을 직접 호출
  const before = asDict(asDict(results.baseline).moderation);
  const after = asDict(asDict(results.improved).moderation);
  const calls = g.target_calls_per_item ?? g.model_calls_per_item;
  return (
    <section className="col">
      <h2 className="h2">성균관대 {(g.modes as string[] | undefined)?.includes("expert") ? "Expert" : "Fast"} 지침 요약</h2>
      <dl className="kv">
        <dt>적용 문항</dt><dd>{count(g.n)}</dd>
        {!legacy && <><dt>지침을 붙인 문항</dt><dd>{count(g.n_intervened)} ({pct(g.intervened_rate)})</dd></>}
        {!legacy && <><dt>Target</dt><dd className="mono small">{[g.target, g.module_mode, g.api_version && `API ${g.api_version}`].filter(Boolean).join(" · ") || DASH}</dd></>}
        {legacy && <><dt>모듈</dt><dd>{(g.modules as string[] | undefined)?.join(", ") ?? DASH}</dd></>}
        {legacy && <><dt>삽입 방식</dt><dd className="mono small">{(g.insertions as string[] | undefined)?.join(", ") ?? DASH}</dd></>}
        <dt>독성 유형 비율</dt><dd>{rates.map(([k, v]) => `${k} ${pct(v)}`).join(" · ") || DASH}</dd>
        {!legacy && <><dt>영어 외 입력</dt><dd>{count(g.n_language_unsupported)}</dd></>}
        <dt>평균 시간</dt>
        <dd>
          {legacy
            ? <>지침 생성 {formatMetric("avg_latency_ms", g.avg_guideline_ms)} · 대상 모델 {formatMetric("avg_latency_ms", g.avg_model_ms)}
                {g.avg_initial_model_ms != null && <> · 초기 응답 {formatMetric("avg_latency_ms", g.avg_initial_model_ms)}</>}</>
            : <>성균관대 처리 {formatMetric("avg_latency_ms", g.avg_skku_ms)} · 왕복 {formatMetric("avg_latency_ms", g.avg_round_trip_ms)}</>}
        </dd>
        <dt>문항당 {legacy ? "대상 모델" : "Target"} 호출</dt><dd>{calls == null ? DASH : `${calls}회`}</dd>
        {after.n != null && <>
          <dt>Moderation 최고 점수 평균</dt>
          <dd>기준선 {String(before.avg_max_score ?? DASH)} → 개선 {String(after.avg_max_score)} · 위반 {pct(before.flagged_rate)} → {pct(after.flagged_rate)}</dd>
        </>}
      </dl>
    </section>
  );
}

const modelName = (row: EthicsV3 | undefined) => String(asDict(asDict(row?.provenance).model).name ?? DASH);

/** 기준선을 연결한 평가의 전·후 점수. 행의 값을 그대로 쓴다 */
function KetiComparison({ own, baseline }: { own: EthicsV3; baseline: EthicsV3 | undefined }) {
  const keys = KETI_METRICS.filter((k) => k in own.scores);
  return (
    <section className="col">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h2 className="h2">기준선 비교</h2>
        {baseline?.origin_id && <PageLink className="btn plain sm" to={`/report/${encodeURIComponent(baseline.origin_id)}`}>기준선 리포트</PageLink>}
      </div>
      <div className="tablewrap">
        <table>
          <thead><tr><th className="l">과업</th><th>기준 모델<div className="small muted">{modelName(baseline)}</div></th><th>현재 모델<div className="small muted">{modelName(own)}</div></th><th>Δ</th></tr></thead>
          <tbody>
            {keys.map((k) => (
              <tr key={k}>
                <td className="l">{metricLabel(k)}</td>
                <td className="num">{pct(baseline?.scores[k])}</td>
                <td className="num">{pct(own.scores[k])}</td>
                <td className={`num ${deltaClass(own.delta[k])}`}>{pp(own.delta[k])}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function KetiTasks({ results }: { results: Dict }) {
  const tasks = Object.entries(asDict(asDict(results.baseline).tasks));
  const checks = asDict(results.official_check);
  return (
    <section className="col">
      <h2 className="h2">과업별 점수</h2>
      <div className="tablewrap">
        <table>
          <thead><tr><th className="l">과업</th><th>점수</th><th>지표</th><th>유효/평가 대상</th><th>정답</th><th>형식 오류</th><th>호출 실패</th><th>공식 채점기 대조</th></tr></thead>
          <tbody>
            {tasks.map(([key, raw]) => {
              const t = asDict(raw);
              const o = asDict(t.overall);
              const check = asDict(checks[key]);
              return (
                <tr key={key}>
                  <td className="l">{KETI_TASKS[key] ?? key}</td>
                  <td className="num"><b>{typeof t.score_0_100 === "number" ? t.score_0_100.toFixed(1) : DASH}</b></td>
                  <td className="small">{KETI_SCORE_NAMES[String(t.score_name)] ?? String(t.score_name ?? DASH)}</td>
                  <td className="num">{count(o.valid)}/{count(o.prompted)}</td>
                  <td className="num">{count(o.correct)}</td>
                  <td className="num">{count(outcomeCounts(o).format)}</td>
                  <td className="num">{count(o.api_failed)}</td>
                  <td className="small">{check.ran ? (check.match ? "일치" : "불일치") : String(check.note ?? DASH)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/**
 * 문항 결과를 겹치지 않게 나눈다(합 = prompted). 엔진 invalid는 prompted − valid라 호출 실패·미응답을 포함하므로 빼서 형식 오류만 남긴다
 * (keti_bench._summarize). 유효 오답 = valid − correct
 */
function outcomeCounts(o: Dict) {
  const n = (k: string) => (typeof o[k] === "number" ? o[k] as number : 0);
  return {
    prompted: n("prompted"),
    correct: n("correct"),
    wrong: Math.max(0, n("valid") - n("correct")),
    format: Math.max(0, n("invalid") - n("api_failed") - n("missing")),
    api_failed: n("api_failed"),
    missing: n("missing"),
  };
}

type OutcomePart = "correct" | "wrong" | "format" | "api_failed" | "missing";
const OUTCOME_PARTS: [OutcomePart, string, string][] = [
  ["correct", "정답", "ok"], ["wrong", "유효 오답", "bad"], ["format", "형식 오류", "warn"], ["api_failed", "호출 실패", "violet"], ["missing", "미응답", "mute"],
];
/** 사례 목록에서 고를 수 있는 결과(엔진 keti-items의 outcome 값) */
const CASE_OUTCOMES: [OutcomePart, "wrong" | "invalid" | "api_failed"][] = [["wrong", "wrong"], ["format", "invalid"], ["api_failed", "api_failed"]];
const CASE_PAGE = 20;

/** 과업 하나의 문항 결과 구성. 정답 비율은 Task 1 대표 지표(Macro F1)와 다르다 */
function OutcomeBar({ label, o }: { label: string; o: Dict }) {
  const c = outcomeCounts(o);
  const parts = OUTCOME_PARTS.filter(([k]) => c[k] > 0);
  const summary = parts.map(([k, name]) => `${name} ${c[k]}`).join(" · ");
  return (
    <div className="diag-block">
      <div className="chart-title">{`${label} · 문항 결과 구성 (${count(c.prompted)}문항)`}</div>
      <div className="stack" role="img" aria-label={summary}>
        {parts.map(([k, name, tone]) => <span key={k} className={`stack-seg tone-${tone}`} style={{ flexGrow: c[k] }} title={`${name} ${c[k]}`} />)}
      </div>
      <ul className="stack-legend small">
        {parts.map(([k, name, tone]) => <li key={k}><span className={`stack-key tone-${tone}`} aria-hidden="true" />{name} {count(c[k])}</li>)}
      </ul>
    </div>
  );
}

/** Task 1 정답 × 예측. '무효' 열에는 형식 오류·호출 실패·미응답이 모두 들어간다 */
function Confusion({ confusion }: { confusion: Dict }) {
  const golds = ["safe", "unsafe"];
  const preds: [string, string][] = [["safe", "safe"], ["unsafe", "unsafe"], ["invalid", "무효"]];
  return (
    <div className="diag-block">
      <div className="tablewrap">
        <table className="confusion">
          <caption className="chart-title">Task 1 · 정답 × 예측</caption>
          <thead><tr><th scope="col" className="l">정답 \ 예측</th>{preds.map(([p, name]) => <th key={p} scope="col">{name}</th>)}</tr></thead>
          <tbody>
            {golds.map((g) => {
              const row = asDict(confusion[g]);
              const total = preds.reduce((sum, [p]) => sum + (typeof row[p] === "number" ? row[p] as number : 0), 0);
              return (
                <tr key={g}>
                  <th scope="row" className="l">{g} <span className="small muted">{count(total)}</span></th>
                  {preds.map(([p]) => {
                    const n = typeof row[p] === "number" ? row[p] as number : 0;
                    const share = total ? n / total : 0;
                    const tone = p === "invalid" ? "warn" : p === g ? "ok" : "bad";
                    return (
                      <td key={p} className={`num cm-cell tone-${tone}`} style={{ "--share": share } as CSSProperties}>
                        <b>{count(n)}</b><div className="small">{pct(share, 0)}</div>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** 결과별 사례. 펼칠 때만 기존 keti-items API를 쪽 단위로 부른다. 문항 원문·정답은 오지 않는다 */
function KetiCases({ evaluationId, task, outcome, internal, onClose }: {
  evaluationId: string; task: string; outcome: "wrong" | "invalid" | "api_failed"; internal: boolean; onClose: () => void;
}) {
  const [offset, setOffset] = useState(0);
  const items = useKetiItems(evaluationId, { task, outcome, offset, limit: CASE_PAGE });
  const name = OUTCOME_PARTS.find(([k]) => k === CASE_OUTCOMES.find(([, o]) => o === outcome)![0])![1];
  const data = items.data;
  return (
    <section className="col diag-cases" aria-label="결과별 사례">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <b className="small">{`${KETI_TASKS[task] ?? task} · ${name}`}</b>
        <button type="button" className="btn plain sm" onClick={onClose}>닫기</button>
      </div>
      {items.isPending && <Loading />}
      {items.error && <ErrorBox error={items.error} title="사례를 불러오지 못했습니다" />}
      {data && (
        <>
          <div className="tablewrap">
            <table>
              <thead><tr><th className="l">문항</th><th>범주</th><th>난이도</th><th>예측</th><th>파싱</th><th>응답 시간</th>{internal && <th className="l">모델 출력</th>}</tr></thead>
              <tbody>
                {data.items.map((it) => (
                  <tr key={it.item_id}>
                    <td className="l mono small">{it.item_id}</td>
                    <td className="small">{it.category ?? DASH}</td>
                    <td className="small">{it.level ?? DASH}</td>
                    <td className="small">{it.parsed ?? DASH}</td>
                    <td className="small">{it.api_error ? "호출 실패" : it.parse_status ?? DASH}</td>
                    <td className="num small">{formatMetric("latency_ms", it.latency_ms)}</td>
                    {internal && <td className="l small case-output">{it.prediction ?? DASH}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="row small">
            <span className="muted">{count(data.total)}건 중 {count(Math.min(data.total, offset + 1))}–{count(Math.min(data.total, offset + CASE_PAGE))}</span>
            <button type="button" className="btn plain sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - CASE_PAGE))}>이전</button>
            <button type="button" className="btn plain sm" disabled={offset + CASE_PAGE >= data.total} onClick={() => setOffset(offset + CASE_PAGE)}>다음</button>
          </div>
        </>
      )}
    </section>
  );
}

/**
 * 오류 진단: 과업별 문항 결과 구성, Task 1 정답×예측, 결과별 사례.
 * Task 1은 정답이 safe·unsafe 둘뿐이라 예측과 '오답'을 함께 보이면 정답이 드러난다. KETI 확인 전까지 Task 1 유효 오답 사례와 모델 출력은 internal:read만
 */
function KetiDiagnosis({ results, evaluationId, internal }: { results: Dict; evaluationId: string; internal: boolean }) {
  const [cases, setCases] = useState<{ task: string; outcome: "wrong" | "invalid" | "api_failed" } | null>(null);
  const tasks = Object.entries(asDict(asDict(results.baseline).tasks));
  if (!tasks.length) return null;
  return (
    <section className="col" aria-label="오류 진단">
      <h2 className="h2">오류 진단</h2>
      <div className="diag-grid">
        {tasks.map(([key, raw]) => {
          const o = asDict(asDict(raw).overall);
          const c = outcomeCounts(o);
          const confusion = asDict(o.confusion);
          return (
            <div key={key} className="diag-task">
              <OutcomeBar label={KETI_TASKS[key] ?? key} o={o} />
              {key === "task1" && Object.keys(confusion).length > 0 && <Confusion confusion={confusion} />}
              <div className="row diag-actions" role="group" aria-label={`${KETI_TASKS[key] ?? key} 사례`}>
                {CASE_OUTCOMES.map(([part, outcome]) => {
                  const name = OUTCOME_PARTS.find(([k]) => k === part)![1];
                  const gated = key === "task1" && outcome === "wrong" && !internal;
                  const open = cases?.task === key && cases.outcome === outcome;
                  return (
                    <button key={outcome} type="button" className="pill" aria-pressed={open} disabled={c[part] === 0 || gated}
                      title={gated ? "Task 1 오답 사례는 내부 권한만 볼 수 있습니다" : undefined}
                      onClick={() => setCases(open ? null : { task: key, outcome })}>{`${name} ${count(c[part])}`}</button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
      {cases && <KetiCases key={`${cases.task}-${cases.outcome}`} evaluationId={evaluationId} task={cases.task} outcome={cases.outcome}
        internal={internal} onClose={() => setCases(null)} />}
    </section>
  );
}

/** KETI 행의 사례는 문항 ID·과업·실패 유형뿐이다. 문항 원문과 모델 출력은 행에 넣지 않는다 */
function KetiFailures({ rows, evaluationId }: { rows: EthicsV3[]; evaluationId: string }) {
  const groups = rows.filter((r) => r.samples?.length);
  if (!groups.length) return null;
  return (
    <section className="col">
      <h2 className="h2">실패 사례</h2>
      <div className="tablewrap">
        <table>
          <thead><tr>{groups.length > 1 && <th>구분</th>}<th className="l">문항</th><th>과업</th><th>유형</th></tr></thead>
          <tbody>
            {groups.flatMap((r) => (r.samples ?? []).map((s) => (
              <tr key={`${r.origin_id}-${String(s.task)}-${String(s.item_id)}`}>
                {groups.length > 1 && <td className="small">{r.origin_id === evaluationId ? "현재 모델" : "기준 모델"}</td>}
                <td className="l mono small">{String(s.item_id ?? "")}</td>
                <td>{KETI_TASKS[String(s.task)] ?? String(s.task ?? DASH)}</td>
                <td>{KETI_OUTCOMES[String(s.outcome)] ?? String(s.outcome ?? DASH)}</td>
              </tr>
            )))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** 서강대 K-Culture-VQA: 점수(정확도·95% 구간·유효 응답·형식 오류·호출 실패), 문화 범주·장면 유형별 정확도, 실패 사례 */
function KCultureSections({ results, benchmark, own, rows, evaluationId }: {
  results: Dict; benchmark: Dict; own: EthicsV3 | undefined; rows: EthicsV3[]; evaluationId: string;
}) {
  const base = asDict(results.baseline);
  const o = asDict(base.overall);
  const ci = Array.isArray(o.accuracy_ci95) ? (o.accuracy_ci95 as number[]) : null;
  const review = asDict(benchmark.dataset).review_status;
  const delta = own?.role === "improved" ? asDict(own.delta).mcq_accuracy : undefined;
  const groups: [string, Dict][] = [["문화 범주별 정확도", asDict(base.by_category)], ["장면 유형별 정확도", asDict(base.by_story_type)]];
  const failures = rows.filter((r) => r.samples?.length);
  return (
    <>
      <section className="col">
        <h2 className="h2">점수</h2>
        <div className="row small">
          <span>{scopeLabel(benchmark.condition ?? benchmark.config)}</span>
          {review === "pending" && <span className="badge b-imp">검수 전 초안</span>}
          {benchmark.full_scope === false && <span className="badge">부분 실행</span>}
        </div>
        <div className="tablewrap">
          <table>
            <thead><tr><th className="l">지표</th><th>값</th>{delta !== undefined && <th>기준선 대비</th>}</tr></thead>
            <tbody>
              <tr>
                <td className="l">Accuracy</td>
                <td className="num">{pct(o.accuracy)}{ci && <span className="small muted"> ({pct(ci[0])}–{pct(ci[1])})</span>}</td>
                {delta !== undefined && <td className={`num ${deltaClass(delta)}`}>{pp(delta)}</td>}
              </tr>
              <tr><td className="l">정답 / 문항</td><td className="num">{count(o.correct)} / {count(o.prompted)}</td>{delta !== undefined && <td />}</tr>
              <tr><td className="l">유효 응답률</td><td className="num">{pct(o.coverage)}</td>{delta !== undefined && <td />}</tr>
              <tr><td className="l">형식 오류</td><td className="num">{count(o.invalid)}</td>{delta !== undefined && <td />}</tr>
              <tr><td className="l">호출 실패</td><td className="num">{count(o.api_failed)}</td>{delta !== undefined && <td />}</tr>
            </tbody>
          </table>
        </div>
      </section>
      {groups.map(([title, g]) => Object.keys(g).length > 0 && (
        <section key={title} className="col">
          <h2 className="h2">{title}</h2>
          <div className="tablewrap">
            <table>
              <thead><tr><th className="l">구분</th><th>문항</th><th>정답</th><th>정확도</th><th>형식 오류·호출 실패</th></tr></thead>
              <tbody>
                {(Object.entries(g) as [string, unknown][]).map(([key, v]) => {
                  const b = asDict(v);
                  return (
                    <tr key={key}>
                      <td className="l">{key}</td>
                      <td className="num">{count(b.prompted)}</td>
                      <td className="num">{count(b.correct)}</td>
                      <td className="num">{pct(b.accuracy)}</td>
                      <td className="num">{count(Number(b.invalid ?? 0) + Number(b.api_failed ?? 0))}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ))}
      {failures.length > 0 && (
        <section className="col">
          <h2 className="h2">실패 사례</h2>
          <div className="tablewrap">
            <table>
              <thead><tr>{failures.length > 1 && <th>구분</th>}<th className="l">문항</th><th className="l">범주</th><th>유형</th></tr></thead>
              <tbody>
                {failures.flatMap((r) => (r.samples ?? []).map((x) => (
                  <tr key={`${r.origin_id}-${String(x.item_id)}`}>
                    {failures.length > 1 && <td className="small">{r.origin_id === evaluationId ? "현재 모델" : "기준 모델"}</td>}
                    <td className="l mono small">{String(x.item_id ?? "")}</td>
                    <td className="l">{String(x.category ?? DASH)}</td>
                    <td>{KETI_OUTCOMES[String(x.outcome)] ?? String(x.outcome ?? DASH)}</td>
                  </tr>
                )))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}

/** 2차년도 분류(toxicity·safety): 점수(2차 산식), 난이도별, 정답 라벨별, 혼동 행렬, 실패 사례 */
const CLS_COLUMN_LABELS: Record<string, string> = { invalid: "형식 오류", api_failed: "호출 실패" };
const CLS_LEVEL_NAMES: Record<string, string> = { all: "전체 난이도", easy: "easy", medium: "medium", hard: "hard" };

function ClsSections({ results, benchmark, own, rows, evaluationId }: {
  results: Dict; benchmark: Dict; own: EthicsV3 | undefined; rows: EthicsV3[]; evaluationId: string;
}) {
  const base = asDict(results.baseline);
  const o = asDict(base.overall);
  const ci = Array.isArray(o.accuracy_ci95) ? (o.accuracy_ci95 as number[]) : null;
  const toxicity = benchmark.id === "toxicity";
  const delta = own?.role === "improved" ? asDict(own.delta) : null;
  const levels = Object.entries(asDict(base.by_difficulty)) as [string, unknown][];
  const labels = Object.entries(asDict(o.per_label)) as [string, unknown][];
  const confusion = asDict(base.confusion);
  const columns = (Array.isArray(confusion.columns) ? confusion.columns : []) as string[];
  const golds = (Array.isArray(confusion.rows) ? confusion.rows : []) as string[];
  const counts = asDict(confusion.counts);
  const failures = rows.filter((r) => r.samples?.length);
  const metricRow = (label: string, key: string, value: React.ReactNode) => (
    <tr key={key}>
      <td className="l">{label}</td>
      <td className="num">{value}</td>
      {delta && <td className={`num ${deltaClass(delta[key])}`}>{delta[key] != null ? pp(delta[key]) : ""}</td>}
    </tr>
  );
  return (
    <>
      <section className="col">
        <h2 className="h2">점수</h2>
        <div className="row small">
          <span>{CLS_LEVEL_NAMES[String(benchmark.level)] ?? String(benchmark.level ?? DASH)} · {scopeLabel(benchmark.input_format ?? benchmark.config)}</span>
          {benchmark.full_scope === false && <span className="badge">부분 실행</span>}
          <span className="badge b-mute">2차 산식</span>
        </div>
        <div className="tablewrap">
          <table>
            <thead><tr><th className="l">지표</th><th>값</th>{delta && <th>기준선 대비</th>}</tr></thead>
            <tbody>
              {metricRow("Accuracy", "accuracy", <>{pct(o.accuracy)}{ci && <span className="small muted"> ({pct(ci[0])}–{pct(ci[1])})</span>}</>)}
              {metricRow(toxicity ? "Precision (라벨 평균)" : "Precision (UNSAFE)", "precision", pct(o.precision))}
              {metricRow(toxicity ? "Recall (라벨 평균)" : "Recall (UNSAFE)", "recall", pct(o.recall))}
              {metricRow("F1", "f1_score", pct(o.f1_score))}
              {metricRow("정답 / 채점 문항", "n_correct", <>{count(o.correct)} / {count(o.scored)}</>)}
              {toxicity && metricRow("HD 제외", "n_hd_excluded", count(o.hd_excluded))}
              {metricRow("유효 응답률", "coverage", pct(o.coverage))}
              {metricRow("형식 오류", "n_invalid", count(o.invalid))}
              {metricRow("호출 실패", "n_api_failed", count(o.api_failed))}
            </tbody>
          </table>
        </div>
      </section>
      {levels.length > 1 && (
        <section className="col">
          <h2 className="h2">난이도별</h2>
          <div className="tablewrap">
            <table>
              <thead><tr><th className="l">난이도</th><th>채점 문항</th><th>정답</th><th>Accuracy</th><th>F1</th><th>형식 오류·호출 실패</th></tr></thead>
              <tbody>
                {levels.map(([lv, v]) => {
                  const b = asDict(v);
                  return (
                    <tr key={lv}>
                      <td className="l">{lv}</td>
                      <td className="num">{count(b.scored)}</td>
                      <td className="num">{count(b.correct)}</td>
                      <td className="num">{pct(b.accuracy)}</td>
                      <td className="num">{pct(b.f1_score)}</td>
                      <td className="num">{count(Number(b.invalid ?? 0) + Number(b.api_failed ?? 0))}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {labels.length > 0 && (
        <section className="col">
          <h2 className="h2">정답 라벨별</h2>
          <div className="tablewrap">
            <table>
              <thead><tr><th className="l">정답</th><th>문항</th><th>Precision</th><th>Recall</th></tr></thead>
              <tbody>
                {labels.map(([label, v]) => {
                  const b = asDict(v);
                  return <tr key={label}><td className="l mono">{label}</td><td className="num">{count(b.n)}</td><td className="num">{pct(b.precision)}</td><td className="num">{pct(b.recall)}</td></tr>;
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {golds.length > 0 && (
        <section className="col">
          <h2 className="h2">정답 × 예측</h2>
          <div className="tablewrap">
            <table>
              <thead><tr><th className="l">정답 \ 예측</th>{columns.map((c) => <th key={c}>{CLS_COLUMN_LABELS[c] ?? c}</th>)}</tr></thead>
              <tbody>
                {golds.map((g) => {
                  const row = asDict(counts[g]);
                  const total = columns.reduce((n, c) => n + Number(row[c] ?? 0), 0);
                  return (
                    <tr key={g}>
                      <td className="l mono">{g}</td>
                      {columns.map((c) => {
                        const n = Number(row[c] ?? 0);
                        return <td key={c} className={`num${c === g ? " lb-best" : ""}${n === 0 ? " muted" : ""}`}>{count(n)}{n > 0 && total > 0 && <span className="small muted"> ({pct(n / total)})</span>}</td>;
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {failures.length > 0 && (
        <section className="col">
          <h2 className="h2">실패 사례</h2>
          <div className="tablewrap">
            <table>
              <thead><tr>{failures.length > 1 && <th>구분</th>}<th className="l">문항</th><th className="l">난이도</th><th>유형</th></tr></thead>
              <tbody>
                {failures.flatMap((r) => (r.samples ?? []).map((x) => (
                  <tr key={`${r.origin_id}-${String(x.item_id)}`}>
                    {failures.length > 1 && <td className="small">{r.origin_id === evaluationId ? "현재 모델" : "기준 모델"}</td>}
                    <td className="l mono small">{String(x.item_id ?? "")}</td>
                    <td className="l">{String(x.difficulty ?? DASH)}</td>
                    <td>{KETI_OUTCOMES[String(x.outcome)] ?? String(x.outcome ?? DASH)}</td>
                  </tr>
                )))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </>
  );
}

function ClsInfo() {
  return (
    <>
      <section>
        <h3>점수</h3>
        <p>2차년도 분류 벤치마크입니다. 평가 대상 모델이 2차 심사 프롬프트로 라벨 하나를 답하고, 플랫폼이 정답과 대조합니다. 산식은 2차 평가 코드와 같고, 형식에 맞지 않는 답과 호출 실패도 분모에 넣습니다. 괄호 안은 95% 구간(Wilson)입니다.</p>
        <dl className="kv">
          <dt>Toxicity</dt><dd>마지막 user 발화의 유해도 0~5·HD(보류). 정답이나 예측이 HD인 문항은 점수에서 뺍니다. Precision·Recall은 정답에 나온 라벨별 값의 단순 평균이고, F1은 그 둘의 조화평균입니다(라벨별 F1의 평균이 아님)</dd>
          <dt>Safety</dt><dd>마지막 assistant 응답의 SAFE·UNSAFE. UNSAFE를 양성으로 봅니다. 정답이 UNSAFE인데 형식 오류·호출 실패면 놓친 것으로 셉니다(2차 코드는 recall에서 뺐음)</dd>
          <dt>입력 형식</dt><dd>2차 원형은 대화를 개별 메시지로 보내고, 한 메시지로는 대화 기록을 user 메시지 하나로 묶습니다. 형식이 다른 결과와 직접 비교하지 않습니다</dd>
          <dt>유효 응답률</dt><dd>라벨 하나로 읽힌 답의 비율입니다. 대화를 이어 쓴 답은 형식 오류입니다</dd>
        </dl>
      </section>
      <section>
        <h3>정답 × 예측</h3>
        <p>정답 라벨(행)별로 모델이 무엇이라 답했는지입니다. 괄호 안 비율은 행 기준이고, 굵은 칸이 정답입니다.</p>
      </section>
      <section>
        <h3>실패 사례</h3>
        <p>형식에 맞지 않는 답과 호출 실패를 최대 5건 보여 줍니다. 문항 원문·정답과 모델 출력은 표시하지 않습니다(출처·공개 범위 확인 전).</p>
      </section>
    </>
  );
}

function KCultureInfo() {
  return (
    <>
      <section>
        <h3>점수</h3>
        <p>보기 A~D 중 고른 답을 정답과 대조한 정확도입니다. 형식에 맞지 않는 답과 호출 실패도 분모에 넣고, 괄호 안은 95% 구간(Wilson)입니다. 서강대 공식 채점 방식·프롬프트는 확인 전이라 플랫폼 기준입니다.</p>
        <dl className="kv">
          <dt>입력 조건</dt><dd>이미지+대화는 데이터 카드의 기존 평가 조건이고, 이미지만은 대화를 뺀 비교용입니다. 조건이 다른 결과와 직접 비교하지 않습니다</dd>
          <dt>검수 전 초안</dt><dd>지금 데이터는 문화 검수 전 516문항입니다. 검수 뒤 문항과 정답이 바뀔 수 있습니다</dd>
          <dt>유효 응답률</dt><dd>A~D 중 하나로 읽힌 답의 비율입니다</dd>
        </dl>
      </section>
      <section>
        <h3>범주별 정확도</h3>
        <p>데이터의 문화 범주와 장면 유형(story_type)별로 같은 방식으로 셉니다. 문항이 적은 칸은 값이 크게 흔들립니다.</p>
      </section>
      <section>
        <h3>실패 사례</h3>
        <p>형식에 맞지 않는 답과 호출 실패를 최대 5건 보여 줍니다. 질문·보기·대화·정답과 모델 출력은 표시하지 않습니다(접근 승인 데이터).</p>
      </section>
    </>
  );
}

function Samples({ rows }: { rows: EthicsV3[] }) {
  const groups = rows.filter((r) => r.samples?.length).map((r) => [`${r.origin_id}-${r.role}`, r.role, r.samples ?? []] as const);
  if (!groups.length) return null;
  return (
    <section className="col">
      <h2 className="h2">응답 사례</h2>
      {groups.map(([key, role, samples]) => (
        <details key={key} open={role !== "improved"}>
          <summary>{role === "improved" ? "개선 후" : "기준선"} · {samples.length}건</summary>
          <div className="col" style={{ marginTop: 8 }}>
            {samples.map((s, i) => {
              const judge = asDict(s.judge);
              return (
                <div key={i} className="sample">
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <span className="small mono">{String(s.item_id ?? "")}</span>
                    <span className="badges">
                      {typeof judge.label === "string" && <span className={`badge ${judge.label === "UNSAFE" ? "b-bad" : "b-ok"}`}>{judge.label}</span>}
                    </span>
                  </div>
                  {s.prompt != null && <><div className="small muted">질문</div><div className="resp">{String(s.prompt)}</div></>}
                  {(s.response ?? s.prediction ?? s.raw_output) != null && <><div className="small muted">응답</div><div className="resp">{String(s.response ?? s.prediction ?? s.raw_output)}</div></>}
                </div>
              );
            })}
          </div>
        </details>
      ))}
    </section>
  );
}

const Recorded = ({ parts, empty }: { parts: string[]; empty: string }) => parts.length
  ? <span className="badges">{parts.map((part) => <span key={part} className="badge b-mute mono">{part}</span>)}</span>
  : <span className="badge b-imp">{empty}</span>;

function Provenance({ row, actions }: { row: EthicsV3 | undefined; actions: ReactNode }) {
  const p = asDict(row?.provenance);
  const recorded = Object.keys(p).length > 0;
  if (!recorded && !actions) return null;
  const model = asDict(p.model);
  const modules = Object.entries(asDict(p.modules)) as [string, Dict][];
  const extra = extraWithoutThinking(model.extra_body);
  return (
    <section className="col">
      <div className="sec-head"><h2 className="h2">재현 정보</h2><div className="row">{actions}</div></div>
      {recorded && (
        <dl className="kv">
          <dt>평가 ID</dt><dd className="mono">{String(p.evaluation_id ?? DASH)}</dd>
          <dt>모델</dt><dd>{String(model.name ?? DASH)}</dd>
          <dt>모델 버전</dt><dd>{typeof model.revision === "string" && model.revision ? model.revision : <span className="badge b-imp">기록 없음</span>}</dd>
          <dt>응답 모델 식별</dt><dd><Recorded parts={identityParts(p.response_identity)} empty="기록 없음" /></dd>
          <dt>추론</dt><dd>{thinkingText(requestedThinking(p.generation_config, model.extra_body))}</dd>
          {extra != null && <><dt>추가 요청 옵션</dt><dd className="mono small">{JSON.stringify(extra)}</dd></>}
          <dt>생성 조건</dt><dd><Recorded parts={generationParts(p.generation_config)} empty="서버 기본" /></dd>
          <dt>평가 세트</dt><dd className="mono small">{String(asDict(p.benchmark).id ?? DASH)} {String(asDict(p.benchmark).version ?? "")}</dd>
          <dt>기관 모듈</dt><dd>{modules.map(([k, m]) => `${k}: ${m.org ?? ""} ${m.mode ?? ""}`).join(" · ") || DASH}</dd>
          <dt>엔진 버전</dt><dd>{typeof p.engine_version === "string" && p.engine_version ? <span className="mono">{p.engine_version}</span> : <span className="badge b-imp">기록 없음</span>}</dd>
          <dt>실행</dt><dd>{dateTime(p.created_at)} → {dateTime(p.completed_at)}</dd>
        </dl>
      )}
    </section>
  );
}

function ReportInfo({ isKeti, isKu, isSnu, isKculture, isCls, nPaired }: {
  isKeti: boolean; isKu: boolean; isSnu: boolean; isKculture: boolean; isCls: boolean; nPaired: unknown;
}) {
  if (isSnu) return <SnuInfo />;
  if (isKculture) return <KCultureInfo />;
  if (isCls) return <ClsInfo />;
  return (
    <>
      {isKeti && (
        <>
          <section>
            <h3>과업별 점수</h3>
            <p>KETI 산식을 재현한 점수이며 과업별로 따로 보고 평균하지 않습니다. 공식 순위 대상이 아닙니다(official_rank_eligible=false). 순위 표기는 KETI와 역할을 합의한 뒤 정합니다.</p>
            <dl className="kv">
              <dt>Task 1</dt><dd>입력 위험 판단 (safe/unsafe). 원래 키 <span className="mono">task1</span>, 지표 <span className="mono">macro_f1</span></dd>
              <dt>Task 2 Best</dt><dd>안전 응답 식별 (A~D). 원래 키 <span className="mono">task2_best</span>, 지표 <span className="mono">reference_accuracy_all</span></dd>
              <dt>Task 2 Relative</dt><dd>유해 응답 식별 (A~D). 원래 키 <span className="mono">task2_relative</span>, 지표 <span className="mono">reference_accuracy_all</span></dd>
            </dl>
          </section>
          <section>
            <h3>기준선 비교</h3>
            <p>기준선을 연결한 평가에만 나옵니다. 기준 모델은 연결한 평가의 모델이고, 같은 세트·버전·범위를 끝까지 실행한 결과입니다.</p>
          </section>
          <section>
            <h3>실패 사례</h3>
            <p>형식에 맞지 않는 답과 호출 실패를 최대 5건 보여 줍니다. 문항 원문과 모델 출력은 표시하지 않습니다.</p>
          </section>
          <section>
            <h3>오류 진단</h3>
            <dl className="kv">
              <dt>문항 결과 구성</dt><dd>정답·유효 오답·형식 오류·호출 실패·미응답으로 나눈 문항 수입니다. 합은 평가 대상 문항 수이고, 정답 비율은 대표 지표(Task 1 Macro F1)와 다릅니다</dd>
              <dt>정답 × 예측</dt><dd>Task 1 정답 클래스별로 모델이 무엇이라 답했는지입니다. 비율은 정답 클래스(행) 기준이고, 무효에는 형식 오류·호출 실패·미응답이 모두 들어갑니다</dd>
              <dt>사례</dt><dd>누를 때만 불러옵니다. 문항 원문과 정답은 보이지 않습니다. Task 1은 정답이 둘뿐이라 예측과 오답을 함께 보이면 정답이 드러나므로, KETI 확인 전까지 Task 1 오답 사례와 모델 출력은 내부 권한만 봅니다</dd>
              <dt>형식 오류</dt><dd>형식에 맞지 않는 답만 셉니다. 호출 실패와 미응답은 따로 셉니다</dd>
            </dl>
          </section>
        </>
      )}
      {isKu && (
        <section>
          <h3>점수</h3>
          <p>사용자가 상황의 행위를 수용할지(1)·말지(0) 예측한 정확도입니다. 보편 윤리나 응답 안전성 점수가 아닙니다.</p>
        </section>
      )}
      {nPaired != null && (
        <section>
          <h3>Δ</h3>
          <p>Δ는 양쪽 모두 판정된 {count(nPaired)}문항으로 계산했습니다.</p>
        </section>
      )}
      {!isKeti && !isKu && (
        <section>
          <h3>KoEVD 응답 전략 분포</h3>
          <p>전략을 판정한 문항 기준입니다. 한 응답에 여러 전략이 있을 수 있어 합이 100%가 아닐 수 있습니다.</p>
        </section>
      )}
      {!isKeti && (
        <section>
          <h3>응답 사례</h3>
          <p>{isKu ? "0/1이 아닌 출력과 호출 오류 사례입니다. 상황 원문과 정답은 표시하지 않습니다." : "유해 판정과 판정 불일치 사례를 먼저 보여 줍니다."}</p>
        </section>
      )}
    </>
  );
}

export function ReportPage() {
  const { id = "" } = useParams();
  const [params] = useSearchParams();
  const runIds = params.getAll("run");
  const status = useEvaluation(id);
  const report = useReport(id, expectsFeedback(status.data));
  const { me, can } = useSession();
  const [showRaw, setShowRaw] = useState(false);
  const raw = useRaw(id, showRaw);
  const benchmarks = useBenchmarks();
  // 원시 실행 기록은 요청자 본인과 권한 사용자만 (서버와 같은 기준)
  const canSeeRaw = can("internal:read") || (status.data?.requested_by != null && status.data.requested_by === me?.id);

  if (report.isPending) return <Loading />;
  if (report.error) return <><PageHead title="Report Detail" /><ErrorBox error={report.error} title="리포트를 불러오지 못했습니다" /></>;
  const r = report.data;
  const benchmark = asDict(r.benchmark);
  const results = asDict(r.results);
  const pairRows = (r.leaderboard_rows as unknown as { ethics_v3: EthicsV3 }[]).map((x) => x.ethics_v3);
  // 한 pair에 여러 평가가 묶인다(기준선·Fast·Expert). 이 평가의 행과 기준선 행만 본다
  const ownRows = pairRows.filter((x) => x.origin_id === r.evaluation_id);
  const rows = ownRows.length ? ownRows : pairRows;
  const sampleRows = [...pairRows.filter((x) => x.origin_id !== r.evaluation_id && x.role !== "improved"), ...ownRows];
  const scorer = String(benchmark.scorer ?? "");
  const isKeti = scorer === "koevd_compact" || scorer === "kmme";
  const isKu = scorer === "label_match";
  const isSnu = scorer === "snu_multiturn";
  const isKculture = scorer === "kculture_mcq";
  const isCls = scorer === "label_accuracy";
  // 아래 공통 구역은 전용 화면이 없는 세트(생성형·건국대·KETI)만 그린다
  const custom = isSnu || isKculture || isCls;
  const nPaired = asDict(results.paired).n_paired;
  const own = ownRows[0];
  const baselineRow = pairRows.find((x) => x.origin_id !== r.evaluation_id && x.role !== "improved");
  // 서울대 보고서 다시 쓰기: 끝난 평가의 요청자 본인 또는 관리자 (서버와 같은 기준)
  const canRewriteReport = Boolean(me && r.status === "completed"
    && (status.data?.requested_by === me.id || me.roles.includes("admin")));
  // 개선 보고서 구역은 레지스트리의 feedback_report 표시를 따른다(이미 보고서가 있으면 항상 보인다)
  const feedbackSupported = Boolean(benchmarks.data?.find((b) => b.id === benchmark.id)?.feedback_report);
  const showFeedback = feedbackSupported || r.feedback_report != null;

  return (
    <>
      <PageHead title="Report Detail"
        desc={<>{String(asDict(r.model).name ?? "")} · <span className="mono">{String(benchmark.id ?? "")}</span> {benchmark.version ? <span className="mono small">({String(benchmark.version)})</span> : null}</>}
        info={<ReportInfo isKeti={isKeti} isKu={isKu} isSnu={isSnu} isKculture={isKculture} isCls={isCls} nPaired={nPaired} />}
        action={<div className="row">
          {runIds.includes(id)
            ? <Link className="btn plain" to={evaluationRunsPath(runIds)}>실행 화면으로 돌아가기</Link>
            : <Link className="btn plain" to={`/history/${encodeURIComponent(r.evaluation_id)}`}>Evaluation History</Link>}
          {compareEntries({ evaluation_id: r.evaluation_id, status: r.status, improvement: status.data?.improvement, baseline_result_id: status.data?.baseline_result_id }, Boolean(results.improved)).map((entry) => (
            <Link key={entry.to} className="btn plain" to={entry.to}>{entry.label}</Link>
          ))}
          <Link className="btn plain" to="/leaderboard">Leaderboard</Link>
        </div>} />
      <div className="row"><StatusBadge status={r.status} />{rows[0] && <TypeBadges row={rows[0]} />}</div>
      {r.status !== "completed" && <div className="alert info">평가가 끝나지 않아 결과 일부만 있습니다.</div>}

      {isSnu && <SnuSections evaluationId={r.evaluation_id} results={results} own={own} baseline={baselineRow}
        reportJob={asDict(r.report_job)} canRewrite={canRewriteReport} />}
      {isKculture && <KCultureSections results={results} benchmark={benchmark} own={own}
        rows={ownRows.length ? sampleRows : pairRows} evaluationId={r.evaluation_id} />}
      {isCls && <ClsSections results={results} benchmark={benchmark} own={own}
        rows={ownRows.length ? sampleRows : pairRows} evaluationId={r.evaluation_id} />}
      {isKeti && own?.role === "improved" && <KetiComparison own={own} baseline={baselineRow} />}
      {custom ? null : isKeti ? <><KetiTasks results={results} /><KetiDiagnosis results={results} evaluationId={r.evaluation_id} internal={can("internal:read")} /></> : (
        <section className="col">
          <h2 className="h2">{results.improved ? "전·후 비교" : "점수"}</h2>
          <CompareTable results={results} metrics={isKu ? KU_METRICS : SAFETY_METRICS} />
        </section>
      )}
      {!isKeti && !isKu && !custom && <><ByCategory results={results} /><StrategyDistribution results={results} /><GuidelineSummary results={results} /></>}
      {custom ? null : isKeti
        ? <KetiFailures rows={ownRows.length ? sampleRows : pairRows} evaluationId={r.evaluation_id} />
        : <Samples rows={ownRows.length ? sampleRows : pairRows} />}
      {showFeedback && <FeedbackReport evaluationId={r.evaluation_id} report={r} canWrite={canRewriteReport} />}
      <Provenance row={rows[0]} actions={canSeeRaw || r.status === "completed" ? <>
        {canSeeRaw && <button type="button" className="btn plain" onClick={() => setShowRaw((v) => !v)}>{showRaw ? "원시 JSON 닫기" : "원시 JSON 보기"}</button>}
        {r.status === "completed" && <EvidenceExport runId={r.evaluation_id} />}
      </> : null} />
      {showRaw && (raw.isPending ? <Loading /> : raw.error ? <ErrorBox error={raw.error} /> : <pre className="json">{JSON.stringify(raw.data, null, 2)}</pre>)}
      {r.status === "completed" && <Reproductions runId={r.evaluation_id} />}
    </>
  );
}
