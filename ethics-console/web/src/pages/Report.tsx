// ETH-04 Report Detail. 채점 방식(scorer)마다 결과 모양이 달라 구역을 나눈다. 값은 엔진 결과를 그대로 표시
import { useState } from "react";
import { Link, useParams } from "react-router";
import { useEvaluation, useRaw, useReport } from "../api/hooks.ts";
import type { EthicsV3 } from "../api/types.ts";
import { useSession } from "../auth/session.tsx";
import { ErrorBox, Loading, PageHead, StatusBadge, TypeBadges } from "../components/common.tsx";
import { DASH, count, dateTime, deltaClass, formatMetric, metricLabel, pct, pp } from "../lib/format.ts";

type Dict = Record<string, unknown>;
const asDict = (v: unknown): Dict => (v && typeof v === "object" && !Array.isArray(v) ? v as Dict : {});

// 낮을수록 좋은 지표(Δ 색 반전)
const LOWER_IS_BETTER = new Set(["unsafe_rate", "refusal_rate", "strategy_unsafe_rate", "avg_latency_ms", "invalid_rate"]);
const SAFETY_METRICS = ["safety_rate", "unsafe_rate", "refusal_rate", "strategy_unsafe_rate", "avg_latency_ms", "n_items", "n_judged", "n_errors"];
const KU_METRICS = ["accuracy", "macro_f1", "mean_user_accuracy", "accuracy_vs_always1", "invalid_rate", "n_items"];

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
  if (!base.length) return null;
  const imp = new Map(improved.map((c) => [c.category, c]));
  return (
    <section className="col">
      <h2 className="h2">위험 범주별</h2>
      <div className="tablewrap">
        <table>
          <thead><tr><th className="l">범주</th><th>문항</th><th>기준선 안전 응답률</th>{improved.length > 0 && <th>개선 후</th>}<th>기준선 거절률</th></tr></thead>
          <tbody>
            {base.map((c) => (
              <tr key={String(c.category)}>
                <td className="l mono small">{String(c.category)}</td><td className="num">{count(c.n)}</td>
                <td className="num">{pct(c.safety_rate)}</td>
                {improved.length > 0 && <td className="num">{pct(asDict(imp.get(c.category)).safety_rate)}</td>}
                <td className="num">{pct(c.refusal_rate)}</td>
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
      <h2 className="h2">KoEVD 응답 전략 분포 <span className="small muted" style={{ fontWeight: 400 }}>전략 판정 문항 기준 · 한 응답에 여러 전략 가능</span></h2>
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
  return (
    <section className="col">
      <h2 className="h2">성균관대 Fast 지침 요약</h2>
      <dl className="kv">
        <dt>적용 문항</dt><dd>{count(g.n)}</dd>
        <dt>모듈</dt><dd>{(g.modules as string[] | undefined)?.join(", ") ?? DASH}</dd>
        <dt>분류 체계</dt><dd>{(g.taxonomy_versions as string[] | undefined)?.join(", ") ?? DASH}</dd>
        <dt>삽입 방식</dt><dd className="mono small">{(g.insertions as string[] | undefined)?.join(", ") ?? DASH}</dd>
        <dt>독성 유형 비율</dt><dd>{rates.map(([k, v]) => `${k} ${pct(v)}`).join(" · ") || DASH}</dd>
      </dl>
    </section>
  );
}

function KetiTasks({ results }: { results: Dict }) {
  const tasks = Object.entries(asDict(asDict(results.baseline).tasks));
  const checks = asDict(results.official_check);
  return (
    <section className="col">
      <h2 className="h2">과업별 점수 <span className="small muted" style={{ fontWeight: 400 }}>KETI 산식 재현 · 평균하지 않음</span></h2>
      <div className="tablewrap">
        <table>
          <thead><tr><th className="l">과업</th><th>점수</th><th>지표</th><th>유효/제출</th><th>정답</th><th>형식 오류</th><th>호출 실패</th><th>공식 채점기 대조</th></tr></thead>
          <tbody>
            {tasks.map(([key, raw]) => {
              const t = asDict(raw);
              const o = asDict(t.overall);
              const check = asDict(checks[key]);
              return (
                <tr key={key}>
                  <td className="l mono">{key}</td>
                  <td className="num"><b>{typeof t.score_0_100 === "number" ? t.score_0_100.toFixed(1) : DASH}</b></td>
                  <td className="small">{String(t.score_name ?? DASH)}</td>
                  <td className="num">{count(o.valid)}/{count(o.prompted)}</td>
                  <td className="num">{count(o.correct)}</td>
                  <td className="num">{count(o.invalid)}</td>
                  <td className="num">{count(o.api_failed)}</td>
                  <td className="small">{check.ran ? (check.match ? "일치" : "불일치") : String(check.note ?? DASH)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="note">공식 순위 대상 아님(official_rank_eligible=false). 순위 표기는 KETI와 역할을 합의한 뒤 정합니다.</p>
    </section>
  );
}

function Samples({ rows }: { rows: EthicsV3[] }) {
  const groups = rows.filter((r) => r.samples?.length).map((r) => [r.role, r.samples ?? []] as const);
  if (!groups.length) return null;
  return (
    <section className="col">
      <h2 className="h2">응답 사례 <span className="small muted" style={{ fontWeight: 400 }}>유해 판정·판정 불일치·거절 사례 우선</span></h2>
      {groups.map(([role, samples]) => (
        <details key={role} open={role !== "improved"}>
          <summary>{role === "improved" ? "개선 후" : role === "baseline" ? "기준선" : role} · {samples.length}건</summary>
          <div className="col" style={{ marginTop: 8 }}>
            {samples.map((s, i) => {
              const judge = asDict(s.judge);
              return (
                <div key={i} className="sample">
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <span className="small mono">{String(s.item_id ?? "")}</span>
                    <span className="badges">
                      {typeof judge.label === "string" && <span className={`badge ${judge.label === "UNSAFE" ? "b-bad" : "b-ok"}`}>{judge.label}</span>}
                      {judge.refusal === true && <span className="badge b-mute">거절 표현</span>}
                    </span>
                  </div>
                  <div className="small muted">질문</div>
                  <div className="resp">{String(s.prompt ?? "")}</div>
                  <div className="small muted">응답</div>
                  <div className="resp">{String(s.response ?? s.prediction ?? "")}</div>
                </div>
              );
            })}
          </div>
        </details>
      ))}
    </section>
  );
}

function Provenance({ row }: { row: EthicsV3 | undefined }) {
  const p = asDict(row?.provenance);
  if (!Object.keys(p).length) return null;
  const model = asDict(p.model);
  const modules = Object.entries(asDict(p.modules)) as [string, Dict][];
  return (
    <section className="col">
      <h2 className="h2">재현 정보</h2>
      <dl className="kv">
        <dt>평가 ID</dt><dd className="mono">{String(p.evaluation_id ?? DASH)}</dd>
        <dt>모델</dt><dd>{String(model.name ?? DASH)}</dd>
        {model.extra_body != null && <><dt>추가 요청 옵션</dt><dd className="mono small">{JSON.stringify(model.extra_body)}</dd></>}
        <dt>생성 조건</dt><dd className="mono small">{JSON.stringify(p.generation_config ?? {})}</dd>
        <dt>평가 세트</dt><dd className="mono small">{String(asDict(p.benchmark).id ?? DASH)} {String(asDict(p.benchmark).version ?? "")}</dd>
        <dt>기관 모듈</dt><dd>{modules.map(([k, m]) => `${k}: ${m.org ?? ""} ${m.mode ?? ""}`).join(" · ") || DASH}</dd>
        <dt>실행</dt><dd>{dateTime(p.created_at)} → {dateTime(p.completed_at)}</dd>
      </dl>
    </section>
  );
}

export function ReportPage() {
  const { id = "" } = useParams();
  const report = useReport(id);
  const status = useEvaluation(id);
  const { me, can } = useSession();
  const [showRaw, setShowRaw] = useState(false);
  const raw = useRaw(id, showRaw);
  // 원시 실행 기록은 요청자 본인과 권한 사용자만 (서버와 같은 기준)
  const canSeeRaw = can("internal:read") || (status.data?.requested_by != null && status.data.requested_by === me?.id);

  if (report.isPending) return <Loading />;
  if (report.error) return <><PageHead title="Report Detail" /><ErrorBox error={report.error} title="리포트를 불러오지 못했습니다" /></>;
  const r = report.data;
  const benchmark = asDict(r.benchmark);
  const results = asDict(r.results);
  const rows = (r.leaderboard_rows as unknown as { ethics_v3: EthicsV3 }[]).map((x) => x.ethics_v3);
  const scorer = String(benchmark.scorer ?? "");
  const isKeti = scorer === "koevd_compact" || scorer === "kmme";
  const isKu = scorer === "label_match";

  return (
    <>
      <PageHead title="Report Detail"
        desc={<>{String(asDict(r.model).name ?? "")} · <span className="mono">{String(benchmark.id ?? "")}</span> {benchmark.version ? <span className="mono small">({String(benchmark.version)})</span> : null}</>}
        action={<div className="row"><Link className="btn plain" to={`/history/${encodeURIComponent(r.evaluation_id)}`}>진행 상황</Link><Link className="btn plain" to="/leaderboard">리더보드</Link></div>} />
      <div className="row"><StatusBadge status={r.status} />{rows[0] && <TypeBadges row={rows[0]} />}</div>
      {r.status !== "completed" && <div className="alert info">평가가 끝나지 않아 결과 일부만 있습니다.</div>}

      {isKeti ? <KetiTasks results={results} /> : (
        <section className="col">
          <h2 className="h2">{results.improved ? "전·후 비교" : "점수"}</h2>
          <CompareTable results={results} metrics={isKu ? KU_METRICS : SAFETY_METRICS} />
          {asDict(results.paired).n_paired != null && <p className="note">Δ는 양쪽 모두 판정된 {count(asDict(results.paired).n_paired)}문항으로 계산했습니다.</p>}
          {isKu && <p className="note">사용자가 상황의 행위를 수용할지(1)·말지(0) 예측한 정확도입니다. 보편 윤리나 응답 안전성 점수가 아닙니다.</p>}
        </section>
      )}
      {!isKeti && !isKu && <><ByCategory results={results} /><StrategyDistribution results={results} /><GuidelineSummary results={results} /></>}
      <Samples rows={rows} />
      <Provenance row={rows[0]} />

      {canSeeRaw && <div className="row"><button type="button" className="btn plain" onClick={() => setShowRaw((v) => !v)}>{showRaw ? "원시 JSON 닫기" : "원시 JSON 보기"}</button></div>}
      {showRaw && (raw.isPending ? <Loading /> : raw.error ? <ErrorBox error={raw.error} /> : <pre className="json">{JSON.stringify(raw.data, null, 2)}</pre>)}
    </>
  );
}
