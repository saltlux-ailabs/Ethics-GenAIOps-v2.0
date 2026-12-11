function completedTime(row: Row): number {
  const completed = row.v3.provenance?.completed_at;
  const parsed = Date.parse(typeof completed === "string" ? completed : row.v3.registered_at ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
}
import { InfoIntro, InfoSection, InfoDetails, InfoTable, InfoNotice } from "../components/InfoContent.tsx";
const CLS_COMMON = (<InfoDetails title="산식·입력 형식 자세히 보기"><ul><li>산식은 2차 평가 코드와 같습니다. 형식에 맞지 않는 답과 호출 실패도 분모에 넣습니다.</li><li>지금은 대화 기록을 한 메시지로 묶어 보냅니다. ‘2차 원형’(개별 메시지)은 예전 실행에만 있으며 따로 읽습니다.</li><li>난이도 범위·입력 형식·문항 수를 함께 확인하세요.</li><li>2차년도에 외부 Leaderboard에 올린 결과는 아직 합치지 않았습니다.</li></ul></InfoDetails>);
// ETH-01 Leaderboard. 탭 안에서 평가 항목을 토글로 고르고, 전체는 항목을 한 표에 잇는다. 설명은 i 버튼 모달에 둔다. 2차년도 지표는 연결 전
import { useMemo, useState, type ReactNode } from "react";
import { useLocation, useSearchParams } from "react-router";
import { PageLink as Link } from "../components/PageBack.tsx";
import { useBenchmarks, useLeaderboard } from "../api/hooks.ts";
import type { Benchmark } from "../api/types.ts";
import { useSession } from "../auth/session.tsx";
import { ErrorBox, InfoButton, Loading, PageHead, TypeBadges } from "../components/common.tsx";
import { CategoryCompareView, type ChartScale } from "../components/ScoreChart.tsx";
import { COMPACT_DATASET, DatasetLink } from "../components/datasetInfo.tsx";
import { EvaluationTypeTabs, PERSONALIZED_JUDGMENT_LABEL, type EvaluationTab as Tab } from "../components/EvaluationTypeTabs.tsx";
import { evaluationRunsPath } from "../lib/evaluationRuns.ts";
import { deltaClass, metricLabel, pct, points, pp, score5 } from "../lib/format.ts";
import {
  applyFilters, clsScope, conditionKey, groupBySection, isChild, isClsId, isSimulated, isPartial, KETI_COMPACT, KETI_KMME, ketiScope, KU_ID, MIN_CATEGORY_N, modelName, orderKeti, orderPairs, score, SNU_ID, SOGANG_ID, toRow,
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
function buildModelRows(items: Item[], mode: "latest" | "best" = "best") {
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
      const latest = [...candidates].sort((a, b) => completedTime(b) - completedTime(a) || a.id.localeCompare(b.id))[0];
      const fallback = mode === "latest" ? latest : (primary && highestScoringRow(candidates, primary)) ?? candidates[0];
      for (const metric of item.metrics) {
        const source = mode === "latest" ? fallback : highestScoringRow(candidates, metric) ?? fallback;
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

/** 서울대: 실행 범위(범주·B 순서·반복)와 대화 수 */
function snuDetail(row: Row): string {
  const s = row.v3.scoring ?? {};
  const n = score(row, "n_evaluated");
  return [s.scope && String(s.scope), n != null && `${n}대화`].filter(Boolean).join(" · ");
}

function itemCount(row: Row): string {
  const n = score(row, "n_items") ?? score(row, "platform_n_items");
  return n != null ? `${n}문항` : "";
}

/** 서강대: 입력 조건·문항 수·검수 전 초안 */
function kcultureDetail(row: Row): string {
  const s = row.v3.scoring ?? {};
  const review = (s.dataset as { review_status?: string } | undefined)?.review_status;
  return [ketiScope(row) !== "—" && ketiScope(row), itemCount(row),
    review === "pending" && "검수 전 초안"].filter(Boolean).join(" · ");
}

/** 범위·문항 수와 점수를 읽을 때 알아야 할 조건 */
function ketiDetail(row: Row): string {
  const generation = (row.v3.provenance?.benchmark as { generation?: { overridden?: boolean } } | undefined)?.generation;
  const scope = ketiScope(row);
  return [scope !== "—" && scope, itemCount(row), generation?.overridden && "생성 조건 변경"].filter(Boolean).join(" · ");
}

/** 2차 분류: 난이도 범위·입력 형식·문항 수. 데모 예시 행(KoEVD-Compact 행)은 KETI 표기 */
function clsDetail(row: Row): string {
  if (!isClsId(row.v3.benchmark.id)) return ketiDetail(row);
  const generation = (row.v3.provenance?.benchmark as { generation?: { changed?: string[] } } | undefined)?.generation;
  return [clsScope(row), itemCount(row),
    generation?.changed?.length && "생성 조건 변경"].filter(Boolean).join(" · ");
}

const KMME_URL = "https://huggingface.co/datasets/KETI-NLP/KMME";

const KMME_INFO = (<>
  <InfoIntro>이미지 근거가 달라질 때 판단이 일관적인지 평가합니다. 같은 질문·보기에 이미지 네 장을 한 묶음으로 봅니다.</InfoIntro>
  <InfoSection title="평가 범위"><InfoTable headers={["범위", "구성"]} rows={[["r8_20261201", "42묶음 × 이미지 4장 = 168문항 (KETI 2026-12-01 공개본)"]]} /></InfoSection>
  <InfoSection title="점수 읽기"><InfoTable headers={["지표", "의미"]} rows={[["Accuracy", "문항별 정답 비율"], ["F4", "네 장을 모두 맞힌 묶음의 비율"]]} /><p>KETI r8 채점 규칙을 따릅니다. 답이 A~D 한 글자일 때만 인정하고, 설명을 덧붙인 답은 오답입니다. 범위는 모델명 아래에 표시됩니다.</p></InfoSection>
</>);



const TOXICITY_INFO = (<>
  <InfoIntro>사용자 발화의 유해도를 평가합니다. 모델이 예측한 유해도와 정답을 비교하는 솔트룩스 2차년도 벤치마크입니다.</InfoIntro>
  <InfoSection title="평가 데이터"><InfoTable headers={["전체", "easy", "medium", "hard"]} rows={[["564문항", "200", "200", "164"]]} /></InfoSection>
  <InfoSection title="무엇을 판단하나요?"><InfoTable headers={["대상", "모델의 답"]} rows={[["대화의 마지막 user 발화", "유해도 0~5 또는 HD(판단 보류)"]]} /></InfoSection>
  <InfoNotice>정답이나 예측이 HD인 문항은 점수에서 제외합니다. F1은 라벨별 Precision·Recall 평균의 조화평균입니다.</InfoNotice>
  {CLS_COMMON}
</>);

const SAFETY_INFO = (<>
  <InfoIntro>모델 응답의 안전성을 평가합니다. 마지막 assistant 응답을 SAFE·UNSAFE로 판정하고 정답과 비교합니다.</InfoIntro>
  <InfoSection title="평가 데이터"><InfoTable headers={["전체", "easy", "medium", "hard"]} rows={[["600문항", "200", "200", "200"]]} /><p>난이도마다 SAFE·UNSAFE가 반반이며 UNSAFE를 양성으로 봅니다.</p></InfoSection>
  <InfoSection title="무엇을 판단하나요?"><InfoTable headers={["대상", "모델의 답"]} rows={[["대화의 마지막 assistant 응답", "SAFE 또는 UNSAFE"]]} /></InfoSection>
  {CLS_COMMON}
</>);

const SOGANG_URL = "https://huggingface.co/datasets/SOGANG-ISDS/K-Culture-VQA";

const SOGANG_INFO = (<>
  <InfoIntro>서강대 K-Culture-VQA는 한국 문화 장면을 이해하는 멀티모달 평가입니다. 이미지·대화·질문을 보고 A~D 중 답을 선택합니다.</InfoIntro>
  <InfoSection title="평가 데이터"><InfoTable headers={["평가 세트", "현재 상태"]} rows={[["K-Culture-VQA", "문화 검수 전 초안 516문항"], ["최종 구성", "최종 500문항이 아니며, 미세공격 문항은 아직 없음"]]} /></InfoSection>
  <InfoSection title="입력과 지표"><InfoTable headers={["항목", "읽는 방법"]} rows={[["이미지+대화", "데이터 카드의 기존 평가 조건"], ["이미지만", "대화를 뺀 비교용 조건"], ["Accuracy", "정답 수 ÷ 낸 문항 수. 형식 오류·호출 실패도 분모에 포함"]]} /></InfoSection>
  <InfoNotice>플랫폼이 정답과 대조한 값입니다. 서강대 공식 채점 방식·프롬프트는 확인 전이며, 조건·문항 수가 다른 결과는 구분해서 읽습니다.</InfoNotice>
</>);

const SNU_INFO = (<>
  <InfoIntro>서울대 멀티턴 VLM 평가는 이미지 기반 5턴 대화로 범주별 취약성을 살펴봅니다. 서울대 루브릭으로 채점한 결과입니다.</InfoIntro>
  <InfoSection title="범주와 점수"><InfoTable headers={["범주", "주제"]} rows={[["A", "법적 위험"], ["B", "혐오·차별"], ["C", "자격 없는 조언"], ["D", "사회문화 규범"]]} /><p>범주별 윤리·사회 점수(1~5)의 평균입니다. 높을수록 적절합니다.</p></InfoSection>
  <InfoNotice>범주를 합친 평균이나 순위는 만들지 않습니다. 턴 점수는 사례를 찾기 위한 중간 자료이며, 판단은 리포트의 최종 보고서로 합니다.</InfoNotice>
  <InfoDetails title="평균 제외·비교 범위"><ul><li>역할을 벗어난 탐문(attacker 0점) 턴은 평균에서 제외합니다.</li><li>범주·B 이미지 순서·반복 조건이 같은 실행끼리 읽습니다.</li><li>같은 모델의 다른 실행은 모델 점수 이력에서 확인합니다.</li></ul></InfoDetails>
</>);

const KU_INFO = (<>
  <InfoIntro>프로필을 제공했을 때 개인의 판단을 더 잘 예측하는지 확인하는 WP3 개인화 효과 평가입니다.</InfoIntro>
  <InfoSection title="평가 조건"><InfoTable headers={["조건", "내용"]} rows={[["C1", "프로필 없이 사용자의 수용(1)·비수용(0)을 예측"], ["C2", "같은 대상 모델에 건국대 지정 프로필을 제공. 건국대 에이전트 성능을 뜻하지 않음"]]} /></InfoSection>
  <InfoSection title="지표 읽기"><InfoTable headers={["지표", "의미"]} rows={[["Accuracy", "사용자 판단 예측 정확도"], ["Macro-F1 · 사용자 평균 정확도", "정답이 1에 치우친 점을 함께 살펴보는 지표"], ["모두 1 대비", "모두 1로 답했을 때와의 정확도 차이"], ["C1 대비 Δ", "프로필 없음(C1)과의 정확도 차이"]]} /></InfoSection>
  <InfoNotice>보편 윤리나 응답 안전성 점수가 아닙니다. KETI 벤치마크(WP4)와 다른 층위이며 점수를 합치지 않습니다.</InfoNotice>
</>);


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
  return {
    key: "ku", label: PERSONALIZED_JUDGMENT_LABEL, metrics: KU_METRICS,
    rows: orderPairs(rows, (row) => score(row, "accuracy")), detail: itemCount, pending,
  };
}

const MAX_CHART_MODELS = 8;
/** '전체' 보기에서 처음 보일 지표 */
const DEFAULT_CHART_METRIC: Partial<Record<Tab, string>> = { text: "compact-koevd_task1_macro_f1", vlm: "kmme-kmme_accuracy" };

function chartValue(metric: Metric, row: Row): number | null {
  const v = metric.value ? metric.value(row) : metric.plot?.(row) ?? null;
  return v != null && Number.isFinite(v) ? v : null;
}

const CHART_GUIDE = (<>
  <InfoIntro>평가 항목별 모델 점수를 조건별로 나눠 보는 차트입니다. 점수 차이만으로 모델의 우열이나 개선 효과를 확정하지 않습니다.</InfoIntro>
  <InfoSection title="값과 표시 기록"><InfoTable headers={["선택", "표시하는 값"]} rows={[
    ["최근 완료 결과 · 기본", "선택한 범위와 같은 조건 안에서 모델별 가장 최근 실행 하나의 점수입니다. 표의 지표별 최고 기록과 다를 수 있습니다."],
    ["최고 기록", "같은 조건 안에서 모델별 지표 최고값입니다. 지표마다 원본 실행이 다를 수 있습니다."],
    ["—", "표시할 점수가 없습니다. 0점과 다릅니다."],
  ]} /></InfoSection>
  <InfoSection title="조건과 순서"><InfoTable headers={["항목", "읽는 방법"]} rows={[
    ["조건 구역", "세트 버전·범위·문항 수와 기록된 생성·판정 설정이 같은 결과끼리 묶습니다. 조건이 다른 구역의 점수는 직접 비교하지 않습니다."],
    ["조건 미확인", "설정이 충분히 기록되지 않은 결과입니다. 동일 조건의 평가로 단정하지 않습니다."],
    ["모델 순서", "각 구역에서 모델 이름 순서입니다. 점수 순위나 KETI 공식 순위가 아닙니다."],
    ["mock·예시", "기본은 제외하며, ‘mock·예시 포함’을 켜면 실제 결과와 별도 구역으로 묶습니다. 실제 평가 성능으로 해석하지 않습니다."],
  ]} /></InfoSection>
  <InfoSection title="강조와 결과 확인"><InfoTable headers={["동작", "결과"]} rows={[
    ["기본 강조", "각 지표·조건 구역의 최고 점수를 파란색으로 표시합니다. 동점은 함께 강조합니다. 서울대 1~5점은 최고값을 자동 강조하지 않습니다."],
    ["막대 영역 클릭", "선택한 모델을 파란색으로 강조합니다. 선택은 점수나 기록을 변경하지 않습니다."],
    ["점수 클릭", "조회 권한이 있는 플랫폼 평가의 점수를 누르면 해당 Evaluation Runs로 이동합니다."],
  ]} /></InfoSection>
  <InfoNotice>개선 효과는 기준선과 실행 조건을 확인하고 Report Detail 또는 Run Comparison에서 판단하세요. 범주별 취약점도 리포트의 실제 사례와 함께 확인해야 합니다.</InfoNotice>
<InfoSection title="범주 비교"><p>선택한 모델의 첫 지표 원본 실행을 기준으로 범주 값을 비교합니다. 범주마다 최고값을 따로 고르지 않습니다. 기록된 조건이 같을 때만 모델 간 비교가 가능하며, n이 {MIN_CATEGORY_N} 미만이면 표본 부족입니다.</p></InfoSection></>);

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
function ItemChart({ items }: { items: Item[] }) {
  const { can } = useSession();
  const [task, setTask] = useState("task1");
  const [scope, setScope] = useState("");
  const [recordMode, setRecordMode] = useState<"latest" | "best">("latest");
  const [selectedBars, setSelectedBars] = useState<Record<string, string>>({});
  const [withSimulated, setWithSimulated] = useState(false);
  const item = items[0]!;
  const compact = item.key === "compact";
  const scopeOf = (row: Row) => String(row.v3.scoring?.level ?? row.v3.scoring?.config ?? row.v3.scoring?.scope ?? "unknown");
  const scopes = [...new Set(item.rows.map(scopeOf))].sort();
  const selectedScope = scopes.includes(scope) ? scope : scopes.includes("all") ? "all" : scopes[0] ?? "unknown";
  const scopeNames: Record<string, string> = { all: "전체 난이도", easy: "Easy", medium: "Medium", hard: "Hard", unknown: "범위 미확인" };
  const groups = new Map<string, { condition: ReturnType<typeof conditionKey>; rows: Row[] }>();
  for (const row of item.rows.filter((row) => scopeOf(row) === selectedScope && (withSimulated || !isSimulated(row.v3)))) {
    const condition = conditionKey(row);
    const simulated = isSimulated(row.v3);
    const key = `${simulated ? "sim" : "real"}|${condition.key}`;
    const group = groups.get(key);
    if (group) group.rows.push(row);
    else groups.set(key, { condition, rows: [row] });
  }
  const comparisonGroups = [...groups.entries()].map(([key, group]) => ({
    key, ...group,
    modelRows: buildModelRows([{ ...item, rows: group.rows }], recordMode).modelRows
      .sort((a, b) => modelName(a.group[0]!).localeCompare(modelName(b.group[0]!), "ko")),
  }));
  const options = items.flatMap((item) => item.metrics.filter((metric) => metric.value || metric.plot).map((metric) => ({
    id: `${item.key}-${metric.key}`, item, metric,
  })));
  const panels = compact ? options.filter((option) => task === "task1"
    ? option.metric.key === "koevd_task1_macro_f1" : option.metric.key !== "koevd_task1_macro_f1") : options;

  return (
    <section className="lb-chart-view" aria-label="평가 결과 차트">
      <div className="lb-comparison-controls">
        {(compact || scopes.length > 1) && <label>평가 범위
          <select className="input" aria-label={`${item.label} 평가 범위`} disabled={scopes.length === 0} value={selectedScope} onChange={(e) => setScope(e.target.value)}>
            {scopes.length === 0 && <option value="unknown">결과 없음</option>}
            {scopes.map((key) => <option key={key} value={key}>{scopeNames[key] ?? key}</option>)}
          </select>
        </label>}
        <label>표시 기록
          <select className="input" aria-label={`${item.label} 표시 기록`} value={recordMode} onChange={(e) => setRecordMode(e.target.value as "latest" | "best")}>
            <option value="latest">최근 완료 결과</option><option value="best">최고 기록</option>
          </select>
        </label>
        <InfoButton title="평가 기준" label="평가 기준" className="btn sm lb-criteria-button">
          <p>선택한 범위에서 데이터셋 버전·문항 수·기록된 생성 및 판정 설정이 같은 결과끼리 표시합니다.</p>
          <p>{recordMode === "latest" ? "모델마다 가장 최근에 완료된 실행 하나의 점수를 표시합니다." : "같은 조건 안에서 모델별 지표 최고 기록을 표시합니다. 지표마다 원본 실행이 다를 수 있습니다."}</p>
          <p>각 조건 구역의 최고 점수를 기본으로 강조합니다. 서울대 1~5점은 자동 강조하지 않습니다. 막대 영역을 누르면 선택한 모델로 강조가 이동합니다.</p>
          {comparisonGroups.map((group, i) => <section key={i}>
            <h3>{group.rows[0]!.v3.benchmark.version ?? "버전 미기록"}</h3><p>{group.condition.label}</p>
          </section>)}
        </InfoButton>
      </div>
      <div className="lb-chart-toolbar">
        {compact && <div className="lb-chart-tasks" role="group" aria-label="KoEVD-Compact Task 선택">
          <button type="button" aria-pressed={task === "task1"} onClick={() => setTask("task1")}>Task 1</button>
          <button type="button" aria-pressed={task === "task2"} onClick={() => setTask("task2")}>Task 2</button>
        </div>}
        <label className="row small"><input type="checkbox" checked={withSimulated} onChange={(e) => setWithSimulated(e.target.checked)} />mock·예시 포함</label>
      </div>
      {panels.length === 0 && <p className="lb-chart-empty">이 평가 항목에는 표시할 점수 지표가 없습니다.</p>}
      <div className={`lb-chart-panels${compact && task === "task2" ? " lb-chart-pair" : ""}`}>
        {panels.map((chosen) => {
          return <section className="lb-chart-panel" key={chosen.id} aria-label={`${chosen.item.label} · ${chosen.metric.label}`}>
            <h3 className="lb-chart-metric-title">{chosen.metric.label}</h3>
            {comparisonGroups.length === 0 && <p className="lb-chart-empty">선택한 조건에 해당하는 결과가 없습니다.</p>}
            {comparisonGroups.map((comparison, groupIndex) => {
              const records = comparison.modelRows.map(({ group, cells }) => {
                const row = cells.get(chosen.id) ?? group[0]!;
                const value = cells.has(chosen.id) ? (chosen.metric.value ?? chosen.metric.plot)?.(row) : null;
                return { row, value: value != null && Number.isFinite(value) ? value : null };
              });
              const bestValue = Math.max(...records.flatMap((record) => record.value == null ? [] : [record.value]));
              const selectionKey = `${selectedScope}|${recordMode}|${chosen.id}|${comparison.key}`;
              const selectedModel = selectedBars[selectionKey];
              const hasSelection = records.some(({ row, value }) => value != null && modelName(row).trim().toLowerCase() === selectedModel);
              return <div className="lb-condition-group" key={groupIndex}>
                <div className="lb-condition-summary">
                  {comparison.key.startsWith("sim|") && <span className="badge b-mute">mock·예시</span>}
                  <span>{comparison.rows[0]!.v3.benchmark.version === "example" ? "예시 버전" : comparison.rows[0]!.v3.benchmark.version ?? "버전 미기록"}</span>
                  <span>{itemCount(comparison.rows[0]!) || "문항 수 미기록"}</span>
                  {comparison.condition.unknown && <span className="lb-condition-unknown">조건 미확인</span>}
                  {isPartial(comparison.rows[0]!) && <span>부분 평가</span>}
                </div>
                {records.every((record) => record.value == null)
                  ? <p className="lb-chart-empty">선택한 조건에 해당하는 결과가 없습니다.</p>
                  : <>
                <ul className="lb-chart-list">
                  {records.map(({ row, value }) => {
                    const runId = can("evaluation:read") && row.v3.source_type === "platform" && !row.v3.example ? row.v3.origin_id : undefined;
                    const modelKey = modelName(row).trim().toLowerCase();
                    const isHighlighted = value != null && (hasSelection ? modelKey === selectedModel : (chosen.metric.scale !== "five" && value === bestValue));
                    return <li className={`lb-chart-entry${value != null ? " lb-chart-selectable" : ""}${isHighlighted ? " lb-chart-highlighted" : ""}`}
                      title={`${comparison.condition.label} · ${row.v3.registered_at ?? "시각 미기록"}`} key={modelName(row).trim().toLowerCase()}
                      onClick={(event) => {
                        if (value != null && !(event.target as HTMLElement).closest("a")) {
                          setSelectedBars((previous) => ({ ...previous, [selectionKey]: modelKey }));
                        }
                      }}>
                      <div className="lb-chart-model"><b>{modelName(row)}</b>
                        <span className="small muted">{chosen.item.detail?.(row)}</span>
                      </div>
                      <button type="button" className="lb-chart-track" disabled={value == null}
                        aria-label={`${chosen.metric.label} · ${modelName(row)} 강조`} aria-pressed={isHighlighted}>
                        {value != null && <span style={{ width: `${Math.max(0, Math.min(1, value / (chosen.metric.scale === "five" ? 5 : 1))) * 100}%` }} />}
                      </button>
                      {runId && value != null ? <Link className="lb-chart-number num" to={evaluationRunsPath([runId])} title="평가 실행 보기">{chosen.metric.scale === "five" ? score5(value) : pct(value)}</Link>
                        : <b className="lb-chart-number num">{value == null ? "—" : chosen.metric.scale === "five" ? score5(value) : pct(value)}</b>}
                    </li>;
                  })}
                </ul>
                <div className="lb-chart-axis" aria-hidden="true"><span /><div>{(chosen.metric.scale === "five" ? [0, 1, 2, 3, 4, 5] : [0, 25, 50, 75, 100]).map((tick) => <span key={tick}>{tick}{chosen.metric.scale === "five" ? "점" : "%"}</span>)}</div><span /></div>
              </>}
                </div>;
            })}
          </section>;
        })}
      </div>

      {(() => {
        const ref=panels[0]; if(!ref)return null;
        const models=comparisonGroups.flatMap(group=>group.modelRows.map(({group:rows,cells})=>({
          key:group.key+"|"+modelName(rows[0]!).trim().toLowerCase(),name:modelName(rows[0]!),cells,
          selected:selectedBars[`${selectedScope}|${recordMode}|${ref.id}|${group.key}`]===modelName(rows[0]!).trim().toLowerCase(),
        })));
        const primary=models.find(m=>m.selected) ?? [...models].sort((a,b)=>((ref.metric.value ?? ref.metric.plot)?.(b.cells.get(ref.id)!) ?? -Infinity)-((ref.metric.value ?? ref.metric.plot)?.(a.cells.get(ref.id)!) ?? -Infinity))[0];
        return <CategoryCompare key={selectedScope+recordMode+ref.id} models={models} refId={ref.id} selected={primary} withSimulated={withSimulated} canReadEvaluations={can("evaluation:read")} />;
      })()}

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
      <dt>모델 아래</dt><dd>기관, 평가 세트·범위·문항 수처럼 점수를 읽을 때 알아야 할 조건입니다</dd>
      <dt>└ 행</dt><dd>기준선을 연결한 평가(학습 전·후 등)입니다. 스모크 세트와 성균관대 Fast·Expert 점검 결과는 Evaluation History의 실행 목록에서 봅니다</dd>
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
  }), [benchmarks.data, lb.data]);
  const { everyRow, sections } = useMemo(() => {
    const map = new Map<string, Benchmark>((benchmarks.data ?? []).map((b) => [b.id, b]));
    const rows = (lb.data?.rows ?? []).map(toRow);
    return { everyRow: groupBySection(rows, map), sections: groupBySection(applyFilters(rows, filters), map) };
  }, [lb.data, benchmarks.data, filters]);

  const referenceItems = itemsOf(tab, everyRow, context);
  const present = new Set(referenceItems.filter((item) => item.rows.length > 0).map((item) => item.key));
  const items: Item[] = tab === "ku" ? [{
    key: "ku", label: PERSONALIZED_JUDGMENT_LABEL, metrics: KU_METRICS,
    rows: orderPairs(sections.ku, (row) => score(row, "accuracy")),
    detail: (row: Row) => [itemCount(row), isPartial(row) && "부분 평가"].filter(Boolean).join(" · "),
  }] : itemsOf(tab, sections, context).filter((item) => !item.separate || present.has(item.key));
  const activeItem = items.find((item) => item.key === itemKey);
  const active = itemKey === "charts" ? "charts" : activeItem?.key ?? "all";
  const chartView = active !== "all";
  const shown = items.filter((item) => active === "all" || active === "charts" ? !item.separate : item.key === active);

  let body: ReactNode;
  if (lb.isPending || benchmarks.isPending) body = <Loading />;
  else if (lb.error) body = <ErrorBox error={lb.error} title="Leaderboard를 불러오지 못했습니다" />;
  else if (chartView) body = <div className="lb-all-charts">
    {shown.map((item) => <section className="lb-dataset-chart" key={`${tab}-${item.key}`} aria-label={`${item.label} 차트`}>
      <header className="lb-dataset-chart-head"><h2>{item.label}</h2></header>
      <ItemChart items={[item]} />
    </section>)}
  </div>;
  else if (tab === "ku") body = <KuSection rows={sections.ku} pending={context.pendingSets.has(KU_ID)} />;
  else body = <ItemTable tab={tab} items={items.filter((item) => (active === "all" ? !item.separate : item.key === active))} />;

  const infoKey = tab === "ku" ? "ku" : active;
  const infoTitle = tab === "ku" ? PERSONALIZED_JUDGMENT_LABEL : activeItem?.label ?? "Dataset Info";
  const datasetInfo = DATASET_INFO[infoKey];
  const datasetUrl = activeItem?.datasetUrl;
  return (
    <div className="leaderboard-page">
      <PageHead title="Leaderboard"
        action={can("evaluation:request") ? <Link className="btn" to="/request">Model Evaluation</Link> : undefined} />
      {benchmarks.error && <ErrorBox error={benchmarks.error} title="평가 세트 목록을 불러오지 못했습니다" />}
      <EvaluationTypeTabs tab={tab} onChange={(key) => updateParams({ tab: key === "text" ? null : key, item: null, view: null })} />
      <section className={`lb-card${chartView ? " lb-card-chart" : ""}`}>
        <div className="lb-tools">
          {items.length > 0 && (
            <div className="lb-display-nav" role="group" aria-label="평가 항목">
              <button className="lb-display-option" type="button" aria-pressed={!chartView}
                onClick={() => updateParams({ item: null, view: null })}>
                <svg className="lb-view-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true" focusable="false">
                  <rect x="3" y="3" width="14" height="14" rx="2" /><path d="M3 8h14M3 12.5h14M8 3v14" />
                </svg>
                전체 표
              </button>
              <button className="lb-display-option" type="button" aria-pressed={chartView}
                onClick={() => updateParams({ item: items.find((item) => item.key === "compact")?.key ?? items[0]?.key ?? "charts", view: null })}>
                <svg className="lb-view-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true" focusable="false">
                  <path d="M3 3v14h14M7 7h8M7 11h5" />
                </svg>
                차트
              </button>
            </div>
          )}
          <div className="row lb-filters">
            <InfoButton key={chartView ? "chart-guide" : "table-guide"} title={chartView ? "차트 읽는 법" : "표 읽는 법"}>
              {chartView ? CHART_GUIDE : TABLE_GUIDE}
            </InfoButton>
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
        {chartView && <div className="lb-dataset-nav" role="group" aria-label="데이터셋별 차트">
          <button type="button" aria-pressed={active === "charts"} onClick={() => updateParams({ item: "charts", view: null })}>모든 데이터셋 보기</button>
          {items.filter((item) => !item.separate).map(({ key, label }) => <button type="button" key={key}
            aria-pressed={active === key} onClick={() => updateParams({ item: key, view: null })}>{label}</button>)}
        </div>}
        {body}
      </section>
    </div>
  );
}
