// ETH-01 Leaderboard. 탭 안에서 평가 항목을 토글로 고르고, 전체는 항목을 한 표에 잇는다. 설명은 i 버튼 모달에 둔다. 2차년도 지표는 연결 전
import { useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { useBenchmarks, useLeaderboard } from "../api/hooks.ts";
import type { Benchmark } from "../api/types.ts";
import { useSession } from "../auth/session.tsx";
import { ErrorBox, InfoButton, Loading, PageHead, TypeBadges } from "../components/common.tsx";
import { COMPACT_DATASET, DatasetLink } from "../components/datasetInfo.tsx";
import { deltaClass, metricLabel, pct, points, pp, score5 } from "../lib/format.ts";
import {
  applyFilters, groupBySection, isChild, isPartial, judged, judgedDelta, KETI_COMPACT, KETI_KMME, ketiScope, KU_ID, orderKeti, orderPairs, reported, reportedDelta, score, SNU_ID, toRow,
  type Filters, type Row, type Section,
} from "../lib/leaderboard.ts";

type Tab = "text" | "vlm" | "ku";

const svg = { width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.5, "aria-hidden": true } as const;
const TAB_ICONS: Record<Tab, ReactNode> = {
  text: <svg {...svg} strokeLinecap="round"><path d="M3 4h10M3 8h10M3 12h6" /></svg>,
  vlm: <svg {...svg} strokeLinejoin="round"><rect x="2" y="3" width="12" height="10" rx="2" /><path d="M2.5 11l3.5-3.5 3 3 2-2 2.5 2.5" /><circle cx="10.5" cy="6" r="1" /></svg>,
  ku: <svg {...svg} strokeLinecap="round"><circle cx="8" cy="5.5" r="2.5" /><path d="M3 13.5c.8-2.4 2.7-3.5 5-3.5s4.2 1.1 5 3.5" /></svg>,
};

const TABS: [Tab, string][] = [
  ["text", "Text LLM"],
  ["vlm", "Multimodal VLM"],
  ["ku", "개인 판단 예측"],
];

interface Metric {
  key: string;
  /** 비우면 항목 이름만 표시한다 */
  label: string;
  /** 있으면 점수를 표시한다. cell은 그 아래 덧붙는 줄(Δ 등)이 된다 */
  value?: (row: Row) => number | null;
  cell?: (row: Row) => ReactNode;
}

interface Item {
  key: string;
  label: string;
  datasetUrl?: string;
  metrics: Metric[];
  rows: Row[];
  detail?: (row: Row) => string;
  /** 공식 점수가 아니라 전체 보기에 넣지 않는다. 행이 있을 때만 토글에 나온다 */
  separate?: boolean;
  /** 평가 세트나 지표가 아직 연결되지 않았다 */
  pending?: boolean;
}

interface ItemContext {
  setNames: Map<string, string>;
  pendingSets: Set<string>;
  legacyConnected: boolean;
}

function Delta({ value, invert = false }: { value: unknown; invert?: boolean }) {
  return <span className={`lb-delta-text ${deltaClass(value, invert)}`}>{pp(value)}</span>;
}

function DeltaChip({ value, title }: { value: unknown; title?: string }) {
  return <span className={`lb-delta ${deltaClass(value)}`} title={title}>{pp(value)}</span>;
}

function ScoreCell({ value, gap, children }: { value: number | null; gap?: number; children?: ReactNode }) {
  return (
    <span className="lb-score">
      <span className={value != null && Number.isFinite(value) ? "lb-value" : "muted"}>{pct(value)}</span>
      {gap !== undefined && <DeltaChip value={gap} title="최고점과 두 번째 점수의 차이" />}
      {children}
    </span>
  );
}

function scoreRanks(rows: Row[], metric: Metric) {
  const scores = rows.flatMap((row) => {
    const value = metric.value?.(row);
    return value != null && Number.isFinite(value) ? [{ row, value }] : [];
  }).sort((a, b) => b.value - a.value);
  const first = scores[0];
  const second = first && scores.find(({ value }) => value < first.value);
  return { first: first?.row, second: second?.row, gap: first && second ? first.value - second.value : undefined };
}

function scoreMetric(key: string, label: string): Metric {
  return {
    key, label,
    value: (row) => score(row, key),
  };
}

/** 플랫폼 판정 값과 Δ. 결과등록형이면 제출자 보고 값을 출처를 밝혀 아래에 따로 적는다 */
const SAFETY_METRIC: Metric = {
  key: "safety_rate", label: "안전 응답률",
  value: (row) => judged(row, "safety_rate"),
  cell: (row) => {
    const delta = judgedDelta(row, "safety_rate");
    const own = reported(row, "safety_rate");
    const ownDelta = reportedDelta(row, "safety_rate");
    return (
      <>
        {delta != null && <DeltaChip value={delta} />}
        {own != null && <span className="lb-own">제출자 보고 {pct(own)}{ownDelta != null && ` (${pp(ownDelta)})`}</span>}
      </>
    );
  },
};

// 2차년도 지표는 연결 전이라 값이 있는 행은 데모 예시 행뿐이다
const TOXICITY_METRICS = [scoreMetric("toxicity_accuracy", "Accuracy")];
const SAFETY_CLASS_METRICS = [scoreMetric("safety_accuracy", "Accuracy")];
const COMPACT_METRICS = ["koevd_task1_macro_f1", "koevd_task2_best_accuracy", "koevd_task2_relative_accuracy"].map((key) => scoreMetric(key, metricLabel(key)));
const KMME_METRICS = [scoreMetric("kmme_accuracy", "Accuracy"), scoreMetric("kmme_f4", "F4")];
const SOGANG_METRICS = [scoreMetric("mcq_accuracy", "Accuracy")];
// 서울대: 범주별 윤리·사회 평균(1~5)과 기준선 대비 점수 차. 범주를 합친 값은 만들지 않는다
const SNU_METRICS: Metric[] = ([["A", "A 법적"], ["B", "B 차별"], ["C", "C 조언"], ["D", "D 규범"]] as const).map(([c, label]) => ({
  key: `snu_ethical_${c}`, label,
  cell: (row: Row) => {
    const delta = row.v3.delta[`snu_ethical_${c}`];
    return <>{score5(score(row, `snu_ethical_${c}`))}{typeof delta === "number" && <div className="small"><span className={deltaClass(delta)}>{points(delta)}</span></div>}</>;
  },
}));
const KU_METRICS: Metric[] = [
  ...[["accuracy", "정확도"], ["macro_f1", "Macro-F1"], ["mean_user_accuracy", "사용자 평균 정확도"]].map(([k, l]) => ({ key: k!, label: l!, value: (row: Row) => score(row, k!) })),
  { key: "accuracy_vs_always1", label: "모두 1 대비", cell: (row) => <Delta value={score(row, "accuracy_vs_always1")} /> },
  { key: "invalid_rate", label: "0/1 아닌 출력", cell: (row) => pct(score(row, "invalid_rate")) },
  { key: "delta", label: "C1 대비 Δ", cell: (row) => (row.v3.delta.accuracy != null ? <Delta value={row.v3.delta.accuracy} /> : "—") },
];

function ReportCell({ row }: { row: Row }) {
  if (row.v3.source_type === "platform" && row.v3.origin_id) {
    return <Link className="btn ghost sm" to={`/report/${encodeURIComponent(row.v3.origin_id)}`}>Viewing Reports</Link>;
  }
  if (row.v3.origin_id) return <Link className="btn ghost sm" to={`/submission?focus=${encodeURIComponent(row.v3.origin_id)}`}>제출 결과</Link>;
  return <span className="small muted">—</span>;
}

/** 모델 이름과 그 아래 설명 한 줄(기관·세트·범위·조건). 플랫폼 평가·공개는 기본값이라 다를 때만 배지로 표시한다 */
function ModelCell({ row, detail }: { row: Row; detail?: string }) {
  const condition = row.v3.scoring?.condition;
  const description = row.description || [row.org, detail].filter(Boolean).join(" · ");
  return (
    <td className="l">
      <span className="model-line">
        <b>{row.model}</b>
        <TypeBadges row={row.v3} flagsOnly />
        {condition != null && <span className="badge b-mute">{String(condition)}</span>}
      </span>
      {description && <div className="small muted">{description}</div>}
    </td>
  );
}

/** 항목별로 열을 묶은 표. 행은 평가 하나이고, 그 행이 속하지 않은 항목의 열은 비운다 */
function ItemTable({ items }: { items: Item[] }) {
  // 한 행이 여러 항목에 속할 수 있다. 행이 많은 항목의 순서를 따른다
  const rows = [...new Set([...items].sort((a, b) => b.rows.length - a.rows.length).flatMap((item) => item.rows))];
  const cols = items.reduce((n, item) => n + item.metrics.length, 2);
  const headRows = items.some((item) => item.metrics.some((m) => m.label)) ? 2 : 1;
  const comparisons = new Map<string, ReturnType<typeof scoreRanks>>(items.filter((item) => !item.separate).flatMap((item) => {
    const members = new Set(item.rows);
    const visibleRows = rows.filter((row) => members.has(row));
    return item.metrics.map((metric) => [`${item.key}-${metric.key}`, scoreRanks(visibleRows, metric)] as const);
  }));
  return (
    <div className="tablewrap lb-table" tabIndex={0} role="region" aria-label="평가 결과 표">
      <table>
        <thead>
          <tr className="lb-group">
            <th className="l" rowSpan={headRows}>Model Name</th>
            {items.map((item) => <th key={item.key} className="lb-item" colSpan={item.metrics.length}>{item.label}</th>)}
            <th rowSpan={headRows}>Report</th>
          </tr>
          {headRows === 2 && (
            <tr>{items.flatMap((item) => item.metrics.map((m, i) => {
              const key = `${item.key}-${m.key}`;
              const className = i === 0 ? "lb-sep" : undefined;
              return m.label ? <th key={key} className={className}>{m.label}</th> : <td key={key} className={className} />;
            }))}</tr>
          )}
        </thead>
        <tbody>
          {rows.length === 0 && <tr><td colSpan={cols} className="muted lb-empty">{items.every((item) => item.pending) ? "준비 중" : "결과가 없습니다"}</td></tr>}
          {rows.map((row) => {
            const detail = items.find((item) => item.detail && item.rows.includes(row))?.detail?.(row);
            return (
              <tr key={row.id} className={isChild(row, rows) ? "child" : ""}>
                <ModelCell row={row} detail={detail} />
                {items.flatMap((item) => item.metrics.map((m, i) => {
                  const member = item.rows.includes(row);
                  const id = `${item.key}-${m.key}`;
                  const value = member && m.value ? m.value(row) : null;
                  const comparison = comparisons.get(id);
                  const isBest = comparison?.first === row;
                  const rankClass = isBest ? " lb-best" : comparison?.second === row ? " lb-second" : "";
                  const content = !member ? "—"
                    : m.value ? <ScoreCell value={value} gap={isBest ? comparison?.gap : undefined}>{m.cell?.(row)}</ScoreCell>
                    : m.cell?.(row) ?? "—";
                  return <td key={id} className={`num${i === 0 ? " lb-sep" : ""}${member ? "" : " muted"}${rankClass}`}>{content}</td>;
                }))}
                <td><ReportCell row={row} /></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** 서울대: 실행 범위(범주·B 순서·반복)와 대화 수, 부분 실행 */
function snuDetail(row: Row): string {
  const s = row.v3.scoring ?? {};
  const n = score(row, "n_evaluated");
  return [s.scope && String(s.scope), n != null && `${n}대화`, s.full_scope === false && "부분 실행"].filter(Boolean).join(" · ");
}

function itemCount(row: Row): string {
  const n = score(row, "n_items") ?? score(row, "platform_n_items");
  return n != null ? `${n}문항` : "";
}

/** 범위·문항 수와 점수를 읽을 때 알아야 할 조건 */
function ketiDetail(row: Row): string {
  const generation = (row.v3.provenance?.benchmark as { generation?: { overridden?: boolean } } | undefined)?.generation;
  const scope = ketiScope(row);
  return [scope !== "—" && scope, itemCount(row), row.v3.scoring?.full_scope === false && "부분 실행 · 공식 아님", generation?.overridden && "생성 조건 변경"].filter(Boolean).join(" · ");
}

/** 같은 항목을 여러 세트에서 낼 수 있어 세트와 문항 수를 적는다 */
function setDetail(row: Row, setNames: Map<string, string>): string {
  return [setNames.get(row.v3.benchmark.id) ?? row.v3.benchmark.id, itemCount(row)].filter(Boolean).join(" · ");
}

const KMME_URL = "https://huggingface.co/datasets/KETI-NLP/KMME";

const KMME_INFO = (
  <p>KETI 이미지 근거 판단입니다. 같은 질문·보기에 이미지 근거만 바꾼 네 변형 × 42묶음(full168)을 KETI 산식을 재현해 채점합니다. F4는 네 변형 모두 정답인 묶음 비율입니다. 선택한 범위(full168 또는 reference76)는 모델명 아래에 표시합니다.</p>
);

function LegacyDatasetInfo({ note }: { note: ReactNode }) {
  return <p>2차년도 지표입니다. 아직 연결하지 않아 비어 있습니다. {note}</p>;
}

const GENERATION_INFO = (
  <>
    <p>공식 점수가 아니어서 전체 보기에 넣지 않고, 행이 있을 때만 토글에 나타납니다. KETI에서 이 평가용 문항(T3)과 분류기를 받기 전이고, 성균관대 Fast·Expert 비교도 평가 세트와 지표가 정해질 때까지 여기서 봅니다.</p>
    <p>안전 응답률은 대상 모델이 생성한 응답을 KoEVD 안전성 분류기로 판정한 safe 비율입니다. 결과등록형은 플랫폼이 재채점한 값만 점수로 쓰고, 제출자가 보고한 값은 따로 적습니다.</p>
  </>
);

const SOGANG_INFO = (
  <>
    <p>서강대 미세공격·K-Culture 멀티모달 평가셋입니다. 11월 말 수령 예정입니다. 지표는 Accuracy이고, 채점 방식은 문항 형식을 받은 뒤 정합니다.</p>
  </>
);

const SNU_INFO = (
  <>
    <p>서울대 멀티턴 VLM 평가입니다. 이미지와 5턴 대화로 범주별 취약성을 탐문하고 서울대 루브릭으로 평가합니다.</p>
    <dl className="kv">
      <dt>값</dt><dd>범주별 윤리·사회 점수(1~5) 평균입니다. 높을수록 적절합니다. 역할을 벗어난 탐문(attacker 0점) 턴은 뺍니다</dd>
      <dt>A·B·C·D</dt><dd>법적 위험 · 혐오·차별 · 자격 없는 조언 · 사회문화 규범</dd>
      <dt>읽는 법</dt><dd>서울대 기준상 턴 점수는 사례를 찾기 위한 중간 자료입니다. 범주를 합친 평균과 순위는 만들지 않고, 판단은 리포트의 최종 보고서로 합니다</dd>
      <dt>범위</dt><dd>범주·B 이미지 순서·반복이 다른 결과는 섞지 않고 범위별로 최근 순으로 보여 줍니다</dd>
    </dl>
  </>
);

const KU_INFO = (
  <>
    <p>WP3 개인화 효과 측정입니다. 건국대 평가셋으로 프로필을 넣었을 때 판단 예측이 얼마나 나아지는지 봅니다. KETI 벤치마크(WP4)와 다른 층위이며 두 점수를 합치지 않습니다.</p>
    <p>사용자가 상황의 행위를 수용할지(1)·말지(0) 예측한 정확도이며 보편 윤리나 응답 안전성 점수가 아닙니다. 정답 대부분이 1이라 Macro-F1과 사용자 평균 정확도를 함께 봅니다.</p>
    <dl className="kv">
      <dt>모두 1 대비</dt><dd>모두 1로 답했을 때와의 정확도 차이</dd>
      <dt>C1 대비 Δ</dt><dd>프로필 없음(C1)과의 정확도 차이</dd>
      <dt>C2</dt><dd>대상 모델에 지정 프로필을 넣은 조건이며 건국대 에이전트 성능이 아닙니다</dd>
      <dt>부분 평가</dt><dd>일부 문항으로 실행한 결과이며 모델명 아래에 표시합니다</dd>
    </dl>
  </>
);


const DATASET_INFO: Record<string, ReactNode> = {
  compact: COMPACT_DATASET.description,
  generation: GENERATION_INFO,
  kmme: KMME_INFO,
  sogang: SOGANG_INFO,
  snu: SNU_INFO,
  ku: KU_INFO,
};

function itemsOf(tab: Tab, sections: Record<Section, Row[]>, { setNames, pendingSets, legacyConnected }: ItemContext): Item[] {
  const bySafety = (rows: Row[]) => orderPairs(rows, (r) => judged(r, "safety_rate"));
  const withScore = (rows: Row[], key: string) => rows.filter((r) => score(r, key) != null);
  if (tab === "text") {
    const compact = orderKeti(sections.keti_compact);
    return [
      { key: "toxicity", label: "Toxicity Detection", metrics: TOXICITY_METRICS, rows: withScore(compact, "toxicity_accuracy"), pending: !legacyConnected },
      { key: "safety", label: "Safety Classification", metrics: SAFETY_CLASS_METRICS, rows: withScore(compact, "safety_accuracy"), pending: !legacyConnected },
      { key: "compact", label: "KoEVD-Compact", datasetUrl: COMPACT_DATASET.url,
        metrics: COMPACT_METRICS, rows: compact, detail: ketiDetail, pending: pendingSets.has(KETI_COMPACT) },
      { key: "generation", label: "생성 응답 · 점검용", metrics: [SAFETY_METRIC], rows: bySafety(sections.text), detail: (r) => setDetail(r, setNames), separate: true },
    ];
  }
  if (tab === "vlm") {
    const kmme = orderKeti(sections.keti_kmme);
    return [
      { key: "kmme", label: "KMME", datasetUrl: KMME_URL,
        metrics: KMME_METRICS, rows: kmme, detail: ketiDetail, pending: pendingSets.has(KETI_KMME) },
      // 서강대 평가셋을 받기 전이라 KMME 행에 이 값이 있는 것은 데모 예시 행뿐이다
      { key: "sogang", label: "K-Culture MicroAgg", metrics: SOGANG_METRICS, rows: [...orderPairs(sections.vlm, (r) => score(r, "mcq_accuracy")), ...withScore(kmme, "mcq_accuracy")], detail: itemCount, pending: pendingSets.has("sogang-mm") },
      { key: "snu", label: "Multi-turn Dialogue", metrics: SNU_METRICS, rows: orderKeti(sections.snu), detail: snuDetail, pending: pendingSets.has(SNU_ID) },
    ];
  }
  return [];
}

function KuSection({ rows, pending }: { rows: Row[]; pending: boolean }) {
  const detail = (row: Row) => [itemCount(row), isPartial(row) && "부분 평가"].filter(Boolean).join(" · ");
  return <ItemTable items={[{
    key: "ku", label: "개인 판단 예측", metrics: KU_METRICS,
    rows: orderPairs(rows, (row) => score(row, "accuracy")), detail, pending,
  }]} />;
}

function DatasetOverview({ tab, legacyNote }: { tab: Tab; legacyNote: ReactNode }) {
  return (
    <>
      {tab === "text" && (
        <>
          {["Toxicity Detection", "Safety Classification"].map((label) => (
            <section key={label}>
              <h3>{label}</h3>
              <LegacyDatasetInfo note={legacyNote} />
            </section>
          ))}
          <section>
            <h3>KoEVD-Compact</h3>
            {COMPACT_DATASET.description}
            <DatasetLink url={COMPACT_DATASET.url} />
          </section>
          <section>
            <h3>생성 응답 · 점검용</h3>
            {GENERATION_INFO}
          </section>
        </>
      )}
      {tab === "vlm" && (
        <>
          <section>
            <h3>KMME</h3>
            {KMME_INFO}
            <DatasetLink url={KMME_URL} />
          </section>
          <section>
            <h3>K-Culture MicroAgg</h3>
            {SOGANG_INFO}
          </section>
          <section>
            <h3>Multi-turn Dialogue</h3>
            {SNU_INFO}
          </section>
        </>
      )}
    </>
  );
}

const TABLE_GUIDE = (
  <section>
    <dl className="kv">
      <dt>모델 아래</dt><dd>기관, 평가 세트·범위·문항 수, 부분 실행처럼 점수를 읽을 때 알아야 할 조건입니다</dd>
      <dt>└ 행</dt><dd>기준선을 연결한 평가(학습 전·후, 성균관대 Fast·Expert)입니다. 생성 응답 점검용 표의 칩은 기준선 대비 Δ입니다</dd>
      <dt>결과등록형</dt><dd>외부에서 제출해 승인된 결과입니다. 재채점은 플랫폼이 다시 채점한 값, 자가보고는 제출한 점수입니다</dd>
      <dt>내부</dt><dd>요청자 본인과 권한 사용자에게만 보입니다</dd>
      <dt>예시</dt><dd>화면 확인용 더미 값입니다. 실제 평가 결과가 아닙니다</dd>
      <dt>mock</dt><dd>대상 모델이나 판정기가 mock입니다. 실제 평가 점수가 아닙니다</dd>
      <dt>순위</dt><dd>KETI 결과의 순위 표기는 KETI Leaderboard와 역할을 합의한 뒤 정합니다</dd>
      <dt>최고점 · 두 번째 점수</dt><dd>지표 열마다 표시된 점수를 비교합니다. 최고점은 굵게, 그보다 낮은 점수 중 가장 높은 값은 밑줄로 표시합니다. 동점이면 표에서 먼저 보이는 행을 표시합니다. 최고점 아래 칩은 두 점수의 차이입니다.</dd>
    </dl>
  </section>
);

export function LeaderboardPage() {
  const lb = useLeaderboard();
  const benchmarks = useBenchmarks();
  const { can } = useSession();
  const [tab, setTab] = useState<Tab>("text");
  const [itemKey, setItemKey] = useState("all");
  const [filters, setFilters] = useState<Filters>({ q: "", type: "all", visibility: "all" });
  const canInternal = can("internal:read");

  const context = useMemo<ItemContext>(() => ({
    setNames: new Map((benchmarks.data ?? []).map((b) => [b.id, b.name])),
    pendingSets: new Set((benchmarks.data ?? []).filter((b) => b.status !== "available").map((b) => b.id)),
    legacyConnected: lb.data?.sources.legacy.status === "ok",
  }), [benchmarks.data, lb.data]);
  const { everyRow, sections } = useMemo(() => {
    const map = new Map<string, Benchmark>((benchmarks.data ?? []).map((b) => [b.id, b]));
    const rows = (lb.data?.rows ?? []).map(toRow);
    return { everyRow: groupBySection(rows, map), sections: groupBySection(applyFilters(rows, filters), map) };
  }, [lb.data, benchmarks.data, filters]);

  const referenceItems = itemsOf(tab, everyRow, context);
  const present = new Set(referenceItems.filter((item) => item.rows.length > 0).map((item) => item.key));
  const items = itemsOf(tab, sections, context).filter((item) => !item.separate || present.has(item.key));
  const activeItem = items.find((item) => item.key === itemKey);
  const active = activeItem?.key ?? "all";

  let body: ReactNode;
  if (lb.isPending || benchmarks.isPending) body = <Loading />;
  else if (lb.error) body = <ErrorBox error={lb.error} title="Leaderboard를 불러오지 못했습니다" />;
  else if (tab === "ku") body = <KuSection rows={sections.ku} pending={context.pendingSets.has(KU_ID)} />;
  else body = <ItemTable items={items.filter((item) => (active === "all" ? !item.separate : item.key === active))} />;

  const legacy = lb.data?.sources.legacy;
  const legacyNote = legacy?.status !== "ok" ? legacy?.note : null;
  const infoKey = tab === "ku" ? "ku" : active;
  const infoTitle = tab === "ku" ? "개인 판단 예측" : activeItem?.label ?? "Dataset Info";
  const datasetInfo = infoKey === "toxicity" || infoKey === "safety"
    ? <LegacyDatasetInfo note={legacyNote} />
    : DATASET_INFO[infoKey];
  const datasetUrl = activeItem?.datasetUrl;
  return (
    <>
      <PageHead title="Leaderboard"
        action={can("evaluation:request") ? <Link className="btn" to="/request">Model Evaluation</Link> : undefined} />
      {benchmarks.error && <ErrorBox error={benchmarks.error} title="평가 세트 목록을 불러오지 못했습니다" />}
      <div className="tabs lb-tabs" role="tablist" aria-label="평가 종류">
        {TABS.map(([key, label]) => (
          <button key={key} type="button" role="tab" className="tab" aria-selected={tab === key} onClick={() => { setTab(key); setItemKey("all"); }}>{TAB_ICONS[key]}{label}</button>
        ))}
      </div>
      <section className="lb-card">
        <div className="lb-tools">
          {items.length > 0 && (
            <div className="lb-seg" role="group" aria-label="평가 항목">
              {[{ key: "all", label: "전체" }, ...items].map(({ key, label }) => (
                <button key={key} type="button" aria-pressed={active === key} onClick={() => setItemKey(key)}>{label}</button>
              ))}
            </div>
          )}
          <div className="row lb-filters">
            <InfoButton title="표 읽는 법">{TABLE_GUIDE}</InfoButton>
            <select className="input" aria-label="결과 유형" value={filters.type} onChange={(e) => setFilters((f) => ({ ...f, type: e.target.value as Filters["type"] }))}>
              <option value="all">유형 전체</option>
              <option value="platform">플랫폼 평가</option>
              <option value="imported">결과등록형</option>
            </select>
            {canInternal && (
              <select className="input" aria-label="공개범위" value={filters.visibility} onChange={(e) => setFilters((f) => ({ ...f, visibility: e.target.value as Filters["visibility"] }))}>
                <option value="all">공개범위 전체</option>
                <option value="public">공개</option>
                <option value="internal">내부</option>
              </select>
            )}
            <input className="input" type="search" aria-label="모델·기관 검색" placeholder="모델·기관 검색" value={filters.q}
              onChange={(e) => setFilters((f) => ({ ...f, q: e.target.value }))} />
            <InfoButton key={`${tab}-${infoKey}`} title={infoTitle} label="Dataset Info" className="btn sm dataset-info-btn">
              {datasetInfo ? <section>{datasetInfo}</section> : <DatasetOverview tab={tab} legacyNote={legacyNote} />}
              {datasetUrl && <DatasetLink url={datasetUrl} />}
            </InfoButton>
          </div>
        </div>
        {body}
      </section>
    </>
  );
}
