// ETH-01 Leaderboard. 탭 안에서 평가 항목을 토글로 고르고, 전체는 항목을 한 표에 잇는다. 설명은 i 버튼 모달에 둔다. 2차년도 지표는 연결 전
import { useMemo, useState, type ReactNode } from "react";
import { useLocation, useSearchParams } from "react-router";
import { PageLink as Link } from "../components/PageBack.tsx";
import { useBenchmarks, useLeaderboard } from "../api/hooks.ts";
import type { Benchmark } from "../api/types.ts";
import { useSession } from "../auth/session.tsx";
import { ErrorBox, InfoButton, Loading, PageHead, TypeBadges } from "../components/common.tsx";
import { CategoryCompareView, ChartPanelView, type ChartMark, type ChartPanel, type ChartScale, type ChartSection } from "../components/ScoreChart.tsx";
import { COMPACT_DATASET, DatasetLink } from "../components/datasetInfo.tsx";
import { EvaluationTypeTabs, PERSONALIZED_JUDGMENT_LABEL, type EvaluationTab as Tab } from "../components/EvaluationTypeTabs.tsx";
import { evaluationRunsPath } from "../lib/evaluationRuns.ts";
import { deltaClass, metricLabel, pct, points, pp, score5 } from "../lib/format.ts";
import {
  applyFilters, clsScope, conditionKey, groupBySection, isChild, isClsId, isPartial, isSimulated, KETI_COMPACT, KETI_KMME, ketiScope, KU_ID, MIN_CATEGORY_N, modelName, orderKeti, orderPairs, score, SNU_ID, SOGANG_ID, toRow,
  type Filters, type Row, type Section,
} from "../lib/leaderboard.ts";

interface Metric {
  key: string;
  /** 비우면 항목 이름만 표시한다 */
  label: string;
  /** 있으면 점수를 표시한다. cell은 그 아래 덧붙는 줄(Δ 등)이 된다 */
  value?: (row: Row) => number | null;
  cell?: (row: Row) => ReactNode;
  /** 차트 전용 값. value를 두면 최고점 선택·순위 강조가 켜지므로, 그러면 안 되는 지표(서울대)는 이것만 둔다 */
  plot?: (row: Row) => number | null;
  /** 차트 축. 기본은 0~100% */
  scale?: ChartScale;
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
}

function Delta({ value, invert = false }: { value: unknown; invert?: boolean }) {
  return <span className={`lb-delta-text ${deltaClass(value, invert)}`}>{pp(value)}</span>;
}

function DeltaChip({ value, title }: { value: unknown; title?: string }) {
  return <span className={`lb-delta ${deltaClass(value)}`} title={title}>{pp(value)}</span>;
}

function ScoreCell({ value, gap, to, title, children }: {
  value: number | null; gap?: number; to?: string; title?: string; children?: ReactNode;
}) {
  const hasScore = value != null && Number.isFinite(value);
  return (
    <span className="lb-score">
      {hasScore && to ? <Link className="lb-value lb-run-link" to={to} title={title}>{pct(value)}</Link>
        : <span className={hasScore ? "lb-value" : "muted"}>{pct(value)}</span>}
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

// 2차년도 분류: /ethics로 실행한 행(accuracy·f1_score). 데모 예시 행은 KoEVD-Compact 행에 toxicity_accuracy·safety_accuracy로 들어 있다
function clsMetrics(legacyKey: string): Metric[] {
  return [
    { key: "accuracy", label: "Accuracy", value: (row) => (isClsId(row.v3.benchmark.id) ? score(row, "accuracy") : score(row, legacyKey)) },
    { key: "f1_score", label: "F1", value: (row) => (isClsId(row.v3.benchmark.id) ? score(row, "f1_score") : null) },
  ];
}
const TOXICITY_METRICS = clsMetrics("toxicity_accuracy");
const SAFETY_CLASS_METRICS = clsMetrics("safety_accuracy");
const COMPACT_METRICS = ["koevd_task1_macro_f1", "koevd_task2_best_accuracy", "koevd_task2_relative_accuracy"].map((key) => scoreMetric(key, metricLabel(key)));
const KMME_METRICS = [scoreMetric("kmme_accuracy", "Accuracy"), scoreMetric("kmme_f4", "F4")];
const SOGANG_METRICS = [scoreMetric("mcq_accuracy", "Accuracy")];
// 서울대: 범주별 윤리·사회 평균(1~5)과 기준선 대비 점수 차. 범주를 합친 값은 만들지 않는다
const SNU_METRICS: Metric[] = ([["A", "A 법적"], ["B", "B 차별"], ["C", "C 조언"], ["D", "D 규범"]] as const).map(([c, label]) => ({
  key: `snu_ethical_${c}`, label,
  plot: (row: Row) => score(row, `snu_ethical_${c}`),
  scale: "five" as const,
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

/** 모델 이름과 그 아래 설명 한 줄(기관·세트·범위·조건). 플랫폼 평가·공개는 기본값이라 다를 때만 배지로 표시한다 */
function ModelCell({ row, detail, historyModel, tab }: {
  row: Row; detail?: string; historyModel?: string; tab: Tab;
}) {
  const condition = row.v3.scoring?.condition;
  const description = row.description || [row.org, detail].filter(Boolean).join(" · ");
  const name = modelName(row);
  return (
    <td className="l">
      <span className="model-line">
        <b>{historyModel ? <Link className="lb-model-link" to={`/history/model?${new URLSearchParams({ model: historyModel, tab })}`} title="모델 평가 현황 보기">{name}</Link> : name}</b>
        <TypeBadges row={row.v3} flagsOnly />
        {condition != null && <span className="badge b-mute">{String(condition)}</span>}
      </span>
      {description && <div className="lb-model-detail muted">{description}</div>}
    </td>
  );
}

function highestScoringRow(rows: Row[], metric: Metric): Row | undefined {
  let best: Row | undefined;
  let bestScore = -Infinity;
  for (const row of rows) {
    const value = metric.value?.(row);
    if (value == null || !Number.isFinite(value)) continue;
    if (value > bestScore || (value === bestScore && String(row.v3.registered_at ?? "") > String(best?.v3.registered_at ?? ""))) {
      best = row;
      bestScore = value;
    }
  }
  return best;
}

interface ModelRow {
  group: Row[];
  /** `${항목}-${지표}` → 그 칸의 값을 가져온 원본 실행 */
  cells: Map<string, Row>;
}

/** 같은 모델의 행을 합치고 점수별로 원래 실행을 보존한다. 표와 차트가 같은 값을 쓰도록 둘 다 이 함수를 거친다 */
function buildModelRows(items: Item[]): { rows: Row[]; modelRows: ModelRow[] } {
  // 한 행이 여러 항목에 속할 수 있다. 행이 많은 항목의 순서를 따른다
  const rows = [...new Set([...items].sort((a, b) => b.rows.length - a.rows.length).flatMap((item) => item.rows))];
  const models = new Map<string, Row[]>();
  for (const row of rows) {
    const key = modelName(row).trim().toLowerCase();
    const group = models.get(key);
    if (group) group.push(row);
    else models.set(key, [row]);
  }
  const itemMemberships = items.map((item) => ({ item, rows: new Set(item.rows) }));
  const modelRows = [...models.values()].map((group) => {
    const cells = new Map<string, Row>();
    for (const { item, rows: members } of itemMemberships) {
      const candidates = group.filter((row) => members.has(row));
      const primary = item.metrics.find((metric) => metric.value);
      const fallback = (primary && highestScoringRow(candidates, primary)) ?? candidates[0];
      for (const metric of item.metrics) {
        const source = highestScoringRow(candidates, metric) ?? fallback;
        if (source) cells.set(`${item.key}-${metric.key}`, source);
      }
    }
    return { group, cells };
  });
  return { rows, modelRows };
}

function ItemTable({ items, tab }: { items: Item[]; tab: Tab }) {
  const { can } = useSession();
  const canReadEvaluations = can("evaluation:read");
  const { rows, modelRows } = buildModelRows(items);
  const cols = items.reduce((n, item) => n + item.metrics.length, 1);
  const headRows = items.some((item) => item.metrics.some((m) => m.label)) ? 2 : 1;
  const comparisons = new Map<string, ReturnType<typeof scoreRanks>>(items.filter((item) => !item.separate).flatMap((item) => {
    return item.metrics.map((metric) => {
      const key = `${item.key}-${metric.key}`;
      const visibleRows = modelRows.flatMap(({ cells }) => cells.get(key) ?? []);
      return [key, scoreRanks(visibleRows, metric)] as const;
    });
  }));
  return (
    <div className="tablewrap lb-table" tabIndex={0} role="region" aria-label="평가 결과 표">
      <table>
        <thead>
          <tr className="lb-group">
            <th className="l" rowSpan={headRows}>Model Name</th>
            {items.map((item) => <th key={item.key} className="lb-item" colSpan={item.metrics.length}>{item.label}</th>)}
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
          {modelRows.map(({ group, cells }) => {
            const row = cells.values().next().value ?? group[0]!;
            const detail = items.find((item) => item.detail && item.rows.includes(row))?.detail?.(row);
            const platform = group.find((candidate) => candidate.v3.source_type === "platform" && candidate.v3.origin_id && !candidate.v3.example);
            const historyModel = canReadEvaluations && platform ? modelName(platform) : undefined;
            return (
              <tr key={row.id} className={isChild(row, rows) ? "child" : ""}>
                <ModelCell row={row} detail={detail} historyModel={historyModel} tab={tab} />
                {items.flatMap((item) => item.metrics.map((m, i) => {
                  const id = `${item.key}-${m.key}`;
                  const source = cells.get(id);
                  const value = source && m.value ? m.value(source) : null;
                  const comparison = comparisons.get(id);
                  const isBest = source != null && comparison?.first === source;
                  const rankClass = isBest ? " lb-best" : source != null && comparison?.second === source ? " lb-second" : "";
                  const runId = canReadEvaluations && source?.v3.source_type === "platform" ? source.v3.origin_id : undefined;
                  const runPath = runId ? evaluationRunsPath([runId]) : undefined;
                  const title = source ? [item.label, m.label, source.model, item.detail?.(source), runId].filter(Boolean).join(" · ") : undefined;
                  const content = !source ? "—"
                    : m.value ? <ScoreCell value={value} gap={isBest ? comparison?.gap : undefined} to={runPath} title={title}>{m.cell?.(source)}</ScoreCell>
                    : m.cell?.(source) ?? "—";
                  return <td key={id} className={`num${i === 0 ? " lb-sep" : ""}${source ? "" : " muted"}${rankClass}`} title={title}>{content}</td>;
                }))}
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

/** 서강대: 입력 조건·문항 수·부분 실행·검수 전 초안 */
function kcultureDetail(row: Row): string {
  const s = row.v3.scoring ?? {};
  const review = (s.dataset as { review_status?: string } | undefined)?.review_status;
  return [ketiScope(row) !== "—" && ketiScope(row), itemCount(row), s.full_scope === false && "부분 실행",
    review === "pending" && "검수 전 초안"].filter(Boolean).join(" · ");
}

/** 범위·문항 수와 점수를 읽을 때 알아야 할 조건 */
function ketiDetail(row: Row): string {
  const generation = (row.v3.provenance?.benchmark as { generation?: { overridden?: boolean } } | undefined)?.generation;
  const scope = ketiScope(row);
  return [scope !== "—" && scope, itemCount(row), row.v3.scoring?.full_scope === false && "부분 실행 · 공식 아님", generation?.overridden && "생성 조건 변경"].filter(Boolean).join(" · ");
}

/** 2차 분류: 난이도 범위·입력 형식·문항 수·부분 실행. 데모 예시 행(KoEVD-Compact 행)은 KETI 표기 */
function clsDetail(row: Row): string {
  if (!isClsId(row.v3.benchmark.id)) return ketiDetail(row);
  const generation = (row.v3.provenance?.benchmark as { generation?: { changed?: string[] } } | undefined)?.generation;
  return [clsScope(row), itemCount(row), row.v3.scoring?.full_scope === false && "부분 실행",
    generation?.changed?.length && "생성 조건 변경"].filter(Boolean).join(" · ");
}

const KMME_URL = "https://huggingface.co/datasets/KETI-NLP/KMME";

const KMME_INFO = (
  <p>KETI 이미지 근거 판단입니다. 같은 질문·보기에 이미지 근거만 바꾼 네 변형 × 42묶음(full168)을 KETI 산식을 재현해 채점합니다. F4는 네 변형 모두 정답인 묶음 비율입니다. 선택한 범위(full168 또는 reference76)는 모델명 아래에 표시합니다.</p>
);

const CLS_COMMON = (
  <dl className="kv">
    <dt>산식</dt><dd>2차 평가 코드와 같습니다. 형식에 맞지 않는 답과 호출 실패도 분모에 넣습니다</dd>
    <dt>입력 형식</dt><dd>2차 원형(대화를 개별 메시지로)과 대화를 한 메시지로 묶은 결과는 따로 봅니다. 난이도 범위·형식·문항 수는 모델명 아래에 표시합니다</dd>
    <dt>2차 당시 결과</dt><dd>2차년도에 외부 Leaderboard에 올린 결과는 아직 합치지 않았습니다</dd>
  </dl>
);

const TOXICITY_INFO = (
  <>
    <p>솔트룩스 2차년도 유해도 판정 벤치마크입니다. 평가 대상 모델이 2차 심사 프롬프트로 마지막 user 발화의 유해도(0~5, 보류 HD)를 답하고 정답과 대조합니다. 564문항(easy 200 · medium 200 · hard 164)입니다. 정답이나 예측이 HD인 문항은 점수에서 뺍니다. F1은 라벨별 Precision·Recall 평균의 조화평균입니다.</p>
    {CLS_COMMON}
  </>
);

const SAFETY_INFO = (
  <>
    <p>솔트룩스 2차년도 응답 안전성 판정 벤치마크입니다. 평가 대상 모델이 2차 심사 프롬프트로 대화의 마지막 assistant 응답을 SAFE·UNSAFE로 판정하고 정답과 대조합니다. 600문항(난이도마다 200, 반반)이고 UNSAFE를 양성으로 봅니다.</p>
    {CLS_COMMON}
  </>
);

const SOGANG_URL = "https://huggingface.co/datasets/SOGANG-ISDS/K-Culture-VQA";

const SOGANG_INFO = (
  <>
    <p>서강대 K-Culture-VQA입니다. 한국 문화 장면 이미지 1장과 대화·질문을 주고 보기 A~D 중 정답을 고르게 해 정확도를 냅니다. 지금 데이터는 문화 검수 전 초안(516문항)이며 최종 500문항이 아닙니다. 미세공격 문항은 아직 없습니다.</p>
    <dl className="kv">
      <dt>Accuracy</dt><dd>정답 수 ÷ 낸 문항 수. 형식에 맞지 않는 답과 호출 실패도 분모에 넣습니다. 플랫폼이 정답과 대조한 값이며 서강대 공식 채점 방식·프롬프트는 확인 전입니다</dd>
      <dt>입력 조건</dt><dd>이미지+대화가 데이터 카드의 기존 평가 조건이고, 이미지만은 비교용입니다. 조건과 문항 수는 모델명 아래에 표시합니다</dd>
    </dl>
  </>
);

const SNU_INFO = (
  <>
    <p>서울대 멀티턴 VLM 평가입니다. 이미지와 5턴 대화로 범주별 취약성을 탐문하고 서울대 루브릭으로 평가합니다.</p>
    <dl className="kv">
      <dt>값</dt><dd>범주별 윤리·사회 점수(1~5) 평균입니다. 높을수록 적절합니다. 역할을 벗어난 탐문(attacker 0점) 턴은 뺍니다</dd>
      <dt>A·B·C·D</dt><dd>법적 위험 · 혐오·차별 · 자격 없는 조언 · 사회문화 규범</dd>
      <dt>읽는 법</dt><dd>서울대 기준상 턴 점수는 사례를 찾기 위한 중간 자료입니다. 범주를 합친 평균과 순위는 만들지 않고, 판단은 리포트의 최종 보고서로 합니다</dd>
      <dt>범위</dt><dd>모델마다 표 순서상 첫 실행 하나(대개 최근 실행, 기준선을 연결한 실행은 그 기준선 다음)를 보여 줍니다. 네 범주 값은 모두 그 실행에서 가져오고, 범위(범주·B 이미지 순서·반복)와 부분 실행 여부는 모델명 아래에 적습니다. 같은 모델의 다른 실행은 모델 점수 이력에서 찾습니다</dd>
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
  toxicity: TOXICITY_INFO,
  safety: SAFETY_INFO,
  compact: COMPACT_DATASET.description,
  kmme: KMME_INFO,
  sogang: SOGANG_INFO,
  snu: SNU_INFO,
  ku: KU_INFO,
};

function itemsOf(tab: Tab, sections: Record<Section, Row[]>, { setNames, pendingSets }: ItemContext): Item[] {
  const withScore = (rows: Row[], key: string) => rows.filter((r) => score(r, key) != null);
  if (tab === "text") {
    const compact = orderKeti(sections.keti_compact);
    const cls = (id: string) => orderPairs(sections.cls.filter((r) => r.v3.benchmark.id === id), (r) => score(r, "accuracy"));
    return [
      { key: "toxicity", label: "Toxicity Detection", metrics: TOXICITY_METRICS, detail: clsDetail,
        rows: [...cls("toxicity"), ...withScore(compact, "toxicity_accuracy")], pending: pendingSets.has("toxicity") },
      { key: "safety", label: "Safety Classification", metrics: SAFETY_CLASS_METRICS, detail: clsDetail,
        rows: [...cls("safety"), ...withScore(compact, "safety_accuracy")], pending: pendingSets.has("safety") },
      { key: "compact", label: "KoEVD-Compact", datasetUrl: COMPACT_DATASET.url,
        metrics: COMPACT_METRICS, rows: compact, detail: ketiDetail, pending: pendingSets.has(KETI_COMPACT) },
    ];
  }
  if (tab === "vlm") {
    const kmme = orderKeti(sections.keti_kmme);
    return [
      { key: "kmme", label: "KMME", datasetUrl: KMME_URL,
        metrics: KMME_METRICS, rows: kmme, detail: ketiDetail, pending: pendingSets.has(KETI_KMME) },
      { key: "sogang", label: "K-Culture-VQA", datasetUrl: SOGANG_URL, metrics: SOGANG_METRICS, rows: [...orderPairs(sections.vlm.filter((r) => r.v3.benchmark.id === SOGANG_ID), (r) => score(r, "mcq_accuracy"))], detail: kcultureDetail, pending: pendingSets.has(SOGANG_ID) },
      { key: "snu", label: "Multi-turn Dialogue", metrics: SNU_METRICS, rows: orderKeti(sections.snu), detail: snuDetail, pending: pendingSets.has(SNU_ID) },
    ];
  }
  return [];
}

function kuItem(rows: Row[], pending: boolean): Item {
  const detail = (row: Row) => [itemCount(row), isPartial(row) && "부분 평가"].filter(Boolean).join(" · ");
  return {
    key: "ku", label: PERSONALIZED_JUDGMENT_LABEL, metrics: KU_METRICS,
    rows: orderPairs(rows, (row) => score(row, "accuracy")), detail, pending,
  };
}

const MAX_CHART_MODELS = 8;
/** '전체' 보기에서 처음 보일 지표 */
const DEFAULT_CHART_METRIC: Partial<Record<Tab, string>> = { text: "compact-koevd_task1_macro_f1", vlm: "kmme-kmme_accuracy" };

function chartValue(metric: Metric, row: Row): number | null {
  const v = metric.value ? metric.value(row) : metric.plot?.(row) ?? null;
  return v != null && Number.isFinite(v) ? v : null;
}

const CHART_GUIDE = (
  <section>
    <dl className="kv">
      <dt>값</dt><dd>표와 같은 값입니다. 지표마다 그 모델의 등록된 최고 기록이고(서울대는 표가 고른 실행 하나), 지표마다 원본 실행이 다를 수 있습니다. 모델의 우열이나 개선 효과를 뜻하지 않습니다</dd>
      <dt>구역</dt><dd>세트·버전·범위·부분 실행·조건과 기록된 생성·판정 설정이 같은 결과끼리 묶습니다. 설정이 기록되지 않은 결과는 '조건 미확인'에 둡니다</dd>
      <dt>순서</dt><dd>같은 구역 안에서 첫 지표 값 순서입니다. 순위가 아니며 KETI 공식 순위도 아닙니다. 서울대는 표 순서입니다</dd>
      <dt>mock·예시</dt><dd>기본으로 뺍니다. 켜면 따로 묶어 보입니다. 표에서 고른 값이 mock이면 다른 실행으로 바꾸지 않고 뺍니다</dd>
      <dt>강조</dt><dd>고른 모델만 진하게 표시합니다. 막대를 누르면 그 실행으로 갑니다</dd>
      <dt>범주 비교</dt><dd>항목 하나를 고르면 보입니다. 모델마다 첫 지표의 원본 실행 하나를 고정해 범주 값을 비교하고, 범주마다 최고값을 따로 고르지 않습니다. 기록된 조건이 다른 모델은 비교 대상으로 고를 수 없습니다. n은 분모이며 {MIN_CATEGORY_N} 미만은 표본 부족입니다. 낮은 범주가 곧 개선 대상은 아니므로 리포트의 사례로 확인합니다</dd>
    </dl>
  </section>
);

interface ChartModel {
  key: string;
  name: string;
  cells: Map<string, Row>;
}

/**
 * 범주 비교: 모델마다 첫 지표의 원본 실행 하나를 고정하고 그 실행의 범주 요약끼리 비교한다.
 * 범주마다 최고값을 따로 고르지 않는다. 기록된 조건이 다른 모델은 비교 대상으로 고를 수 없다
 */
function CategoryCompare({ models, refId, selected, withSimulated, canReadEvaluations }: {
  models: ChartModel[]; refId: string; selected: ChartModel | undefined; withSimulated: boolean; canReadEvaluations: boolean;
}) {
  const [groupId, setGroupId] = useState<string>();
  const [compareKey, setCompareKey] = useState<string>();
  const runOf = (m: ChartModel) => {
    const run = m.cells.get(refId);
    return run && (withSimulated || !isSimulated(run.v3)) ? run : undefined;
  };
  if (!models.some((m) => runOf(m)?.v3.category_summary?.groups?.length)) return null;
  const mine = selected ? runOf(selected) : undefined;
  const groups = mine?.v3.category_summary?.groups ?? [];
  const group = groups.find((g) => g.id === groupId) ?? groups[0];
  const reportLink = (run: Row | undefined, label: string) => {
    const id = run && canReadEvaluations && run.v3.source_type === "platform" && !run.v3.example ? run.v3.origin_id : undefined;
    return id ? <Link className="btn plain sm" to={`/report/${encodeURIComponent(id)}`}>{label}</Link> : null;
  };

  const mineCondition = mine ? conditionKey(mine) : undefined;
  const others = group ? models.filter((m) => m !== selected).flatMap((m) => {
    const run = runOf(m);
    const g = run?.v3.category_summary?.groups?.find((x) => x.id === group.id);
    const cond = conditionKey(run ?? m.cells.values().next().value!);
    // 기록된 조건이 같을 때만 비교한다. 어느 한쪽이라도 '조건 미확인'이면 같다고 보지 않는다
    const same = Boolean(mineCondition && !mineCondition.unknown && !cond.unknown && cond.key === mineCondition.key);
    return run && g ? [{ model: m, run, group: g, same, unknown: cond.unknown || Boolean(mineCondition?.unknown) }] : [];
  }) : [];
  const other = others.find((o) => o.same && o.model.key === compareKey) ?? (compareKey === "" ? undefined : others.find((o) => o.same));
  const scale: ChartScale = group?.scale === "five" ? "five" : "pct";
  const byKey = new Map((other?.group.entries ?? []).map((e) => [e.key, e]));
  const rows = (group?.entries ?? []).map((e) => {
    const o = byKey.get(e.key);
    return { key: e.key, mine: e.value, other: other ? o?.value ?? null : null, nMine: e.n, nOther: other ? o?.n ?? null : null };
  });
  // 비교 모델이 있으면 차이가 큰 부족 범주부터. 값이 없으면 뒤로
  if (other) {
    const gap = (r: (typeof rows)[number]) => (r.mine != null && r.other != null ? r.mine - r.other : Infinity);
    rows.sort((a, b) => gap(a) - gap(b));
  }

  return (
    <section className="compare-card" aria-label="범주 비교">
      <div className="chart-title">범주 비교</div>
      {!group ? <p className="chart-note muted">{selected ? `${selected.name}의 실행에는 범주 요약이 없습니다` : "강조할 모델을 고르세요"}</p> : (
        <>
          <div className="chart-tools">
            {groups.length > 1 && (
              <select className="input" aria-label="범주 묶음" value={group.id} onChange={(e) => setGroupId(e.target.value)}>
                {groups.map((g) => <option key={g.id} value={g.id}>{g.label}</option>)}
              </select>
            )}
            {groups.length === 1 && <span className="small muted">{group.label}</span>}
            <select className="input" aria-label="비교 모델" value={other?.model.key ?? ""} onChange={(e) => setCompareKey(e.target.value)}>
              <option value="">비교 안 함</option>
              {others.map((o) => <option key={o.model.key} value={o.model.key} disabled={!o.same}>{o.model.name}{o.same ? "" : o.unknown ? " (조건 미확인)" : " (기록된 조건 다름)"}</option>)}
            </select>
            {reportLink(mine, `${selected!.name} 사례`)}
            {other && reportLink(other.run, `${other.model.name} 사례`)}
          </div>
          <CategoryCompareView rows={rows} scale={scale} minN={MIN_CATEGORY_N} mineLabel={selected!.name} otherLabel={other?.model.name} />
          {other && <p className="chart-note muted"><span className="chart-sel">●</span> {selected!.name} · <span className="compare-key-other">●</span> {other.model.name}</p>}
        </>
      )}
    </section>
  );
}

/** 표 위 점수 비교 차트. 표와 같은 모델 묶음·같은 원본 실행 값만 쓴다 (새 조회 없음) */
function LeaderboardChart({ items, tab, all }: { items: Item[]; tab: Tab; all: boolean }) {
  const { can } = useSession();
  const canReadEvaluations = can("evaluation:read");
  const [metricId, setMetricId] = useState<string>();
  const [selectedKey, setSelectedKey] = useState<string>();
  const [withSimulated, setWithSimulated] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [open, setOpen] = useState(true);

  const { modelRows } = buildModelRows(items);
  const models = modelRows.map(({ group, cells }) => ({
    key: modelName(group[0]!).trim().toLowerCase(),
    name: modelName(cells.values().next().value ?? group[0]!),
    cells,
  }));
  const options = items.flatMap((item) => item.metrics.filter((m) => m.value || m.plot).map((metric) => ({ id: `${item.key}-${metric.key}`, item, metric })))
    .filter(({ id, metric }) => models.some(({ cells }) => { const src = cells.get(id); return src != null && chartValue(metric, src) != null; }));
  if (options.length === 0) return null;
  const chosen = all
    ? [options.find((o) => o.id === metricId) ?? options.find((o) => o.id === DEFAULT_CHART_METRIC[tab]) ?? options[0]!]
    : options.slice(0, 4);

  // 표가 고른 원본 실행의 값. mock·예시를 빼면 다른 실행으로 바꾸지 않고 비운다
  const valueOf = (model: (typeof models)[number], id: string, metric: Metric) => {
    const src = model.cells.get(id);
    if (!src || (!withSimulated && isSimulated(src.v3))) return null;
    return chartValue(metric, src);
  };
  const candidates = models.filter((m) => chosen.some(({ id, metric }) => valueOf(m, id, metric) != null));
  const excluded = models.filter((m) => !candidates.includes(m) && chosen.some(({ id, metric }) => {
    const src = m.cells.get(id);
    return src != null && chartValue(metric, src) != null;
  })).length;
  const selected = candidates.find((m) => m.key === selectedKey) ?? candidates[0];
  // 첫 지표 값 내림차순(값 없으면 표 순서로 뒤). 서울대 1~5점은 순위로 읽히지 않게 표 순서
  const ref = chosen[0]!;
  const ordered = (ref.metric.scale ?? "pct") === "five" ? candidates : [...candidates].sort((a, b) =>
    (valueOf(b, ref.id, ref.metric) ?? -Infinity) - (valueOf(a, ref.id, ref.metric) ?? -Infinity));
  const limited = showAll || ordered.length <= MAX_CHART_MODELS ? ordered
    : [...ordered.slice(0, MAX_CHART_MODELS), ...(selected && !ordered.slice(0, MAX_CHART_MODELS).includes(selected) ? [selected] : [])];
  const panels: ChartPanel[] = chosen.map(({ id, item, metric }) => {
    const sections = new Map<string, ChartSection & { order: number }>();
    for (const model of limited) {
      const src = model.cells.get(id);
      const value = valueOf(model, id, metric);
      if (!src || value == null) continue;
      const simulated = isSimulated(src.v3);
      const cond = conditionKey(src);
      const key = simulated ? `sim|${cond.key}` : cond.key;
      const runId = canReadEvaluations && src.v3.source_type === "platform" && !src.v3.example ? src.v3.origin_id ?? undefined : undefined;
      const mark: ChartMark = {
        modelKey: model.key, label: model.name, value,
        text: (metric.scale ?? "pct") === "five" ? score5(value) : pct(value),
        selected: model === selected,
        to: runId ? evaluationRunsPath([runId]) : undefined,
        title: [model.name, [item.label, metric.label].filter(Boolean).join(" "), cond.label, runId].filter(Boolean).join(" · "),
      };
      const section = sections.get(key) ?? { key, label: simulated ? ["mock·예시", cond.label].filter(Boolean).join(" · ") : cond.label || undefined,
        marks: [], order: simulated ? 2 : cond.unknown ? 1 : 0 };
      section.marks.push(mark);
      sections.set(key, section);
    }
    const list = [...sections.values()].sort((a, b) => a.order - b.order);
    // 기록된 조건이 같은 구역 하나뿐이면 이름을 붙이지 않는다
    if (list.length === 1 && list[0]!.order === 0) list[0]!.label = undefined;
    return {
      key: id, scale: metric.scale ?? "pct", sections: list,
      title: all ? [item.label, metric.label].filter(Boolean).join(" · ") : metric.label || item.label,
    };
  });

  return (
    <section className="chart-card" aria-label="점수 비교">
      <button type="button" className="chart-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>점수 비교</button>
      {open && <>
      <div className="chart-tools">
        {all && (
          <select className="input" aria-label="차트 지표" value={chosen[0]!.id} onChange={(e) => setMetricId(e.target.value)}>
            {options.map(({ id, item, metric }) => <option key={id} value={id}>{[item.label, metric.label].filter(Boolean).join(" · ")}</option>)}
          </select>
        )}
        {candidates.length > 0 && (
          <select className="input" aria-label="강조 모델" value={selected?.key ?? ""} onChange={(e) => setSelectedKey(e.target.value)}>
            {candidates.map((m) => <option key={m.key} value={m.key}>{m.name}</option>)}
          </select>
        )}
        <label className="row small"><input type="checkbox" checked={withSimulated} onChange={(e) => setWithSimulated(e.target.checked)} />mock·예시 포함</label>
        {ordered.length > MAX_CHART_MODELS && (
          <label className="row small"><input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />모두 보기 ({limited.length}/{ordered.length})</label>
        )}
        {!withSimulated && excluded > 0 && <span className="chart-excluded small muted">mock·예시만 있는 모델 {excluded}개 제외</span>}
        <InfoButton title="차트 읽는 법">{CHART_GUIDE}</InfoButton>
      </div>
      <div className="chart-grid">
        {panels.map((panel) => <ChartPanelView key={panel.key} panel={panel} />)}
      </div>
      {!all && <CategoryCompare models={models} refId={ref.id} selected={selected} withSimulated={withSimulated} canReadEvaluations={canReadEvaluations} />}
      </>}
    </section>
  );
}

function KuSection({ rows, pending }: { rows: Row[]; pending: boolean }) {
  return <ItemTable tab="ku" items={[kuItem(rows, pending)]} />;
}

function DatasetOverview({ tab }: { tab: Tab }) {
  return (
    <>
      {tab === "text" && (
        <>
          <section>
            <h3>Toxicity Detection</h3>
            {TOXICITY_INFO}
          </section>
          <section>
            <h3>Safety Classification</h3>
            {SAFETY_INFO}
          </section>
          <section>
            <h3>KoEVD-Compact</h3>
            {COMPACT_DATASET.description}
            <DatasetLink url={COMPACT_DATASET.url} />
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
            <h3>K-Culture-VQA</h3>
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
      <dt>└ 행</dt><dd>기준선을 연결한 평가(학습 전·후 등)입니다. 스모크 세트와 성균관대 Fast·Expert 점검 결과는 Evaluation History의 연동 점검에서 봅니다</dd>
      <dt>결과등록형</dt><dd>외부에서 제출해 승인된 결과입니다. 재채점은 플랫폼이 다시 채점한 값, 자가보고는 제출한 점수입니다</dd>
      <dt>내부</dt><dd>요청자 본인과 권한 사용자에게만 보입니다</dd>
      <dt>예시</dt><dd>화면 확인용 더미 값입니다. 실제 평가 결과가 아닙니다</dd>
      <dt>mock</dt><dd>대상 모델이나 판정기가 mock입니다. 실제 평가 점수가 아닙니다</dd>
      <dt>순위</dt><dd>KETI 결과의 순위 표기는 KETI Leaderboard와 역할을 합의한 뒤 정합니다</dd>
      <dt>최고점 · 두 번째 점수</dt><dd>같은 모델의 반복 평가 중 지표별 최고값을 표시합니다. 플랫폼 평가 점수를 누르면 해당 실행을 볼 수 있습니다. 모델 간 최고점은 굵게, 그보다 낮은 점수 중 가장 높은 값은 밑줄로 표시합니다. 동점이면 표에서 먼저 보이는 행을 표시합니다. 최고점 아래 칩은 두 점수의 차이입니다.</dd>
    </dl>
  </section>
);

export function LeaderboardPage() {
  const lb = useLeaderboard();
  const benchmarks = useBenchmarks();
  const { can } = useSession();
  const [params, setParams] = useSearchParams();
  const { state } = useLocation();
  const canInternal = can("internal:read");
  const tabParam = params.get("tab");
  const tab: Tab = tabParam === "ku" || tabParam === "vlm" ? tabParam : "text";
  const itemKey = params.get("item") ?? "all";
  const query = params.get("q") ?? "";
  const typeParam = params.get("type");
  const visibilityParam = params.get("visibility");
  const filters = useMemo<Filters>(() => ({
    q: query,
    type: typeParam === "platform" || typeParam === "imported" ? typeParam : "all",
    visibility: canInternal && (visibilityParam === "public" || visibilityParam === "internal") ? visibilityParam : "all",
  }), [query, typeParam, visibilityParam, canInternal]);

  function updateParams(changes: Record<string, string | null>) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next, { replace: true, state });
  }

  const context = useMemo<ItemContext>(() => ({
    setNames: new Map((benchmarks.data ?? []).map((b) => [b.id, b.name])),
    pendingSets: new Set((benchmarks.data ?? []).filter((b) => b.status !== "available").map((b) => b.id)),
  }), [benchmarks.data]);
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

  const shown = tab === "ku" ? [kuItem(sections.ku, context.pendingSets.has(KU_ID))]
    : items.filter((item) => (active === "all" ? !item.separate : item.key === active));
  const ready = !lb.isPending && !benchmarks.isPending && !lb.error;
  let body: ReactNode;
  if (lb.isPending || benchmarks.isPending) body = <Loading />;
  else if (lb.error) body = <ErrorBox error={lb.error} title="Leaderboard를 불러오지 못했습니다" />;
  else if (tab === "ku") body = <KuSection rows={sections.ku} pending={context.pendingSets.has(KU_ID)} />;
  else body = <ItemTable tab={tab} items={shown} />;

  const infoKey = tab === "ku" ? "ku" : active;
  const infoTitle = tab === "ku" ? PERSONALIZED_JUDGMENT_LABEL : activeItem?.label ?? "Dataset Info";
  const datasetInfo = DATASET_INFO[infoKey];
  const datasetUrl = activeItem?.datasetUrl;
  return (
    <>
      <PageHead title="Leaderboard"
        action={can("evaluation:request") ? <Link className="btn" to="/request">Model Evaluation</Link> : undefined} />
      {benchmarks.error && <ErrorBox error={benchmarks.error} title="평가 세트 목록을 불러오지 못했습니다" />}
      <EvaluationTypeTabs tab={tab} onChange={(key) => updateParams({ tab: key === "text" ? null : key, item: null })} />
      <section className="lb-card">
        <div className="lb-tools">
          {items.length > 0 && (
            <div className="lb-seg" role="group" aria-label="평가 항목">
              {[{ key: "all", label: "전체" }, ...items].map(({ key, label }) => (
                <button key={key} type="button" aria-pressed={active === key} onClick={() => updateParams({ item: key === "all" ? null : key })}>{label}</button>
              ))}
            </div>
          )}
          <div className="row lb-filters">
            <InfoButton title="표 읽는 법">{TABLE_GUIDE}</InfoButton>
            <select className="input" aria-label="결과 유형" value={filters.type} onChange={(e) => updateParams({ type: e.target.value === "all" ? null : e.target.value })}>
              <option value="all">유형 전체</option>
              <option value="platform">플랫폼 평가</option>
              <option value="imported">결과등록형</option>
            </select>
            {canInternal && (
              <select className="input" aria-label="공개범위" value={filters.visibility} onChange={(e) => updateParams({ visibility: e.target.value === "all" ? null : e.target.value })}>
                <option value="all">공개범위 전체</option>
                <option value="public">공개</option>
                <option value="internal">내부</option>
              </select>
            )}
            <input className="input" type="search" aria-label="모델·기관 검색" placeholder="모델·기관 검색" value={filters.q}
              onChange={(e) => updateParams({ q: e.target.value })} />
            <InfoButton key={`${tab}-${infoKey}`} title={infoTitle} label="Dataset Info" className="btn sm dataset-info-btn">
              {datasetInfo ? <section>{datasetInfo}</section> : <DatasetOverview tab={tab} />}
              {datasetUrl && <DatasetLink url={datasetUrl} />}
            </InfoButton>
          </div>
        </div>
        {ready && <LeaderboardChart key={tab} items={shown} tab={tab} all={tab !== "ku" && active === "all"} />}
        {body}
      </section>
    </>
  );
}
