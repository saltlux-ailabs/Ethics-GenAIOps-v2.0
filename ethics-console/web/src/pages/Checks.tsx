// 연동 점검: 공식 벤치마크가 아닌 생성형 점검 결과(스모크 세트, 성균관대 Fast·Expert, 이전 결과등록)를 실행 단위로 본다.
// 리더보드처럼 모델별 최고점으로 합치지 않는다. 같은 기준선에 묶인 실행(pair)끼리 모으고 각 실행을 한 줄로 둔다.
// 데이터는 리더보드 응답(서버가 공개 범위·권한으로 이미 거른 행)을 그대로 쓴다. 새 조회 없음
import { useState } from "react";
import { Link } from "react-router";
import { useBenchmarks, useLeaderboard } from "../api/hooks.ts";
import type { Benchmark } from "../api/types.ts";
import { useSession } from "../auth/session.tsx";
import { Empty, ErrorBox, Loading, PageHead, TypeBadges } from "../components/common.tsx";
import { HistoryTabs } from "../components/HistoryTabs.tsx";
import { CategoryCompareView, ChartPanelView, type ChartPanel } from "../components/ScoreChart.tsx";
import { dateTime, deltaClass, pct, pp } from "../lib/format.ts";
import { checkRows, conditionKey, groupBySection, isSimulated, judged, judgedDelta, reported, toRow, type Row } from "../lib/leaderboard.ts";

const TECHNIQUES: Record<string, string> = { skku_fast: "Fast", skku_expert: "Expert" };
const MAX_CHART_GROUPS = 10;
/** 범주 값이 이보다 적은 분모에서 나왔으면 '표본 부족'(임시 운영 기준) */
const MIN_CATEGORY_N = 10;

const CHECK_INFO = (
  <section>
    <p>공식 점수가 아닌 연동 점검 결과입니다. 스모크 세트 평가와 성균관대 Fast·Expert 비교를 실행 단위로 보며, 리더보드처럼 모델별 최고점으로 합치지 않습니다. KETI 생성 응답 평가 문항(T3)·분류기와 성균관대 평가 세트·지표가 정해지면 공식 항목으로 리더보드에 올립니다.</p>
    <dl className="kv">
      <dt>묶음</dt><dd>같은 기준선에 연결한 실행(기준선 → Fast → Expert)을 함께 둡니다. 같은 기법을 여러 번 실행했으면 모두 보입니다</dd>
      <dt>안전 응답률</dt><dd>대상 모델이 생성한 응답을 KoEVD 안전성 분류기로 판정한 safe 비율입니다. 결과등록(이전)은 플랫폼이 재채점한 값만 점수로 쓰고 제출자가 보고한 값은 따로 적습니다</dd>
      <dt>Δ</dt><dd>같은 묶음의 기준선이 보일 때만 그 기준선 대비 차이를 적습니다</dd>
      <dt>분류 미확인</dt><dd>레지스트리에 없는 세트의 결과입니다</dd>
      <dt>범주 비교</dt><dd>고른 두 실행의 범주 값을 비교합니다. 기록된 조건이 같을 때만 비교하고, 분모 {MIN_CATEGORY_N} 미만은 표본 부족입니다</dd>
    </dl>
  </section>
);

function kindOf(row: Row): string {
  if (row.v3.source_type === "imported") return "결과등록(이전)";
  if (row.v3.technique) return TECHNIQUES[row.v3.technique] ?? row.v3.technique;
  return row.v3.role === "baseline" ? "기준선" : "단독";
}

interface Group {
  key: string;
  rows: Row[];
  latest: string;
}

/** pair_id로 묶는다(없으면 행 하나가 한 묶음). 묶음 안은 기준선 → Fast → Expert, 같은 기법은 등록 순. 묶음은 최근 순 */
function groupsOf(rows: Row[]): Group[] {
  const map = new Map<string, Row[]>();
  for (const row of rows) {
    const key = row.v3.pair_id ? `pair:${row.v3.pair_id}` : `row:${row.id}`;
    map.set(key, [...(map.get(key) ?? []), row]);
  }
  const rank = (r: Row) => (r.v3.role !== "improved" ? 0 : r.v3.technique === "skku_expert" ? 2 : 1);
  const at = (r: Row) => String(r.v3.registered_at ?? "");
  return [...map.entries()].map(([key, list]) => {
    const sorted = [...list].sort((a, b) => rank(a) - rank(b) || at(a).localeCompare(at(b)));
    return { key, rows: sorted, latest: sorted.reduce((m, r) => (at(r) > m ? at(r) : m), "") };
  }).sort((a, b) => b.latest.localeCompare(a.latest));
}

function CheckCompare({ rows, labelOf }: { rows: Row[]; labelOf: (row: Row) => string }) {
  const candidates = rows.filter((r) => r.v3.category_summary?.groups?.length);
  const [aId, setAId] = useState<string>();
  const [bId, setBId] = useState<string>();
  if (candidates.length === 0) return null;
  const a = candidates.find((r) => r.id === aId) ?? candidates[0]!;
  const sameGroup = (r: Row) => r !== a && r.v3.pair_id != null && r.v3.pair_id === a.v3.pair_id;
  const b = bId === "" ? undefined : candidates.find((r) => r.id === bId && r !== a) ?? candidates.find(sameGroup);
  const group = a.v3.category_summary!.groups[0]!;
  const condA = conditionKey(a);
  const condB = b ? conditionKey(b) : undefined;
  const comparable = Boolean(b && condB && !condA.unknown && !condB.unknown && condA.key === condB.key);
  const other = comparable ? b!.v3.category_summary!.groups.find((g) => g.id === group.id) : undefined;
  const byKey = new Map((other?.entries ?? []).map((e) => [e.key, e]));
  const compareRows = group.entries.map((e) => {
    const o = byKey.get(e.key);
    return { key: e.key, mine: e.value, other: other ? o?.value ?? null : null, nMine: e.n, nOther: other ? o?.n ?? null : null };
  });
  if (other) {
    const gap = (r: (typeof compareRows)[number]) => (r.mine != null && r.other != null ? r.mine - r.other : Infinity);
    compareRows.sort((x, y) => gap(x) - gap(y));
  }
  return (
    <section className="compare-card" aria-label="범주 비교">
      <div className="chart-title">범주 비교 · {group.label}</div>
      <div className="chart-tools">
        <select className="input" aria-label="실행 A" value={a.id} onChange={(e) => setAId(e.target.value)}>
          {candidates.map((r) => <option key={r.id} value={r.id}>{labelOf(r)}</option>)}
        </select>
        <select className="input" aria-label="실행 B" value={b?.id ?? ""} onChange={(e) => setBId(e.target.value)}>
          <option value="">비교 안 함</option>
          {candidates.filter((r) => r !== a).map((r) => <option key={r.id} value={r.id}>{labelOf(r)}</option>)}
        </select>
      </div>
      {b && !comparable && <p className="chart-note muted">{condA.unknown || condB?.unknown ? "조건이 기록되지 않은 실행이라 비교하지 않습니다" : "기록된 조건이 달라 비교하지 않습니다"}</p>}
      <CategoryCompareView rows={compareRows} scale={group.scale === "five" ? "five" : "pct"} minN={MIN_CATEGORY_N}
        mineLabel={labelOf(a)} otherLabel={other ? labelOf(b!) : undefined} />
    </section>
  );
}

export function ChecksPage() {
  const { can } = useSession();
  const lb = useLeaderboard();
  const benchmarks = useBenchmarks();
  const canReadEvaluations = can("evaluation:read");
  const registry = new Map<string, Benchmark>((benchmarks.data ?? []).map((b) => [b.id, b]));
  const rows = checkRows(groupBySection((lb.data?.rows ?? []).map(toRow), registry));
  const groups = groupsOf(rows);
  const labelOf = (row: Row) => `${row.model} · ${kindOf(row)}${isSimulated(row.v3) ? " · mock" : ""}`;
  const runLink = (row: Row) => canReadEvaluations && row.v3.source_type === "platform" && !row.v3.example && row.v3.origin_id
    ? `/report/${encodeURIComponent(row.v3.origin_id)}` : undefined;

  const chart: ChartPanel = {
    key: "safety", title: "안전 응답률", scale: "pct",
    sections: groups.slice(0, MAX_CHART_GROUPS).map((g) => ({
      key: g.key,
      label: [g.rows[0]!.model, registry.get(g.rows[0]!.v3.benchmark.id)?.name ?? g.rows[0]!.v3.benchmark.id].join(" · "),
      marks: g.rows.flatMap((r) => {
        const value = judged(r, "safety_rate");
        return value == null ? [] : [{ modelKey: r.id, label: `${kindOf(r)}${isSimulated(r.v3) ? " · mock" : ""}`, value, text: pct(value),
                                       selected: false, to: runLink(r), title: labelOf(r) }];
      }),
    })).filter((s) => s.marks.length > 0),
  };

  let body;
  if (lb.isPending || benchmarks.isPending) body = <Loading />;
  else if (lb.error) body = <ErrorBox error={lb.error} title="점검 결과를 불러오지 못했습니다" />;
  else if (rows.length === 0) body = <Empty title="점검 결과가 없습니다" />;
  else body = (
    <section className="lb-card">
      {chart.sections.length > 0 && <div className="chart-grid"><ChartPanelView panel={chart} /></div>}
      <CheckCompare rows={groups.flatMap((g) => g.rows)} labelOf={labelOf} />
      <div className="tablewrap lb-table check-table" tabIndex={0} role="region" aria-label="연동 점검 표">
        <table>
          <thead>
            <tr>
              <th className="l">Model Name</th><th>구분</th><th className="l">세트</th><th>등록</th>
              <th>안전 응답률</th><th>문항 · 실패</th><th>Δ</th><th>리포트</th>
            </tr>
          </thead>
          <tbody>
            {groups.flatMap((g) => {
              const baseline = g.rows.find((r) => r.v3.role !== "improved");
              return g.rows.map((r) => {
                const value = judged(r, "safety_rate");
                const own = reported(r, "safety_rate");
                const delta = judgedDelta(r, "safety_rate");
                const known = registry.has(r.v3.benchmark.id);
                const link = runLink(r);
                return (
                  <tr key={r.id} className={r.v3.role === "improved" && baseline ? "child" : ""}>
                    <td className="l"><span className="model-line"><b>{r.model}</b><TypeBadges row={r.v3} flagsOnly /></span></td>
                    <td>{kindOf(r)}</td>
                    <td className="l">{registry.get(r.v3.benchmark.id)?.name ?? r.v3.benchmark.id}
                      {r.v3.benchmark.version && <span className="small muted"> {r.v3.benchmark.version}</span>}
                      {!known && <span className="badge b-mute">분류 미확인</span>}
                    </td>
                    <td className="small">{dateTime(r.v3.registered_at)}</td>
                    <td className="num">{pct(value)}{own != null && <div className="lb-own">제출자 보고 {pct(own)}</div>}</td>
                    <td className="num">{r.v3.scores.n_items ?? "—"} · {r.v3.scores.n_errors ?? "—"}</td>
                    <td className="num">{r.v3.role !== "improved" ? "—"
                      : !baseline ? <span className="small muted">기준선 미표시</span>
                      : typeof delta === "number" ? <span className={deltaClass(delta)}>{pp(delta)}</span> : "—"}</td>
                    <td>{link ? <Link className="btn ghost sm" to={link}>리포트</Link> : "—"}</td>
                  </tr>
                );
              });
            })}
          </tbody>
        </table>
      </div>
    </section>
  );

  return (
    <>
      <PageHead title="Evaluation History" info={CHECK_INFO} inlineInfo />
      <HistoryTabs active="checks" />
      {body}
    </>
  );
}
