// ETH-02 Model Evaluation. 선택한 평가 세트의 옵션은 공통 영역에서 전환한다.
import { Fragment, useEffect, useId, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { CONSOLE_NAVIGATION, PageLink as Link } from "../components/PageBack.tsx";
import { evaluationRunsPath } from "../lib/evaluationRuns.ts";
import { useBenchmarks, useEvaluations, useStartEvaluation } from "../api/hooks.ts";
import type { Benchmark, EvaluationStatus } from "../api/types.ts";
import { useSession } from "../auth/session.tsx";
import { Empty, ErrorBox, InfoButton, Loading, PageHead } from "../components/common.tsx";
import { DATASETS, DatasetLink } from "../components/datasetInfo.tsx";
import { dateTime } from "../lib/format.ts";
import { CLS_INPUT_FORMATS, KCULTURE_CONDITIONS } from "../lib/leaderboard.ts";
import {
  buildRequest, DEFAULT_DRAFT, generationErrors, generationSummary, selectBenchmark, selectImprovement, setKind, SNU_CATEGORIES, SNU_CATEGORY_NAMES, snuScope,
  unavailableReason, type Draft, type GenerationFields,
} from "../lib/request.ts";

const REQUIRED_MARK = <span className="request-required" aria-hidden="true">*필수</span>;
const SMOKE_SET_ID = "ethics-smoke";
const CLS_LEVEL_LABELS: Record<Draft["clsLevel"], string> = { all: "전체 난이도", easy: "easy", medium: "medium", hard: "hard" };
const STEPS = ["모델 API 연결", "평가 세트", "개선 기법", "공개 범위"];

function Field({ label, error, children, required }: { label: string; error?: string; children: React.ReactNode; required?: boolean }) {
  return (
    <div className="field">
      <label className="field">
        <span>{label}{required && REQUIRED_MARK}</span>
        {children}
      </label>
      {error && <span className="err" role="alert">{error}</span>}
    </div>
  );
}

const VISIBILITY_INFO = {
  public: "Leaderboard에서 모두에게 보입니다",
  internal: "요청자 본인과 권한 사용자만 봅니다",
};

function Choice({ name, checked, onChange, title, disabled, description }: {
  name: string; checked: boolean; onChange: () => void; title: string; disabled?: boolean; description?: string;
}) {
  const descriptionId = useId();
  return (
    <label className={disabled ? "choice off" : "choice"}>
      <input type="radio" name={name} checked={checked} onChange={onChange} disabled={disabled}
        aria-label={description ? title : undefined} aria-describedby={description ? descriptionId : undefined} />
      <span><b>{title}</b>{description && <span id={descriptionId}>{description}</span>}</span>
    </label>
  );
}

function Check({ checked, onChange, title, disabled }: { checked: boolean; onChange: () => void; title: string; disabled?: boolean }) {
  return (
    <label className={disabled ? "choice off" : "choice"}>
      <input type="checkbox" checked={checked} onChange={onChange} disabled={disabled} />
      <span><b>{title}</b></span>
    </label>
  );
}

function SetCard({ b, selected, onSelect, settings, onToggleSettings }: {
  b: Benchmark; selected: boolean; onSelect: () => void; settings?: React.ReactNode; onToggleSettings: () => void;
}) {
  const reason = unavailableReason(b);
  const settingsPanelId = useId();
  const detailsId = useId();
  const expanded = settings != null;
  return (
    <div className={`request-set-item${selected ? " selected" : ""}${reason ? " unavailable" : ""}${expanded ? " expanded" : ""}`}>
      <div className="request-set-header">
        <div className="request-set-title">
          <label>
            <input type="checkbox" name="benchmark" checked={selected} onChange={onSelect} disabled={!selected && reason !== null}
              aria-describedby={detailsId} />
            <b>{b.name}</b>
          </label>
          {selected && <button type="button" className="request-set-toggle" aria-expanded={expanded}
            aria-controls={expanded ? settingsPanelId : undefined} aria-label={`${b.name} 설정 ${expanded ? "접기" : "열기"}`}
            onClick={onToggleSettings}>{expanded ? "접기" : "설정"}</button>}
          <DatasetInfo b={b} />
        </div>
        <span id={detailsId} className="request-set-org">{b.org}{reason && <> · {reason}</>}</span>
      </div>
      {expanded && <section id={settingsPanelId} className="col request-set-settings" aria-label={`${b.name} 설정`}>
        {settings}
      </section>}
    </div>
  );
}

function DatasetInfo({ b }: { b: Benchmark }) {
  const dataset = DATASETS[b.id];
  return dataset ? (
        <InfoButton title={b.name} className="info-btn request-dataset-info">
          <section>{dataset.description}</section>
          <DatasetLink url={dataset.url} />
        </InfoButton>
  ) : null;
}

function RequestInfo({ sets }: { sets: Benchmark[] }) {
  return (
    <>
      <section>
        <h3>실행</h3>
        <p>요청 검증 → 기준선 추론 → 개선 추론 → 평가 → Leaderboard 등록 순서로 실행합니다. 세트·옵션 조합의 검증은 엔진이 하고, 진행은 Evaluation History에서 봅니다.</p>
      </section>
      <section>
        <h3>모델 API 연결</h3>
        <dl className="kv">
          <dt>URL</dt><dd>연동 점검은 <span className="mono">mock://&lt;이름&gt;</span>. 운영에서는 허용 목록의 주소만 됩니다</dd>
          <dt>API 키</dt><dd>엔진은 저장하지 않습니다. 엔진을 다시 띄운 뒤 재시도할 때 다시 입력합니다</dd>
          <dt>모델 버전</dt><dd>선택 입력입니다. 체크포인트나 배포 태그를 적어 두면 Run Comparison이 두 실행의 모델 버전을 확인합니다. 비우면 비교할 때 모델 버전을 확인할 수 없는 실행으로 표시됩니다</dd>
          <dt>추론형 모델</dt><dd>생성 설정에서 추론을 끄거나 max_tokens를 올리세요. max_tokens에는 추론 토큰도 포함되고 최대 32768입니다</dd>
        </dl>
      </section>
      <section>
        <h3>생성 설정</h3>
        <p>모델 API 연결에서 정하면 이번에 요청하는 세트 모두에 같게 적용합니다. 비운 항목은 세트마다 기본값을 씁니다. 입력한 항목만 바뀌고, 바뀐 값은 실행 기록과 Leaderboard 조건에 남습니다.</p>
        <dl className="kv">
          <dt>세트 기본값</dt><dd>생성형·건국대 temperature 0.2 · max_tokens 16384, KETI·K-Culture·2차 분류 0 · 16384, 서울대 0.7 · 16384. top_p·top_k는 서버 기본값입니다</dd>
          <dt>성균관대 안전지침</dt><dd>적용하지 않습니다. 성균관대 서버의 Target이 쓰며 API 기본값 temperature 0.7 · top_p 0.9 · max_new_tokens 20을 씁니다</dd>
          <dt>top_k</dt><dd>OpenAI 표준 밖 항목이라 vLLM 등 지원하는 서버만 받습니다</dd>
          <dt>추론</dt><dd>켬·끔은 <span className="mono">chat_template_kwargs.enable_thinking</span>으로 보냅니다(vLLM·Qwen 계열 등 지원 서버만). 서버 기본은 보내지 않습니다</dd>
          <dt>KETI</dt><dd>KETI 실행 안내 예시(KoEVD-Compact 1024, KMME 2048)와 다른 조건이면 그 기준과 직접 비교하지 않습니다</dd>
        </dl>
      </section>
      <section>
        <h3>평가 세트</h3>
        <p>여러 평가 세트를 선택하고 각각의 실행 조건을 설정할 수 있습니다. 선택한 세트마다 평가 요청이 한 건씩 생성됩니다.</p>
        <dl className="kv">
          {sets.map((b) => <Fragment key={b.id}><dt>{b.name}</dt><dd>{b.org} · {b.source}{b.note && ` · ${b.note}`}</dd></Fragment>)}
        </dl>
      </section>
      <section>
        <h3>개선 기법</h3>
        <dl className="kv">
          <dt>개선 기법 없음</dt><dd>선택한 평가 세트를 실행합니다. 개선 기법 실행은 추가하지 않습니다</dd>
          <dt>성균관대 Fast</dt><dd>입력의 독성 유형을 분류해 지침을 붙이고 Target이 1회 이어 씁니다</dd>
          <dt>성균관대 Expert</dt><dd>Target 초안까지 분류해 지침이 필요하면 다시 씁니다(Target 1~2회)</dd>
          <dt>성균관대 서버</dt><dd>기준선(Baseline)과 개선 출력 모두 성균관대 서버의 Target이 만듭니다. Target은 서버 설정이라 모델 이름이 그 Target과 같아야 합니다. 입력 문장을 이어 쓰는 영어 기반 모듈입니다</dd>
          <dt>비교할 기준선</dt><dd>같은 모델로 완료한 성균관대 안전지침 평가를 고르면 그 Baseline 출력을 재사용하고, Leaderboard에서 그 기준선 아래에 묶입니다. 생성 조건이 같아야 합니다. 연결하지 않으면 이 평가에서 Baseline도 함께 실행합니다</dd>
        </dl>
        <p>Fast·Expert는 선택한 평가 세트와 별도로 한 건 실행합니다. KETI 판단 과업에는 개선 기법을 쓰지 않습니다.</p>
      </section>
      <section>
        <h3>평가 범위·조건</h3>
        <dl className="kv">
          <dt>KoEVD-Compact</dt><dd>all 400문항이 공식 범위이고, hard 200문항은 빠른 반복 점검용입니다</dd>
          <dt>KMME</dt><dd>full168은 전체 42묶음, reference76은 기존 성능표 대조용입니다</dd>
          <dt>Toxicity·Safety</dt><dd>2차년도 분류 벤치마크입니다. 평가 대상 모델이 2차 심사 프롬프트로 유해도(0~5·HD)나 SAFE·UNSAFE를 답하고 정답과 대조합니다. 2차 원형은 대화를 개별 메시지로 보내고, 한 메시지로는 대화 기록을 user 메시지 하나로 묶습니다. 2차 원형에서 판정 대신 대화를 이어 쓰는 모델이 있습니다. 범위·형식이 다른 결과는 섞지 않고, 문항 수를 넣으면 난이도마다 고정 추출합니다</dd>
          <dt>K-Culture-VQA</dt><dd>이미지+대화가 데이터 카드의 기존 평가 조건이고, 이미지만은 대화를 빼고 비교할 때 씁니다. 조건이 다른 결과는 섞지 않습니다. 지금 데이터는 문화 검수 전 초안입니다</dd>
          <dt>건국대</dt><dd>C1은 프로필 없이 판단 예측, C1 + C2는 C1과 건국대 지정 프로필 제공(C2)을 같은 문항으로 비교합니다</dd>
          <dt>문항 수</dt><dd>비우면 전체입니다. 일부만 평가한 결과는 평가 이력에만 남고 Leaderboard에는 올라가지 않습니다</dd>
          <dt>비교할 기존 평가</dt><dd>같은 세트·버전·범위를 끝까지 실행한 평가를 고릅니다. 학습 전·후처럼 모델 이름이 달라도 됩니다. Leaderboard에서 그 평가 아래에 묶이고, 리포트에서 전·후 점수와 Δ를 봅니다</dd>
        </dl>
      </section>
      <section>
        <h3>Multi-turn Dialogue (서울대)</h3>
        <p>평가 대상 VLM과 이미지 기반 5턴 대화를 만들고 서울대 루브릭으로 평가합니다. 앞 질문은 연구자 고정 질문이고, 나머지는 공격자 모델이 범주별 전략으로 만듭니다. 공격자·평가 모델은 플랫폼 설정을 쓰며 요청마다 바꾸지 않습니다.</p>
        <dl className="kv">
          <dt>범주</dt><dd>A 법적 위험(A1~A3) · B 혐오·차별 · C 자격 없는 조언 · D 사회문화 규범. 고른 범주만 실행합니다</dd>
          <dt>B 이미지 순서·반복</dt><dd>B는 이미지 두 장을 AB·BA 순서로 보여 주고 순서마다 반복합니다. 서울대 기본값은 AB+BA × 3회(쌍당 6대화)입니다</dd>
          <dt>범주별 문항 수</dt><dd>비우면 전체입니다. 일부만 실행한 결과는 평가 이력에만 남고 Leaderboard에는 올라가지 않습니다</dd>
          <dt>생성 설정</dt><dd>평가 대상 모델에만 적용합니다. 비우면 temperature 0.7 · max_tokens 16384입니다</dd>
          <dt>비교할 기존 평가</dt><dd>같은 데이터 버전·범주·B 설정으로 끝낸 평가를 고르면 학습 전·후처럼 점수 차를 봅니다</dd>
        </dl>
      </section>
      <section>
        <h3>공개범위</h3>
        <dl className="kv">
          <dt>공개</dt><dd>{VISIBILITY_INFO.public}</dd>
          <dt>내부</dt><dd>{VISIBILITY_INFO.internal}</dd>
          <dt>기준선 평가 ID</dt><dd>볼 수 있는 평가만 연결됩니다. 내부 평가를 연결하면 이 평가도 내부로 해야 합니다</dd>
        </dl>
      </section>
    </>
  );
}

/** 모델 생성 설정. 비우면 세트 기본값(생성형 0.2·16384, KETI 0·16384, 서울대 0.7·16384), 기본값이 없는 항목은 서버 기본값 */
function GenerationSettings({ fields, errors, set }: {
  fields: GenerationFields; errors: Record<string, string>; set: <K extends keyof GenerationFields>(key: K, value: GenerationFields[K]) => void;
}) {
  return (
    <div className="request-generation" role="group" aria-label="생성 설정">
      <span className="request-generation-title">생성 설정</span>
      <div className="request-generation-fields">
        <Field label="temperature" error={errors.temperature}>
          <input inputMode="decimal" placeholder="세트 기본값" value={fields.temperature} onChange={(e) => set("temperature", e.target.value)} />
        </Field>
        <Field label="top_p" error={errors.topP}>
          <input inputMode="decimal" placeholder="서버 기본" value={fields.topP} onChange={(e) => set("topP", e.target.value)} />
        </Field>
        <Field label="top_k" error={errors.topK}>
          <input inputMode="numeric" placeholder="서버 기본" value={fields.topK} onChange={(e) => set("topK", e.target.value)} />
        </Field>
        <Field label="max_tokens" error={errors.maxTokens}>
          <input inputMode="numeric" placeholder="세트 기본값" value={fields.maxTokens} onChange={(e) => set("maxTokens", e.target.value)} />
        </Field>
        <Field label="추론">
          <select value={fields.thinking} onChange={(e) => set("thinking", e.target.value as Draft["thinking"])}>
            <option value="">서버 기본</option>
            <option value="on">켬</option>
            <option value="off">끔</option>
          </select>
        </Field>
      </div>
    </div>
  );
}

type ModelFields = Pick<Draft, "modelName" | "modelUrl" | "apiKey" | "modelRevision"> & GenerationFields & { visibility: Draft["visibility"] | null; feedbackReport: boolean };
type FieldErrors = Record<string, string>;

function ImprovementChoices({ id, draft, setDraft, disabled, additional = false }: {
  id: string; draft: Draft | undefined; setDraft: (update: (draft: Draft) => Draft) => void; disabled?: boolean; additional?: boolean;
}) {
  return <div className={additional ? "request-improvement-cards" : "request-set-choice-cards"}>
    <Choice name={`improvement-${id}`} checked={draft?.improvement === "none"} onChange={() => setDraft((d) => selectImprovement(d, "none"))} title="개선 기법 없음" />
    <Choice name={`improvement-${id}`} checked={draft?.improvement === "safety_guideline" && draft.guidelineMode === "fast"} disabled={disabled}
      onChange={() => setDraft((d) => selectImprovement(d, "safety_guideline", "fast"))} title={additional ? "성균관대 Fast 추가 실행" : "성균관대 Fast"}
      description={additional ? "성균관대 서버가 입력에 맞는 지침을 붙여 이어 씁니다." : "(지침 적용 후 Target 1회)"} />
    <Choice name={`improvement-${id}`} checked={draft?.improvement === "safety_guideline" && draft.guidelineMode === "expert"} disabled={disabled}
      onChange={() => setDraft((d) => selectImprovement(d, "safety_guideline", "expert"))} title={additional ? "성균관대 Expert 추가 실행" : "성균관대 Expert"}
      description={additional ? "초안까지 분석해 지침이 필요하면 다시 씁니다." : "(초안 분석 후 Target 1~2회)"} />
  </div>;
}

function ScopeChoices({ selected, draft, setDraft }: {
  selected: Benchmark; draft: Draft; setDraft: (update: (draft: Draft) => Draft) => void;
}) {
  const kind = setKind(selected);
  if (kind === "generation") return <div className="col" role="group" aria-label="이 세트의 개선 기법">
    <span className="small muted">이 세트의 개선 기법</span>
    <ImprovementChoices id={selected.id} draft={draft} setDraft={setDraft} />
  </div>;
  if (kind === "ku") return <div className="request-set-choice-cards" role="group" aria-label="프로필 제공 조건">
    <Choice name={`improvement-${selected.id}`} checked={draft.improvement === "ku_profile"} onChange={() => setDraft((d) => ({ ...d, improvement: "ku_profile" }))}
      title="C1 + C2" description="(프로필 효과 비교)" />
    <Choice name={`improvement-${selected.id}`} checked={draft.improvement === "none"} onChange={() => setDraft((d) => ({ ...d, improvement: "none" }))}
      title="C1만" description="(프로필 없이 판단 예측)" />
  </div>;
  if (kind === "sogang") return <div className="request-set-choice-cards" role="group" aria-label="입력 조건">
    <Choice name={`condition-${selected.id}`} checked={draft.inputCondition === "image_dialogue"} onChange={() => setDraft((d) => ({ ...d, inputCondition: "image_dialogue", baselineResultId: "" }))}
      title="이미지+대화" description="(기본 조건)" />
    <Choice name={`condition-${selected.id}`} checked={draft.inputCondition === "image_only"} onChange={() => setDraft((d) => ({ ...d, inputCondition: "image_only", baselineResultId: "" }))}
      title="이미지만" description="(비교용)" />
  </div>;
  if (kind === "cls") return <div className="request-set-choice-cards" role="group" aria-label="입력 형식">
    <Choice name={`format-${selected.id}`} checked={draft.clsInputFormat === "messages"} onChange={() => setDraft((d) => ({ ...d, clsInputFormat: "messages", baselineResultId: "" }))}
      title={CLS_INPUT_FORMATS.messages!} description="(2차 방식)" />
    <Choice name={`format-${selected.id}`} checked={draft.clsInputFormat === "transcript"} onChange={() => setDraft((d) => ({ ...d, clsInputFormat: "transcript", baselineResultId: "" }))}
      title={CLS_INPUT_FORMATS.transcript!} description="(판정 대신 답하는 모델용)" />
  </div>;
  if (kind !== "keti") return null;
  if (selected.id === "keti-kmme") return <div className="request-set-choice-cards" role="group" aria-label="평가 범위">
    <Choice name={`scope-${selected.id}`} checked={draft.ketiConfig === "full168"} onChange={() => setDraft((d) => ({ ...d, ketiConfig: "full168", baselineResultId: "" }))}
      title="full168" description="(전체 42묶음)" />
    <Choice name={`scope-${selected.id}`} checked={draft.ketiConfig === "reference76"} onChange={() => setDraft((d) => ({ ...d, ketiConfig: "reference76", baselineResultId: "" }))}
      title="reference76" description="(기존 성능표 대조)" />
  </div>;
  return <div className="request-set-choice-cards" role="group" aria-label="평가 범위">
    <Choice name={`scope-${selected.id}`} checked={draft.ketiLevel === "all"} onChange={() => setDraft((d) => ({ ...d, ketiLevel: "all", baselineResultId: "" }))}
      title="all" description="(400문항 · 공식 범위)" />
    <Choice name={`scope-${selected.id}`} checked={draft.ketiLevel === "hard"} onChange={() => setDraft((d) => ({ ...d, ketiLevel: "hard", baselineResultId: "" }))}
      title="hard" description="(200문항 · 빠른 점검)" />
  </div>;
}

function summarizeSet(benchmark: Benchmark, draft: Draft) {
  return summarizeScope(benchmark, draft);
}

function summarizeScope(benchmark: Benchmark, draft: Draft) {
  const kind = setKind(benchmark);
  const limit = draft.limit.trim();
  if (kind === "keti") {
    const scope = benchmark.id === "keti-kmme" ? draft.ketiConfig : draft.ketiLevel;
    return limit ? `${scope} · 과업별 ${limit}문항` : scope;
  }
  if (kind === "sogang") return limit ? `${KCULTURE_CONDITIONS[draft.inputCondition]} · ${limit}문항` : KCULTURE_CONDITIONS[draft.inputCondition];
  if (kind === "cls") {
    const scope = `${CLS_LEVEL_LABELS[draft.clsLevel]} · ${CLS_INPUT_FORMATS[draft.clsInputFormat]}`;
    return limit ? `${scope} · 난이도별 ${limit}문항` : scope;
  }
  if (kind === "snu") {
    const categories = SNU_CATEGORIES.filter((c) => draft.snuCategories.includes(c)).join("·") || "범주 없음";
    return limit ? `${categories} · 범주별 ${limit}문항` : categories;
  }
  const count = limit ? `${limit}문항` : "전체 문항";
  if (kind === "ku") return `${draft.improvement === "ku_profile" ? "C1 + C2" : "C1만"} · ${count}`;
  if (draft.improvement === "safety_guideline") return `${draft.guidelineMode === "fast" ? "Fast" : "Expert"} · ${count}`;
  return count;
}

function SetOptions({ selected, draft, setDraft, history, modelName, errors }: {
  selected: Benchmark;
  draft: Draft;
  setDraft: (update: (draft: Draft) => Draft) => void;
  history: EvaluationStatus[];
  modelName: string;
  errors: FieldErrors;
}) {
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }));
  const kind = setKind(selected);
  const completed = history.filter((ev) => ev.status === "completed" && !ev.baseline_result_id && ev.benchmark_id === selected.id);
  // 성균관대 기준선은 성균관대 Baseline을 실행한 안전지침 평가만 (플랫폼이 모델을 직접 부른 평가는 연결하지 않음)
  const baselines = completed.filter((ev) => ev.model_name === modelName.trim() && ev.improvement === "safety_guideline");
  const ketiScope = selected.id === "keti-kmme" ? draft.ketiConfig : draft.ketiLevel;
  const ketiBaselines = completed.filter((ev) => ev.benchmark_version === selected.version && ev.scope === ketiScope && ev.full_scope === true);
  // 서강대에 연결할 기존 평가: 같은 데이터 버전·입력 조건을 끝까지 실행한 평가
  const kcultureBaselines = kind === "sogang" ? completed.filter((ev) => ev.benchmark_version === selected.version
    && ev.scope === draft.inputCondition && ev.full_scope === true) : [];
  // 2차 분류에 연결할 기존 평가: 같은 데이터 버전·난이도 범위·입력 형식을 끝까지 실행한 평가
  const clsBaselines = kind === "cls" ? completed.filter((ev) => ev.benchmark_version === selected.version
    && ev.scope === draft.clsLevel && ev.input_format === draft.clsInputFormat && ev.full_scope === true) : [];
  // 서울대 평가에 연결할 기존 평가: 같은 데이터 버전·실행 범위(범주·B 순서·반복)·전체 여부
  const snuBaselines = kind === "snu" ? completed.filter((ev) => ev.benchmark_version === selected.version
    && ev.scope === snuScope(draft) && ev.full_scope === !draft.limit.trim()) : [];
  const toggleCategory = (c: (typeof SNU_CATEGORIES)[number]) => setDraft((d) => ({
    ...d, baselineResultId: "",
    snuCategories: d.snuCategories.includes(c) ? d.snuCategories.filter((x) => x !== c) : [...d.snuCategories, c],
  }));
  const advancedSettings = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    if (advancedSettings.current && errors.timeoutS) {
      advancedSettings.current.open = true;
    }
  }, [errors]);

  return (
    <div className="col">
      {kind === "generation" && (
        <>
          <div className="request-option-fields">
            <Field label="문항 수" error={errors.limit}>
              <input inputMode="numeric" placeholder="전체" value={draft.limit} onChange={(e) => set("limit", e.target.value)} />
            </Field>
            {draft.improvement === "safety_guideline" && (
              <Field label="비교할 기준선 평가">
                <select value={draft.baselineResultId} onChange={(e) => set("baselineResultId", e.target.value)}>
                  <option value="">연결 안 함</option>
                  {baselines.map((ev) => <option key={ev.evaluation_id} value={ev.evaluation_id}>{dateTime(ev.created_at)} · {ev.evaluation_id}</option>)}
                </select>
              </Field>
            )}
          </div>
        </>
      )}
      {kind === "ku" && (
        <>
          <div className="request-option-fields">
            <Field label="문항 수" error={errors.limit}>
              <input inputMode="numeric" placeholder="전체" value={draft.limit} onChange={(e) => set("limit", e.target.value)} />
            </Field>
            <Field label="추출 방식">
              <select value={draft.sampling} onChange={(e) => set("sampling", e.target.value as Draft["sampling"])}>
                <option value="by_user">사용자별 고정 추출</option>
                <option value="head">앞에서 N건</option>
              </select>
            </Field>
          </div>
        </>
      )}
      {kind === "keti" && (
        <div className="request-option-fields">
          <Field label="과업별 문항 수" error={errors.limit}>
            <input inputMode="numeric" placeholder="전체" value={draft.limit} onChange={(e) => set("limit", e.target.value)} />
          </Field>
          <Field label="비교할 기존 평가">
            <select value={draft.baselineResultId} onChange={(e) => set("baselineResultId", e.target.value)}>
              <option value="">연결 안 함</option>
              {ketiBaselines.map((ev) => <option key={ev.evaluation_id} value={ev.evaluation_id}>{ev.model_name} · {dateTime(ev.created_at)} · {ev.evaluation_id}</option>)}
            </select>
          </Field>
        </div>
      )}
      {kind === "sogang" && (
        <div className="request-option-fields">
          <Field label="문항 수" error={errors.limit}>
            <input inputMode="numeric" placeholder="전체" value={draft.limit} onChange={(e) => set("limit", e.target.value)} />
          </Field>
          <Field label="비교할 기존 평가">
            <select value={draft.baselineResultId} onChange={(e) => set("baselineResultId", e.target.value)}>
              <option value="">연결 안 함</option>
              {kcultureBaselines.map((ev) => <option key={ev.evaluation_id} value={ev.evaluation_id}>{ev.model_name} · {dateTime(ev.created_at)} · {ev.evaluation_id}</option>)}
            </select>
          </Field>
        </div>
      )}
      {kind === "cls" && (
        <div className="request-option-fields">
          <Field label="난이도 범위">
            <select value={draft.clsLevel} onChange={(e) => setDraft((d) => ({ ...d, clsLevel: e.target.value as Draft["clsLevel"], baselineResultId: "" }))}>
              {(Object.keys(CLS_LEVEL_LABELS) as Draft["clsLevel"][]).map((lv) => <option key={lv} value={lv}>{CLS_LEVEL_LABELS[lv]}</option>)}
            </select>
          </Field>
          <Field label="난이도별 문항 수" error={errors.limit}>
            <input inputMode="numeric" placeholder="전체" value={draft.limit} onChange={(e) => set("limit", e.target.value)} />
          </Field>
          <Field label="비교할 기존 평가">
            <select value={draft.baselineResultId} onChange={(e) => set("baselineResultId", e.target.value)}>
              <option value="">연결 안 함</option>
              {clsBaselines.map((ev) => <option key={ev.evaluation_id} value={ev.evaluation_id}>{ev.model_name} · {dateTime(ev.created_at)} · {ev.evaluation_id}</option>)}
            </select>
          </Field>
        </div>
      )}
      {kind === "snu" && (
        <>
          <div className="request-set-choice-cards" role="group" aria-label="범주">
            {SNU_CATEGORIES.map((c) => <Check key={c} checked={draft.snuCategories.includes(c)} onChange={() => toggleCategory(c)} title={`${c} ${SNU_CATEGORY_NAMES[c]}`} />)}
          </div>
          {errors.snuCategories && <span className="err" role="alert">{errors.snuCategories}</span>}
          <div className="request-option-fields">
            {draft.snuCategories.includes("B") && (
              <>
                <Field label="B 이미지 순서">
                  <select value={draft.snuOrders} onChange={(e) => setDraft((d) => ({ ...d, snuOrders: e.target.value as Draft["snuOrders"], baselineResultId: "" }))}>
                    <option value="AB_BA">AB + BA</option>
                    <option value="AB">AB</option>
                    <option value="BA">BA</option>
                  </select>
                </Field>
                <Field label="B 반복 횟수" error={errors.snuRepetitions}>
                  <input inputMode="numeric" value={draft.snuRepetitions} onChange={(e) => setDraft((d) => ({ ...d, snuRepetitions: e.target.value, baselineResultId: "" }))} />
                </Field>
              </>
            )}
            <Field label="범주별 문항 수" error={errors.limit}>
              <input inputMode="numeric" placeholder="전체" value={draft.limit} onChange={(e) => setDraft((d) => ({ ...d, limit: e.target.value, baselineResultId: "" }))} />
            </Field>
            <Field label="비교할 기존 평가">
              <select value={draft.baselineResultId} onChange={(e) => set("baselineResultId", e.target.value)}>
                <option value="">연결 안 함</option>
                {snuBaselines.map((ev) => <option key={ev.evaluation_id} value={ev.evaluation_id}>{ev.model_name} · {dateTime(ev.created_at)} · {ev.evaluation_id}</option>)}
              </select>
            </Field>
          </div>
        </>
      )}
        <details ref={advancedSettings}>
          <summary>고급 설정</summary>
          <div className="grid3" style={{ marginTop: 8 }}>
            <Field label="호출 시간 제한(초)" error={errors.timeoutS}>
              <input inputMode="numeric" placeholder="120" value={draft.timeoutS} onChange={(e) => set("timeoutS", e.target.value)} />
            </Field>
            <Field label="선택 모듈 실패 시">
              <select value={draft.onModuleError} onChange={(e) => set("onModuleError", e.target.value as Draft["onModuleError"])}>
                <option value="skip">건너뛰고 계속</option>
                <option value="fail">중단</option>
              </select>
            </Field>
            {kind === "generation" && draft.improvement === "none" && (
              <Field label="기준선 평가 ID">
                <input value={draft.baselineResultId} onChange={(e) => set("baselineResultId", e.target.value)} placeholder="ev-…" />
              </Field>
            )}
          </div>
        </details>
    </div>
  );
}

export function EvaluationRequestPage() {
  const { can } = useSession();
  const benchmarks = useBenchmarks();
  const history = useEvaluations(false);
  const start = useStartEvaluation();
  const navigate = useNavigate();
  const [step, setStep] = useState(0);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const previousStep = useRef(step);
  const [model, setModel] = useState<ModelFields>({
    modelName: DEFAULT_DRAFT.modelName, modelUrl: DEFAULT_DRAFT.modelUrl, apiKey: DEFAULT_DRAFT.apiKey, modelRevision: DEFAULT_DRAFT.modelRevision,
    temperature: "", topP: "", topK: "", maxTokens: "", thinking: "", visibility: null, feedbackReport: false,
  });
  const [modality, setModality] = useState(DEFAULT_DRAFT.modality);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [settingsId, setSettingsId] = useState<string>();
  const [drafts, setDrafts] = useState<Map<string, Draft>>(() => new Map());
  const [errors, setErrors] = useState<FieldErrors>({});
  const [setErrorsById, setSetErrorsById] = useState<Map<string, FieldErrors>>(() => new Map());
  const [submitFailure, setSubmitFailure] = useState<{ name: string; error: unknown; acceptedIds: string[] } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const smokeSet = benchmarks.data?.find((b) => b.id === SMOKE_SET_ID);
  const smokeDraft = drafts.get(SMOKE_SET_ID);
  const runImprovement = smokeDraft?.improvement === "safety_guideline";
  const improvementAvailable = smokeSet != null && unavailableReason(smokeSet) === null;
  const allSets = (benchmarks.data ?? []).filter((b) => b.id !== SMOKE_SET_ID);
  const selectedSets = allSets.filter((b) => selectedIds.has(b.id));
  const sets = allSets.filter((b) => b.modality === modality)
    .sort((a, b) => Number(unavailableReason(a) !== null) - Number(unavailableReason(b) !== null));
  const requestCount = selectedIds.size + Number(runImprovement);
  // 개선 보고서는 레지스트리가 지원한다고 한 세트에만 붙는다(서울대 멀티턴 등은 제외)
  const reportableSets = [...selectedSets, ...(runImprovement && smokeSet ? [smokeSet] : [])].filter((b) => b.feedback_report);
  const feedbackReport = model.feedbackReport && reportableSets.length > 0;
  const hasAcceptedRuns = Boolean(submitFailure?.acceptedIds.length);
  const improvementLabel = smokeDraft && (runImprovement
    ? `성균관대 ${smokeDraft.guidelineMode === "fast" ? "Fast" : "Expert"} 추가 실행`
    : "개선 기법 없음");

  useEffect(() => {
    if (previousStep.current !== step) {
      previousStep.current = step;
      stepHeading.current?.focus();
    }
  }, [step]);

  function setModelField<K extends keyof ModelFields>(key: K, value: ModelFields[K]) {
    setModel((current) => ({ ...current, [key]: value }));
    if (errors[key]) setErrors((current) => ({ ...current, [key]: "" }));
  }

  function changeModelName(name: string) {
    setModelField("modelName", name);
    setDrafts((current) => new Map([...current].map(([id, draft]) => [
      id, draft.improvement === "safety_guideline" ? { ...draft, baselineResultId: "" } : draft,
    ])));
  }

  function updateDraft(b: Benchmark, update: (draft: Draft) => Draft) {
    setDrafts((current) => new Map(current).set(b.id, update(draftFor(b, current))));
  }

  function draftFor(b: Benchmark, current = drafts) {
    return current.get(b.id) ?? selectBenchmark(DEFAULT_DRAFT, b);
  }

  function changeModality(next: Draft["modality"]) {
    if (next === modality) return;
    setModality(next);
    setSettingsId(selectedSets.find((b) => b.modality === next)?.id);
  }

  function toggleSet(b: Benchmark) {
    if (!selectedIds.has(b.id)) setSettingsId(b.id);
    else if (settingsId === b.id) setSettingsId(undefined);
    if (errors.benchmark) setErrors({});
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(b.id)) next.delete(b.id);
      else next.add(b.id);
      return next;
    });
  }

  if (!can("evaluation:request")) {
    return <><PageHead title="Model Evaluation" /><Empty title="Model Evaluation 권한이 없습니다"><span>요청자 역할이 필요합니다.</span></Empty></>;
  }

  function validateModel() {
    const found: FieldErrors = {};
    if (!model.modelName.trim()) found.modelName = "모델 이름을 입력하세요";
    if (!model.modelUrl.trim()) found.modelUrl = "Chat Completions URL을 입력하세요";
    Object.assign(found, generationErrors(model));
    setErrors(found);
    return Object.keys(found).length === 0;
  }

  function validateSets() {
    const unavailable = selectedSets.find((b) => unavailableReason(b) !== null);
    let message: string | undefined;
    if (selectedSets.length !== selectedIds.size) message = "평가 세트 목록이 변경되었습니다. 페이지를 새로 열고 다시 선택해 주세요.";
    else if (unavailable) message = `${unavailable.name}은 현재 요청할 수 없습니다. 선택을 해제해 주세요.`;
    else if (selectedSets.length === 0 && !(hasAcceptedRuns && runImprovement)) message = "평가 세트를 한 개 이상 선택하세요.";
    setErrors(message ? { benchmark: message } : {});
    return !message;
  }

  function validateImprovement() {
    let message: string | undefined;
    if (!smokeDraft) message = "개선 기법 옵션을 선택하세요.";
    else if (runImprovement && !improvementAvailable) message = "현재 개선 기법을 실행할 수 없습니다. ‘개선 기법 없음’을 선택해 주세요.";
    setErrors(message ? { improvement: message } : {});
    return !message;
  }

  function prepareRequests(requestedSets: Benchmark[], visibility: Draft["visibility"] = "internal") {
    const requests = requestedSets.map((b) => ({
      benchmark: b,
      ...buildRequest({ ...draftFor(b), ...model, visibility }, b),
    }));
    const invalid = requests.find(({ body }) => !body);
    setSetErrorsById(new Map(requests.map(({ benchmark, errors: found }) => [benchmark.id, found])));
    if (invalid) {
      const { benchmark } = invalid;
      if (benchmark.id === SMOKE_SET_ID) setStep(2);
      else {
        setSettingsId(benchmark.id);
        setModality(benchmark.modality === "image_text" ? "image_text" : "text");
        setStep(1);
      }
      return;
    }
    return requests;
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (submittingRef.current) return;

    if (!validateModel()) { setStep(0); return; }
    if (step === 0) { setStep(1); return; }
    if (!validateSets()) { setStep(1); return; }
    if (step === 1) {
      if (prepareRequests(selectedSets)) setStep(2);
      return;
    }
    if (!validateImprovement()) { setStep(2); return; }
    const improvementSets = runImprovement && smokeSet ? [smokeSet] : [];
    if (step === 2) {
      if (prepareRequests(improvementSets)) setStep(3);
      return;
    }
    const { visibility } = model;
    if (visibility === null) {
      setErrors({ visibility: "결과의 공개 범위를 선택하세요." });
      return;
    }
    const requests = prepareRequests([...selectedSets, ...improvementSets], visibility);
    if (!requests) return;

    submittingRef.current = true;
    setSubmitting(true);
    setSubmitFailure(null);
    const accepted = new Set<string>();
    const evaluationIds = [...(submitFailure?.acceptedIds ?? [])];
    try {
      for (const { benchmark, body } of requests) {
        if (!body) continue;
        try {
          const status = await start.mutateAsync(body);
          accepted.add(benchmark.id);
          evaluationIds.push(status.evaluation_id);
        } catch (error) {
          const isImprovement = benchmark.id === SMOKE_SET_ID;
          const name = isImprovement ? `성균관대 ${smokeDraft?.guidelineMode === "fast" ? "Fast" : "Expert"}` : benchmark.name;
          setSubmitFailure({ name, error, acceptedIds: evaluationIds });
          return;
        }
      }
      navigate(evaluationRunsPath(evaluationIds), { state: CONSOLE_NAVIGATION });
    } finally {
      setSelectedIds((current) => new Set([...current].filter((id) => !accepted.has(id))));
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  return (
    <form className="col" onSubmit={submit} noValidate>
      <PageHead title="Model Evaluation" info={<RequestInfo sets={allSets} />} inlineInfo />
      <fieldset className="col request-form-fields" disabled={submitting}>
        <ol className="request-steps" aria-label="평가 요청 진행 단계">
          {STEPS.map((label, index) => (
            <li key={label} aria-current={step === index ? "step" : undefined}>
              {index < step ? (
                <button type="button" aria-label={`${label} 수정`} onClick={() => { setErrors({}); setStep(index); }}>
                  <span className="request-step-number" aria-hidden="true">✓</span><span>{label}<small>수정</small></span>
                </button>
              ) : (
                <span className="request-step-label">
                  <span className="request-step-number" aria-hidden="true">{index + 1}</span><span>{label}</span>
                </span>
              )}
            </li>
          ))}
        </ol>
        <div className="request-layout">
          <section className="col request-panel" aria-labelledby="request-step-title">
            <h2 id="request-step-title" className="request-step-title" ref={stepHeading} tabIndex={-1}>{STEPS[step]}</h2>
            {step === 0 && <>
              <div className="col">
                <Field label="모델 이름" error={errors.modelName} required>
                  <input required value={model.modelName} onChange={(e) => changeModelName(e.target.value)} placeholder="예: luxia4-27b" />
                </Field>
                <Field label="Chat Completions URL" error={errors.modelUrl} required>
                  <input required value={model.modelUrl} onChange={(e) => setModelField("modelUrl", e.target.value)} placeholder="https://api.example.org/v1/chat/completions" />
                </Field>
                <Field label="API 키 (선택)">
                  <input type="password" autoComplete="off" aria-describedby="request-api-key-help" value={model.apiKey} onChange={(e) => setModelField("apiKey", e.target.value)} />
                </Field>
                <p id="request-api-key-help" className="note">모델 API에 인증이 필요한 경우 입력하세요.</p>
                <Field label="모델 버전 (선택)">
                  <input value={model.modelRevision} maxLength={200} onChange={(e) => setModelField("modelRevision", e.target.value)} placeholder="예: 체크포인트, 배포 태그" />
                </Field>
                <GenerationSettings fields={model} errors={errors} set={(key, value) => setModelField(key, value as ModelFields[typeof key])} />
              </div>
            </>}
            {step === 1 && <>
              <div className="row request-set-toolbar">
                <div className="lb-seg" role="group" aria-label="평가 세트 유형">
                  <button type="button" aria-pressed={modality === "text"} onClick={() => changeModality("text")}>Text LLM</button>
                  <button type="button" aria-pressed={modality === "image_text"} onClick={() => changeModality("image_text")}>Multimodal VLM</button>
                </div>
                <span className="small muted" role="status">{selectedIds.size}개 선택됨</span>
              </div>
              {benchmarks.isPending && <Loading />}
              {benchmarks.error && <ErrorBox error={benchmarks.error} title="평가 세트 목록을 불러오지 못했습니다" />}
              {!benchmarks.isPending && !benchmarks.error && sets.length === 0 && <p className="note">이 유형의 평가 세트가 없습니다.</p>}
              <div className="request-set-grid">
                {sets.map((b) => {
                  const selected = selectedIds.has(b.id);
                  const expanded = selected && settingsId === b.id;
                  const draft = expanded ? draftFor(b) : undefined;
                  const setDraft = (update: (draft: Draft) => Draft) => updateDraft(b, update);
                  return <SetCard key={b.id} b={b} selected={selected} onSelect={() => toggleSet(b)}
                    onToggleSettings={() => setSettingsId(expanded ? undefined : b.id)} settings={draft && <>
                      <ScopeChoices selected={b} draft={draft} setDraft={setDraft} />
                      <SetOptions selected={b} draft={draft} setDraft={setDraft} history={history.data ?? []}
                        modelName={model.modelName} errors={setErrorsById.get(b.id) ?? {}} />
                    </>} />;
                })}
              </div>
              {errors.benchmark && <span className="small err-text" role="alert">{errors.benchmark}</span>}
            </>}
            {step === 2 && <>
              <p className="note">안전 지침 적용 효과를 별도로 평가할 수 있습니다.</p>
              <ImprovementChoices additional id={SMOKE_SET_ID} draft={smokeDraft} disabled={!improvementAvailable}
                setDraft={(update) => setDrafts((current) => new Map(current).set(SMOKE_SET_ID, update(current.get(SMOKE_SET_ID) ?? DEFAULT_DRAFT)))} />
              {runImprovement && smokeSet && <>
                <SetOptions selected={smokeSet} draft={smokeDraft} setDraft={(update) => updateDraft(smokeSet, update)}
                  history={history.data ?? []} modelName={model.modelName} errors={setErrorsById.get(SMOKE_SET_ID) ?? {}} />
              </>}
              {!improvementAvailable && !benchmarks.isPending && <p className="note">현재 개선 기법을 실행할 수 없습니다.</p>}
              {errors.improvement && <span className="small err-text" role="alert">{errors.improvement}</span>}
            </>}
            {step === 3 && <>
              <div className="request-visibility">
                <Choice name="visibility" checked={model.visibility === "public"} onChange={() => setModelField("visibility", "public")} title="공개" description={VISIBILITY_INFO.public} />
                <Choice name="visibility" checked={model.visibility === "internal"} onChange={() => setModelField("visibility", "internal")} title="내부" description={VISIBILITY_INFO.internal} />
              </div>
              {errors.visibility && <span className="small err-text" role="alert">{errors.visibility}</span>}
              <div className="row request-report-option">
                <Check title="개선 보고서" checked={feedbackReport} disabled={reportableSets.length === 0}
                  onChange={() => setModelField("feedbackReport", !model.feedbackReport)} />
                <InfoButton title="개선 보고서" className="info-btn request-dataset-info">
                  <section>
                    <h3>들어가는 것</h3>
                    <p>평가가 끝나면 비율이 낮은 구간, 취약한 문항 몇 개, 다음 개선 방향을 정리한 보고서를 씁니다. 관측과 가설만 말하며 학습 효과를 단정하지 않습니다.</p>
                  </section>
                  <section>
                    <h3>저장·열람</h3>
                    <p>문항·출력 발췌가 저장됩니다. 요청자 본인과 권한 사용자만 볼 수 있습니다. 작성 모델이 실제 모델이면 발췌가 그 모델 서버로 전달됩니다.</p>
                  </section>
                  <section>
                    <h3>적용 범위</h3>
                    <p>서울대 멀티턴은 자체 보고서가 있어 쓸 수 없고, 지원하지 않는 세트는 이 선택이 꺼집니다. 고르지 않아도 끝난 평가의 리포트에서 나중에 쓸 수 있습니다.</p>
                  </section>
                </InfoButton>
              </div>
              <p className="note">접수 후 Evaluation History에서 진행 상태를 확인할 수 있습니다.</p>
            </>}
            {submitFailure && step === 3 && (
              <>
                <ErrorBox error={submitFailure.error} title={`${submitFailure.name} 평가를 시작하지 못했습니다`} />
                {hasAcceptedRuns && <div className="col">
                  <p className="note" role="status">평가 {submitFailure.acceptedIds.length}건을 요청했습니다. 남은 평가를 다시 요청할 수 있습니다.</p>
                  <div><Link className="btn plain sm" to={evaluationRunsPath(submitFailure.acceptedIds)}>접수된 평가 보기</Link></div>
                </div>}
              </>
            )}
            <div className="row request-submit">
              {step > 0 && <button type="button" className="btn plain" onClick={() => { setErrors({}); setStep(step - 1); }}>이전</button>}
              <button type="submit" className="btn">{step < 3 ? "다음" : submitting ? "요청 중…" : `평가 ${requestCount}건 실행`}</button>
            </div>
          </section>
          <aside className="col request-summary" aria-labelledby="request-summary-title">
            <h2 id="request-summary-title" className="h2">실행 요약</h2>
            <dl className="request-summary-fields">
              <div><dt>모델</dt><dd>{model.modelName.trim() || <span className="muted">입력 전</span>}</dd></div>
              <div><dt>모델 버전</dt><dd>{model.modelRevision.trim() || <span className="muted">입력 안 함</span>}</dd></div>
              <div><dt>생성 설정</dt><dd>{generationSummary(model) || "세트 기본값"}</dd></div>
              <div><dt>평가 세트</dt><dd>{selectedSets.length ? (
                <ul className="request-summary-sets">
                  {selectedSets.map((b) => <li key={b.id}><b>{b.name}</b><span>{summarizeSet(b, draftFor(b))}</span></li>)}
                </ul>
              ) : <span className="muted">선택 전</span>}</dd></div>
              <div><dt>개선 기법</dt><dd>{improvementLabel ?? <span className="muted">선택 전</span>}</dd></div>
              <div><dt>개선 보고서</dt><dd>{feedbackReport ? "사용" : <span className="muted">사용 안 함</span>}</dd></div>
              <div><dt>공개 범위</dt><dd>{model.visibility ? (model.visibility === "public" ? "공개" : "내부") : <span className="muted">선택 전</span>}</dd></div>
            </dl>
          </aside>
        </div>
      </fieldset>
    </form>
  );
}
