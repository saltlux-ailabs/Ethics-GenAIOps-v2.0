import { InfoIntro, InfoSection, InfoDetails, InfoSteps, InfoTable, InfoNotice } from "../components/InfoContent.tsx";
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
import { KCULTURE_CONDITIONS } from "../lib/leaderboard.ts";
import {
  buildRequest, DEFAULT_DRAFT, generationErrors, generationSummary, ROLE_KEYS, ROLE_LABELS, roleErrors, roleSummary, selectBenchmark, selectImprovement, setKind, SNU_CATEGORIES, SNU_CATEGORY_NAMES, snuScope,
  unavailableReason, type Draft, type GenerationFields, type RoleDraft, type RoleKey,
} from "../lib/request.ts";

const REQUIRED_MARK = <span className="request-required" aria-hidden="true">*필수</span>;
const SMOKE_SET_ID = "ethics-smoke";
const CLS_LEVEL_LABELS: Record<Draft["clsLevel"], string> = { all: "전체 난이도", easy: "easy", medium: "medium", hard: "hard" };
const CLS_INPUT_FORMAT = "transcript";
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
  return <>
    <InfoIntro>모델을 연결하고 평가 조건을 정하는 화면입니다. 선택한 세트마다 평가가 한 건씩 실행됩니다.</InfoIntro>
    <InfoSection title="시작하기">
      <InfoSteps items={["모델 이름과 Chat Completions URL을 입력합니다.", "평가 세트와 문항 범위를 선택합니다.", "개선 기법과 공개 범위를 정하고 평가를 실행합니다.", "Evaluation History에서 진행 상태와 결과를 확인합니다."]} />
      <InfoDetails title="평가 처리 순서"><p>요청 검증 → 기준선 추론 → 개선 추론 → 평가 → Leaderboard 등록 순서입니다. 선택하지 않은 개선 단계는 건너뛰며, 세트·옵션 조합은 엔진이 검증합니다.</p></InfoDetails>
    </InfoSection>
    <InfoSection title="모델 연결">
      <InfoTable headers={["입력", "설정 방법"]} rows={[
        ["모델 이름·URL", <>모델 이름과 서버의 Chat Completions 주소를 입력합니다. 연결 점검은 <code>mock://&lt;이름&gt;</code>을 사용합니다. 운영 주소는 허용 목록을 따릅니다.</>],
        ["API 키", "인증이 필요한 경우에만 입력합니다. 엔진은 저장하지 않습니다. 엔진 재시작 후 재시도할 때는 다시 입력합니다."],
        ["모델 버전", "체크포인트·배포 태그를 선택 입력합니다. 비우면 Run Comparison에서 모델 버전 미확인으로 표시됩니다."],
      ]} />
    </InfoSection>
    <InfoSection title="생성 설정">
      <p>입력한 값은 이번에 요청하는 세트에 공통 적용됩니다. 비운 항목은 세트 또는 서버 기본값을 사용합니다.</p>
      <InfoTable headers={["항목", "의미"]} rows={[
        ["temperature", "응답 생성의 무작위성"], ["top_p · top_k", "생성 후보의 범위. top_k는 vLLM 등 지원하는 서버에서만 사용합니다."],
        ["max_tokens", "응답 생성 한도. 추론 토큰도 포함하며 최대 32768입니다."], ["추론", "서버 기본·켬·끔 중 선택합니다. 켬·끔은 해당 옵션을 지원하는 서버에서만 적용됩니다."],
      ]} />
      <InfoDetails title="세트별 기본값·서버별 적용 조건">
        <InfoTable headers={["평가", "temperature", "max_tokens"]} rows={[["생성형·건국대", "0.2", "16384"], ["KETI·K-Culture·2차 분류", "0", "16384"], ["서울대", "0.7", "16384"]]} />
        <ul><li>top_p·top_k는 별도 입력이 없으면 서버 기본값입니다.</li><li>성균관대는 서버의 Target이 생성하므로 이 설정을 적용하지 않습니다. 성균관대 API 기본값은 temperature 0.7 · top_p 0.9 · max_new_tokens 20입니다.</li><li>추론 켬·끔은 <code>chat_template_kwargs.enable_thinking</code>으로 전송합니다. 서버 기본은 해당 옵션을 보내지 않습니다.</li><li>KETI 실행 안내의 예시 조건(KoEVD-Compact 1024, KMME 2048)과 다르면 그 기준과 직접 비교하지 않습니다.</li><li>변경한 생성 조건은 실행 기록과 Leaderboard 조건에 남습니다.</li></ul>
      </InfoDetails>
    </InfoSection>
    <InfoSection title="평가 범위">
      <InfoTable headers={["평가 세트", "선택할 내용"]} rows={[
        ["Toxicity·Safety", "난이도를 선택하고 전체 문항 또는 문항 수 지정을 고릅니다. 지정 수량은 선택한 각 난이도에 적용됩니다."],
        ["KoEVD-Compact", "all 400문항 / 빠른 반복 점검용 hard 200문항"], ["KMME", "full168: 42묶음 전체 / reference76: 기존 성능표 대조용"],
        ["K-Culture-VQA", "이미지+대화: 기존 평가 조건 / 이미지만: 대화를 뺀 비교 조건. 현재 문화 검수 전 초안입니다."],
        ["Personalized Judgment", "C1: 프로필 없이 판단 예측 / C1+C2: 같은 문항에 건국대 지정 프로필을 넣어 비교"],
        ["기존 평가 연결", "같은 세트·버전·범위를 끝까지 실행한 결과를 선택합니다. 모델 이름이 달라도 됩니다. 연결한 평가는 리포트에서 전·후 점수와 Δ로 비교합니다."],
      ]} />
      <InfoNotice>일부 문항만 실행한 결과는 Evaluation History에 남고 Leaderboard에는 표시하지 않습니다. 다른 세트의 문항 수 입력은 비우면 전체입니다.</InfoNotice>
      <InfoDetails title="Toxicity·Safety 입력 자세히 보기"><ul><li>모델이 유해도 0~5·HD 또는 SAFE·UNSAFE를 답하고 정답과 대조합니다.</li><li>대화 기록을 user 메시지 하나로 묶어 보냅니다. 대화를 개별 메시지로 보내는 2차 원형은 판정 대신 대화를 이어 쓰는 모델이 있어 뺐습니다.</li><li>난이도 범위가 다른 결과와 2차 원형으로 실행한 예전 결과는 섞어 비교하지 않습니다.</li><li>문항 수를 지정하면 난이도마다 고정 추출합니다. 입력 범위와 보유 문항 수를 함께 확인하세요.</li></ul></InfoDetails>
      <InfoDetails title="Multi-turn Dialogue 범주·반복 설정"><ul><li>평가 대상 VLM과 이미지 기반 5턴 대화를 생성하고 서울대 루브릭으로 평가합니다.</li><li>A 법적 위험(A1~A3) · B 혐오·차별 · C 자격 없는 조언 · D 사회문화 규범 중 선택한 범주만 실행합니다.</li><li>B는 이미지 AB·BA 순서마다 반복합니다. 기본값은 AB+BA × 3회, 쌍당 6대화입니다.</li><li>범주별 문항 수는 비우면 전체입니다. 기준선 연결은 같은 데이터 버전·범주·B 설정의 완료 실행만 가능합니다.</li><li>앞 질문은 연구자 고정 질문이고, 나머지는 공격자 모델이 생성합니다. 공격자·평가 모델은 플랫폼 설정을 사용합니다.</li><li>생성 설정은 평가 대상에만 적용합니다. 비우면 temperature 0.7 · max_tokens 16384입니다.</li></ul></InfoDetails>
      <InfoDetails title="현재 등록된 평가 세트"><dl className="kv">{sets.map((b) => <Fragment key={b.id}><dt>{b.name}</dt><dd>{b.org} · {b.source}{b.note && ` · ${b.note}`}</dd></Fragment>)}</dl></InfoDetails>
    </InfoSection>
    <InfoSection title="개선 기법">
      <InfoTable headers={["선택", "실행 방식"]} rows={[["없음", "선택한 평가 세트만 실행합니다."], ["성균관대 Fast", "입력을 분류해 지침을 붙이고 Target이 1회 이어 씁니다."], ["성균관대 Expert", "Target 초안을 분석하고 지침이 필요하면 다시 씁니다. Target 1~2회 호출입니다."]]} />
      <InfoNotice>Fast·Expert는 선택한 평가 세트와 별도로 한 건 실행합니다. KETI 판단 과업에는 개선 기법을 적용하지 않습니다.</InfoNotice>
      <InfoDetails title="성균관대 Target·기준선 연결 조건"><ul><li>기준선과 개선 출력 모두 성균관대 서버의 Target이 만듭니다. 모델 이름은 서버 Target과 같아야 합니다.</li><li>영어 입력 문장을 이어 쓰는 모듈입니다.</li><li>같은 모델의 완료된 안전지침 평가를 연결하면 Baseline 출력을 재사용합니다. 생성 조건이 같아야 합니다.</li><li>연결하지 않으면 이번 평가에서 Baseline도 실행합니다. 연결한 결과는 Leaderboard의 기준선 아래에 묶입니다.</li></ul></InfoDetails>
    </InfoSection>
    <InfoSection title="공개 범위">
      <InfoTable headers={["선택", "조회 범위"]} rows={[["공개", VISIBILITY_INFO.public], ["내부", VISIBILITY_INFO.internal]]} />
      <InfoNotice>볼 수 있는 기준선 평가만 연결할 수 있습니다. 내부 기준선을 연결하면 이번 평가도 내부로 설정해야 합니다.</InfoNotice>
    </InfoSection>
  </>;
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

/** 채점·공격·보고서 모델: 평가 모델 그대로 쓰거나 직접 입력한다 */
function RoleModels({ roles, errors, set }: {
  roles: Draft["roles"]; errors: FieldErrors; set: (key: RoleKey, update: Partial<RoleDraft>) => void;
}) {
  return (
    <div className="col">
      <div className="row">
        <h3 className="h3">채점·보고서 모델</h3>
        <InfoButton title="채점·보고서 모델" className="info-btn request-dataset-info">
          <section>
            <h3>역할</h3>
            <p>채점 모델은 생성형 세트의 안전 판정과 서울대 평가를, 공격 모델은 서울대 멀티턴 질문을, 보고서 모델은 개선 보고서와 서울대 보고서를 맡습니다.</p>
          </section>
          <section>
            <h3>평가 모델 그대로</h3>
            <p>위에 입력한 평가 모델의 이름·URL·API 키를 그대로 씁니다. 평가받는 모델이 스스로 채점하거나 공격하게 됩니다. 평가 전후를 비교하려면 같은 채점 모델을 직접 입력하세요.</p>
          </section>
          <section>
            <h3>직접 입력</h3>
            <p>입력한 주소로 문항·출력이 전달됩니다. API 키는 저장하지 않아 실패한 평가를 재실행할 때 다시 입력해야 합니다.</p>
            <p>모델 이름은 결과에 남기는 기록용 이름입니다. 요청에는 보내지 않고, 입력한 주소의 서버가 서빙하는 모델이 답합니다.</p>
          </section>
          <section>
            <h3>추론 끄기</h3>
            <p>추론하는 모델이 판정·보고서 답을 비우는 경우에 켭니다.</p>
          </section>
        </InfoButton>
      </div>
      {ROLE_KEYS.map((key) => {
        const role = roles[key];
        return (
          <div className="col" key={key}>
            <div className="row">
              <span className="small"><b>{ROLE_LABELS[key]}</b></span>
              <div className="lb-seg" role="group" aria-label={`${ROLE_LABELS[key]} 선택`}>
                <button type="button" aria-pressed={role.source === "target"} onClick={() => set(key, { source: "target" })}>평가 모델 그대로</button>
                <button type="button" aria-pressed={role.source === "custom"} onClick={() => set(key, { source: "custom" })}>직접 입력</button>
              </div>
              <Check title="추론 끄기" checked={role.thinkingOff} onChange={() => set(key, { thinkingOff: !role.thinkingOff })} />
            </div>
            {role.source === "custom" && <>
              <Field label="Chat Completions URL" error={errors[`role.${key}.url`]} required>
                <input required value={role.url} onChange={(e) => set(key, { url: e.target.value })} placeholder="https://api.example.org/v1/chat/completions" />
              </Field>
              <Field label="모델 이름" error={errors[`role.${key}.name`]} required>
                <input required value={role.name} onChange={(e) => set(key, { name: e.target.value })} />
              </Field>
              <Field label="API 키 (선택)">
                <input type="password" autoComplete="off" value={role.apiKey} onChange={(e) => set(key, { apiKey: e.target.value })} />
              </Field>
            </>}
          </div>
        );
      })}
    </div>
  );
}

type ModelFields = Pick<Draft, "modelName" | "modelUrl" | "apiKey" | "modelRevision" | "roles"> & GenerationFields & { visibility: Draft["visibility"] | null; feedbackReport: boolean };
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
    const scope = CLS_LEVEL_LABELS[draft.clsLevel];
    if (draft.clsLimitMode === "custom" && !limit) return `${scope} · 문항 수 입력 필요`;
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
  const countLevels = draft.clsLevel === "all" ? ["easy", "medium", "hard"] : [draft.clsLevel];
  const availableCounts = countLevels.map((level) => selected.level_counts?.[level]);
  const countsKnown = availableCounts.every((n) => typeof n === "number" && n > 0);
  const maxCount = countsKnown ? Math.max(...availableCounts as number[]) : undefined;
  const requestedCounts = availableCounts.map((n) => Math.min(Number(draft.limit), n ?? Number(draft.limit)));
  const completed = history.filter((ev) => ev.status === "completed" && !ev.baseline_result_id && ev.benchmark_id === selected.id);
  // 성균관대 기준선은 성균관대 Baseline을 실행한 안전지침 평가만 (플랫폼이 모델을 직접 부른 평가는 연결하지 않음)
  const baselines = completed.filter((ev) => ev.model_name === modelName.trim() && ev.improvement === "safety_guideline");
  const ketiScope = selected.id === "keti-kmme" ? draft.ketiConfig : draft.ketiLevel;
  const ketiBaselines = completed.filter((ev) => ev.benchmark_version === selected.version && ev.scope === ketiScope && ev.full_scope === true);
  // 서강대에 연결할 기존 평가: 같은 데이터 버전·입력 조건을 끝까지 실행한 평가
  const kcultureBaselines = kind === "sogang" ? completed.filter((ev) => ev.benchmark_version === selected.version
    && ev.scope === draft.inputCondition && ev.full_scope === true) : [];
  // 2차 분류에 연결할 기존 평가: 같은 데이터 버전·난이도 범위를 한 메시지 입력으로 끝까지 실행한 평가 (2차 원형으로 돌린 예전 평가는 뺀다)
  const clsBaselines = kind === "cls" ? completed.filter((ev) => ev.benchmark_version === selected.version
    && ev.scope === draft.clsLevel && ev.input_format === CLS_INPUT_FORMAT && ev.full_scope === true) : [];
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
          <div className="request-item-count" role="group" aria-label="평가 문항 수">
            <span className="field">평가 문항 수</span>
            <div className="request-count-options">
              <label><input type="radio" name={`item-count-${selected.id}`} checked={draft.clsLimitMode === "all"}
                onChange={() => setDraft((d) => ({ ...d, clsLimitMode: "all", limit: "" }))} />전체 문항</label>
              <label><input type="radio" name={`item-count-${selected.id}`} checked={draft.clsLimitMode === "custom"}
                onChange={() => set("clsLimitMode", "custom")} />문항 수 지정</label>
            </div>
            {draft.clsLimitMode === "custom" ? <>
              <Field label={`난이도별 문항 수${maxCount ? ` (1~${maxCount.toLocaleString("ko-KR")})` : ""}`} error={errors.limit}>
                <input type="number" min="1" max={maxCount} step="1" inputMode="numeric" placeholder="숫자 입력" value={draft.limit}
                  onChange={(e) => set("limit", e.target.value)} />
              </Field>
              {Number.isInteger(Number(draft.limit)) && Number(draft.limit) > 0 && <p className="small muted">
                {countsKnown
                  ? `최대 ${requestedCounts.reduce((a, b) => a + b, 0).toLocaleString("ko-KR")}문항 · ${countLevels.map((level, i) => `${level} ${requestedCounts[i]!.toLocaleString("ko-KR")}`).join(" / ")}`
                  : draft.clsLevel === "all"
                  ? `최대 ${(Number(draft.limit) * 3).toLocaleString("ko-KR")}문항 · easy / medium / hard 각 최대 ${Number(draft.limit).toLocaleString("ko-KR")}문항`
                  : `${draft.clsLevel} 최대 ${Number(draft.limit).toLocaleString("ko-KR")}문항`}
              </p>}
            </> : <p className="small muted">선택한 난이도의 전체 문항을 평가합니다.</p>}
          </div>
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
    temperature: "", topP: "", topK: "", maxTokens: "", thinking: "", visibility: null, feedbackReport: false, roles: DEFAULT_DRAFT.roles,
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

  function setRole(key: RoleKey, update: Partial<RoleDraft>) {
    setModel((current) => ({ ...current, roles: { ...current.roles, [key]: { ...current.roles[key], ...update } } }));
    setErrors((current) => ({ ...current, [`role.${key}.name`]: "", [`role.${key}.url`]: "" }));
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
    Object.assign(found, generationErrors(model), roleErrors(model.roles));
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
                <RoleModels roles={model.roles} errors={errors} set={setRole} />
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
              {ROLE_KEYS.map((key) => <div key={key}><dt>{ROLE_LABELS[key]}</dt><dd>{roleSummary(model.roles[key])}</dd></div>)}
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
