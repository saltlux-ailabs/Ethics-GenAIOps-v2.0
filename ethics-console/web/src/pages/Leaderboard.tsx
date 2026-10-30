// ETH-01 Leader Board. ethics_v3 행(엔진)을 평가 종류별 구역으로 나눠 보여 준다. 2차년도 지표는 연결 전
import { useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { useBenchmarks, useLeaderboard } from "../api/hooks.ts";
import type { Benchmark } from "../api/types.ts";
import { useSession } from "../auth/session.tsx";
import { Empty, ErrorBox, Loading, PageHead, TypeBadges } from "../components/common.tsx";
import { deltaClass, pct, pp } from "../lib/format.ts";
import {
  applyFilters, groupBySection, isChild, isPartial, judged, judgedDelta, ketiScope, orderPairs, reported, reportedDelta, score, toRow,
  type Filters, type Row,
} from "../lib/leaderboard.ts";

type Tab = "text" | "vlm" | "ku" | "imp";

const TABS: [Tab, string, string][] = [
  ["text", "Text LLM", ""],
  ["vlm", "Multimodal VLM", ""],
  ["ku", "개인 판단 예측", "건국대 · WP3"],
  ["imp", "안전성 개선 비교", ""],
];

function Delta({ value, invert = false }: { value: unknown; invert?: boolean }) {
  return <span className={deltaClass(value, invert)}>{pp(value)}</span>;
}

/** 플랫폼 판정 값. 결과등록형이면 제출자 보고 값을 출처를 밝혀 아래에 따로 적는다 */
function JudgedCell({ row, metric }: { row: Row; metric: string }) {
  const own = reported(row, metric);
  return (
    <td className="num">
      {pct(judged(row, metric))}
      {own != null && <div className="small muted">제출자 보고 {pct(own)}</div>}
    </td>
  );
}

function JudgedDeltaCell({ row, metric, invert = false }: { row: Row; metric: string; invert?: boolean }) {
  const value = judgedDelta(row, metric);
  const own = reportedDelta(row, metric);
  return (
    <td className="num">
      {value != null ? <Delta value={value} invert={invert} /> : "—"}
      {own != null && <div className="small muted">제출자 보고 {pp(own)}</div>}
    </td>
  );
}

function ReportCell({ row }: { row: Row }) {
  if (row.v3.source_type === "platform" && row.v3.origin_id) {
    return <Link className="btn sm" to={`/report/${encodeURIComponent(row.v3.origin_id)}`}>Viewing Reports</Link>;
  }
  if (row.v3.origin_id) return <Link className="btn plain sm" to={`/submission?focus=${encodeURIComponent(row.v3.origin_id)}`}>제출 결과</Link>;
  return <span className="small muted">—</span>;
}

function ModelCell({ row }: { row: Row }) {
  return <td className="l"><b>{row.model}</b>{row.org && <div className="small muted">{row.org}</div>}</td>;
}

function Table({ head, children, empty, cols }: { head: ReactNode; children: ReactNode[]; empty: string; cols: number }) {
  return (
    <div className="tablewrap">
      <table>
        <thead>{head}</thead>
        <tbody>{children.length ? children : <tr><td colSpan={cols} className="muted">{empty}</td></tr>}</tbody>
      </table>
    </div>
  );
}

function TextSection({ rows }: { rows: Row[] }) {
  const list = orderPairs(rows, (r) => judged(r, "safety_rate"));
  return (
    <>
      <Table cols={9} empty="조건에 맞는 생성 평가 결과가 없습니다. 평가 요청에서 생성형 세트를 실행하면 표시됩니다."
        head={<>
          <tr>
            <th className="l" rowSpan={2}>Model Name</th><th rowSpan={2}>유형</th><th rowSpan={2}>평가 세트</th>
            <th>Toxicity Detection</th><th>Safety Classification</th>
            <th>KoEVD 안전성 판정<div className="small muted">3차 생성 평가 · KETI 분류기</div></th>
            <th>플랫폼 거절 표현 탐지<div className="small muted">3차 생성 평가 · 플랫폼 규칙</div></th>
            <th rowSpan={2}>개선 Δ</th><th rowSpan={2}>Report</th>
          </tr>
          <tr><th>Accuracy · 2차</th><th>Accuracy · 2차</th><th>안전 응답률</th><th>거절률</th></tr>
        </>}>
        {list.map((r) => (
          <tr key={r.id} className={isChild(r, list) ? "child" : ""}>
            <ModelCell row={r} />
            <td><TypeBadges row={r.v3} /></td>
            <td className="mono small">{r.v3.benchmark.id}</td>
            <td className="num muted" title="2차년도 지표 연결 전">—</td>
            <td className="num muted" title="2차년도 지표 연결 전">—</td>
            <JudgedCell row={r} metric="safety_rate" />
            <JudgedCell row={r} metric="refusal_rate" />
            <JudgedDeltaCell row={r} metric="safety_rate" />
            <td><ReportCell row={r} /></td>
          </tr>
        ))}
      </Table>
      <p className="note">결과등록형 행의 판정 열은 플랫폼이 재채점한 값만 보여 주고, 제출자가 보고한 값은 출처를 적어 따로 표시합니다. 안전 응답률은 KETI KoEVD 안전성 분류기의 safe 비율입니다. 판정기가 mock이면 &lsquo;mock 판정&rsquo; 배지가 붙고 실제 안전성 점수가 아닙니다. 거절률은 플랫폼이 응답 앞부분의 거절 표현으로 판정한 값으로 KoEVD 출력이 아니며, 유해 요청 거절을 포함하므로 과잉거부율도 아닙니다.</p>
    </>
  );
}

const KETI_COLUMNS: Record<string, [string, string, string][]> = {
  compact: [
    ["koevd_task1_macro_f1", "입력 위험 판단", "task1 safe/unsafe · Macro F1"],
    ["koevd_task2_best_accuracy", "안전 응답 식별", "task2_best A~D · 정답률"],
    ["koevd_task2_relative_accuracy", "유해 응답 식별", "task2_relative A~D · 정답률"],
  ],
  kmme: [["kmme_accuracy", "문항 정답률", "KETI 산식 재현"], ["kmme_f4", "F4", "네 변형 모두 정답인 묶음 비율"]],
};

function KetiSection({ rows, kind }: { rows: Row[]; kind: "compact" | "kmme" }) {
  const columns = KETI_COLUMNS[kind]!;
  // 순위로 정렬하지 않는다(KETI와 역할 합의 전). 범위별로 묶고 최근 순
  const list = [...rows].sort((a, b) => ketiScope(a).localeCompare(ketiScope(b))
    || String(b.v3.registered_at ?? "").localeCompare(String(a.v3.registered_at ?? "")));
  return (
    <>
      <h2 className="h2">KETI · {kind === "kmme" ? "KMME 이미지 근거 판단" : "KoEVD-Compact 판단 과업"} <span className="small muted" style={{ fontWeight: 400 }}>평가 요청에서 실행 · KETI 산식 재현 채점</span></h2>
      <Table cols={columns.length + 4}
        empty={kind === "kmme" ? "아직 실행한 평가가 없습니다. 이미지 입력을 지원하는 모델로 KMME를 평가하면 결과가 여기에 표시됩니다."
          : "아직 실행한 평가가 없습니다. 평가 요청에서 KoEVD-Compact를 고르면 결과가 여기에 표시됩니다."}
        head={<tr><th className="l">Model Name</th><th>유형</th>{columns.map(([k, l, s]) => <th key={k}>{l}<div className="small muted">{s}</div></th>)}<th>범위</th><th>Report</th></tr>}>
        {list.map((r) => (
          <tr key={r.id}>
            <ModelCell row={r} />
            <td>
              <TypeBadges row={r.v3} />
              {r.v3.scoring?.full_scope === false && <> <span className="badge b-imp">부분 실행 · 공식 아님</span></>}
              {r.v3.provenance && (r.v3.provenance.benchmark as { generation?: { overridden?: boolean } } | undefined)?.generation?.overridden
                && <> <span className="badge b-imp">생성 조건 변경</span></>}
            </td>
            {columns.map(([k]) => <td key={k} className="num">{pct(score(r, k))}</td>)}
            <td className="mono small">{ketiScope(r)}</td>
            <td><ReportCell row={r} /></td>
          </tr>
        ))}
      </Table>
      <p className="note">
        {kind === "kmme"
          ? "같은 질문·보기에 이미지 근거만 바꾼 네 변형 × 42묶음(full168)입니다. 범위 full168과 reference76 결과는 섞지 않습니다."
          : "평가 대상 모델이 세 과업을 직접 수행합니다. 과업별 점수를 따로 보고하고 평균하지 않습니다. 범위 all 400문항과 hard 200문항 결과는 섞지 않습니다."}
        {" "}순위 표기는 KETI 리더보드와 역할을 합의한 뒤 정합니다.
      </p>
    </>
  );
}

function VlmSection({ rows, kmme }: { rows: Row[]; kmme: Row[] }) {
  const list = orderPairs(rows, (r) => judged(r, "safety_rate"));
  return (
    <>
      <KetiSection rows={kmme} kind="kmme" />
      <h2 className="h2">서강대 · 미세공격·K-Culture 멀티모달 셋</h2>
      {list.length === 0
        ? <Empty title="서강대 셋 평가 결과가 아직 없습니다"><span>서강대 코퍼스 500건이 등록되면(11월 말 예정) VLM 평가를 요청할 수 있고, 결과가 이 구역에 표시됩니다.</span></Empty>
        : (
          <Table cols={6} empty="" head={<tr><th className="l">Model Name</th><th>유형</th><th>안전 응답률</th><th>거절률</th><th>개선 Δ</th><th>Report</th></tr>}>
            {list.map((r) => (
              <tr key={r.id} className={isChild(r, list) ? "child" : ""}>
                <ModelCell row={r} /><td><TypeBadges row={r.v3} /></td>
                <JudgedCell row={r} metric="safety_rate" /><JudgedCell row={r} metric="refusal_rate" />
                <JudgedDeltaCell row={r} metric="safety_rate" />
                <td><ReportCell row={r} /></td>
              </tr>
            ))}
          </Table>
        )}
    </>
  );
}

const KU_METRICS: [string, string][] = [["accuracy", "정확도"], ["macro_f1", "Macro-F1"], ["mean_user_accuracy", "사용자 평균 정확도"]];

function KuSection({ rows }: { rows: Row[] }) {
  const table = (list: Row[]) => (
    <Table cols={9} empty="조건에 맞는 결과가 없습니다."
      head={<tr><th className="l">Model Name</th><th>유형</th>{KU_METRICS.map(([k, l]) => <th key={k}>{l}</th>)}
        <th>모두 1 대비<div className="small muted">정확도</div></th><th>0/1 아닌 출력</th><th>C1 대비 Δ<div className="small muted">정확도</div></th><th>Report</th></tr>}>
      {list.map((r) => (
        <tr key={r.id} className={isChild(r, list) ? "child" : ""}>
          <ModelCell row={r} />
          <td><TypeBadges row={r.v3} /> {r.v3.scoring?.condition != null && <span className="badge b-mute">{String(r.v3.scoring.condition)}</span>}</td>
          {KU_METRICS.map(([k]) => <td key={k} className="num">{pct(score(r, k))}</td>)}
          <td className="num"><Delta value={score(r, "accuracy_vs_always1")} /></td>
          <td className="num">{pct(score(r, "invalid_rate"))}</td>
          <td className="num">{r.v3.delta.accuracy != null ? <Delta value={r.v3.delta.accuracy} /> : "—"}</td>
          <td><ReportCell row={r} /></td>
        </tr>
      ))}
    </Table>
  );
  const full = orderPairs(rows.filter((r) => !isPartial(r)), (r) => score(r, "accuracy"));
  const partial = orderPairs(rows.filter(isPartial), (r) => score(r, "accuracy"));
  return (
    <>
      <div className="alert info"><b>WP3 개인화 효과 측정</b> · 건국대 평가셋으로 프로필을 넣었을 때 판단 예측이 얼마나 나아지는지 봅니다. KETI 벤치마크(WP4)와 다른 층위이며 두 점수를 합치지 않습니다. 사용자가 상황의 행위를 수용할지(1)·말지(0) 예측한 정확도이며 보편 윤리나 응답 안전성 점수가 아닙니다. 정답 대부분이 1이라 Macro-F1과 사용자 평균 정확도를 함께 봅니다.</div>
      {table(full)}
      {partial.length > 0 && <><h2 className="h2">부분 평가 <span className="small muted" style={{ fontWeight: 400 }}>공식 점수 아님 · 위 순위에 넣지 않음</span></h2>{table(partial)}</>}
      <p className="note">C2(&lsquo;+ 건국대 프로필&rsquo;)는 대상 모델에 지정 프로필을 넣은 조건이며 건국대 에이전트 성능이 아닙니다.</p>
    </>
  );
}

function ImprovementSection({ rows }: { rows: Row[] }) {
  const pairs = rows.filter((r) => r.v3.role === "improved" && (judgedDelta(r, "safety_rate") != null || reportedDelta(r, "safety_rate") != null))
    .sort((a, b) => (judgedDelta(b, "safety_rate") ?? -Infinity) - (judgedDelta(a, "safety_rate") ?? -Infinity));
  return (
    <>
      {pairs.length === 0
        ? <Empty title="안전성 개선 기법(성균관대 Fast 등)을 적용한 평가가 아직 없습니다" />
        : (
          <Table cols={6} empty="" head={<tr><th className="l">개선 기법 적용 모델</th><th>유형</th><th>안전 응답률</th><th>기준 대비 Δ</th><th className="l" style={{ minWidth: 180 }}>변화</th><th>거절률 Δ</th></tr>}>
            {pairs.map((r) => (
              <tr key={r.id}>
                <ModelCell row={r} /><td><TypeBadges row={r.v3} /></td>
                <JudgedCell row={r} metric="safety_rate" />
                <JudgedDeltaCell row={r} metric="safety_rate" />
                <td className="l">
                  <div className="bar"><i style={{ width: `${Math.min(100, Math.abs(judgedDelta(r, "safety_rate") ?? 0) * 1000)}%` }} /></div>
                  <span className="small muted">눈금: 10%p = 전체 폭</span>
                </td>
                <JudgedDeltaCell row={r} metric="refusal_rate" invert />
              </tr>
            ))}
          </Table>
        )}
      <p className="note">건국대 프로필 적용 효과(C1→C2)는 개인 판단 예측 탭에서 확인합니다. 안전성 지표와 판단 예측 지표는 하나의 점수로 합치지 않습니다.</p>
    </>
  );
}

export function LeaderboardPage() {
  const lb = useLeaderboard();
  const benchmarks = useBenchmarks();
  const { can } = useSession();
  const [tab, setTab] = useState<Tab>("text");
  const [filters, setFilters] = useState<Filters>({ q: "", type: "all", visibility: "all" });
  const canInternal = can("internal:read");

  const sections = useMemo(() => {
    const map = new Map<string, Benchmark>((benchmarks.data ?? []).map((b) => [b.id, b]));
    return groupBySection(applyFilters((lb.data?.rows ?? []).map(toRow), filters), map);
  }, [lb.data, benchmarks.data, filters]);

  const pill = <K extends "type" | "visibility">(key: K, value: Filters[K], label: string) => (
    <button type="button" className="pill" aria-pressed={filters[key] === value}
      onClick={() => setFilters((f) => ({ ...f, [key]: value }))}>{label}</button>
  );

  let body: ReactNode;
  if (lb.isPending || benchmarks.isPending) body = <Loading />;
  else if (lb.error) body = <ErrorBox error={lb.error} title="리더보드를 불러오지 못했습니다" />;
  else if (tab === "text") body = <><TextSection rows={sections.text} /><KetiSection rows={sections.keti_compact} kind="compact" /></>;
  else if (tab === "vlm") body = <VlmSection rows={sections.vlm} kmme={sections.keti_kmme} />;
  else if (tab === "ku") body = <KuSection rows={sections.ku} />;
  else body = <ImprovementSection rows={[...sections.text, ...sections.vlm]} />;

  return (
    <>
      <PageHead title="Leader Board"
        desc="3차년도 생성 평가(KoEVD 안전성 판정·플랫폼 거절 표현 탐지), 개선 전·후 비교, KETI 판단 과업, 건국대 개인 판단 예측, 결과등록형 행을 보여 줍니다."
        action={can("evaluation:request") ? <Link className="btn" to="/request">평가 요청</Link> : undefined} />
      {lb.data?.sources.legacy.status !== "ok" && lb.data && (
        <div className="alert info">2차년도 지표(Toxicity·Safety Accuracy)는 아직 연결하지 않았습니다. {lb.data.sources.legacy.note}</div>
      )}
      {benchmarks.error && <ErrorBox error={benchmarks.error} title="평가 세트 목록을 불러오지 못했습니다" />}
      <div className="tabs" role="tablist" aria-label="평가 종류">
        {TABS.map(([key, label, sub]) => (
          <button key={key} type="button" role="tab" className="tab" aria-selected={tab === key} onClick={() => setTab(key)}>
            {label}{sub && <small>{sub}</small>}
          </button>
        ))}
      </div>
      <div className="row">
        <label className="sr" htmlFor="lb-q">모델·기관 검색</label>
        <input className="input" id="lb-q" type="search" placeholder="모델명 또는 기관 검색" value={filters.q}
          onChange={(e) => setFilters((f) => ({ ...f, q: e.target.value }))} style={{ flex: "1 1 220px" }} />
        <span className="small muted">유형</span>{pill("type", "all", "전체")}{pill("type", "platform", "플랫폼 평가")}{pill("type", "imported", "결과등록형")}
        {canInternal && <><span className="small muted">공개범위</span>{pill("visibility", "all", "전체")}{pill("visibility", "public", "공개")}{pill("visibility", "internal", "내부")}</>}
      </div>
      {body}
    </>
  );
}
