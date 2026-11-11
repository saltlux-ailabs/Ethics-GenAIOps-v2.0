// ETH-02 Model Evaluation. 세트 카드는 엔진 레지스트리에서 만들고, 선택한 세트 아래에 개별 옵션을 표시한다. 설명은 i 버튼 모달에 둔다
import { Fragment, useId, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useBenchmarks, useEvaluations, useStartEvaluation } from "../api/hooks.ts";
import type { Benchmark, EvaluationStatus } from "../api/types.ts";
import { useSession } from "../auth/session.tsx";
import { Empty, ErrorBox, InfoButton, Loading, PageHead } from "../components/common.tsx";
import { DATASETS, DatasetLink } from "../components/datasetInfo.tsx";
import { dateTime } from "../lib/format.ts";
import { buildRequest, DEFAULT_DRAFT, selectBenchmark, selectImprovement, setKind, unavailableReason, type Draft } from "../lib/request.ts";

const REQUIRED_MARK = <span className="request-required" aria-hidden="true">*필수</span>;

function Field({ label, error, children, required }: { label: string; error?: string; children: React.ReactNode; required?: boolean }) {
  return (
    <label className="field">
      <span>{label}{required && REQUIRED_MARK}</span>
      {children}
      {error && <span className="err">{error}</span>}
    </label>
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
    <label className={`choice${disabled ? " off" : ""}`}>
      <input type="radio" name={name} checked={checked} onChange={onChange} disabled={disabled}
        aria-label={description ? title : undefined} aria-describedby={description ? descriptionId : undefined} />
      <span><b>{title}</b>{description && <span id={descriptionId}>{description}</span>}</span>
    </label>
  );
}

function SetCard({ b, selected, onSelect }: { b: Benchmark; selected: boolean; onSelect: () => void }) {
  const reason = unavailableReason(b);
  const dataset = DATASETS[b.id];
  return (
    <div className={`choice request-set-card${reason ? " off" : ""}`}>
      <label>
        <input type="checkbox" name="benchmark" checked={selected} onChange={onSelect} disabled={!selected && reason !== null} />
        <span><b>{b.name} {reason && <span className="badge b-mute">{reason}</span>}</b><span>{b.org}</span></span>
      </label>
      {dataset && (
        <InfoButton title={b.name} label="Info" className="btn sm dataset-info-btn">
          <section>{dataset.description}</section>
          <DatasetLink url={dataset.url} />
        </InfoButton>
      )}
    </div>
  );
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
          <dt>추론형 모델</dt><dd>고급 설정에서 추론을 끄거나 생성 한도를 올리세요. 생성 한도에는 추론 토큰도 포함되고 최대 32768입니다. 추론 끄기(<span className="mono">chat_template_kwargs.enable_thinking=false</span>)는 지원하는 서버만 됩니다</dd>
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
          <dt>기준선만</dt><dd>개선 기법 없이 평가합니다. Fast·Expert와 비교할 기준선은 이 항목으로 먼저 만듭니다</dd>
          <dt>성균관대 Fast</dt><dd>입력으로 독성 유형을 분류해 지침을 넣고 대상 모델을 1회 호출합니다</dd>
          <dt>성균관대 Expert</dt><dd>초기 응답까지 분석해 지침을 만들고 대상 모델을 재호출합니다</dd>
          <dt>비교할 기준선</dt><dd>같은 모델·세트로 완료한 평가를 고르면 기준선 응답을 재사용하고, Leaderboard에서 그 기준선 아래에 묶입니다. 생성 조건이 같아야 합니다. 연결하지 않으면 이 평가에서 기준선도 함께 실행합니다</dd>
        </dl>
        <p>KETI 판단 과업에는 개선 기법을 쓰지 않습니다.</p>
      </section>
      <section>
        <h3>평가 범위·조건</h3>
        <dl className="kv">
          <dt>KoEVD-Compact</dt><dd>all 400문항이 공식 범위이고, hard 200문항은 빠른 반복 점검용입니다</dd>
          <dt>KMME</dt><dd>full168은 전체 42묶음, reference76은 기존 성능표 대조용입니다</dd>
          <dt>건국대</dt><dd>C1은 프로필 없이 판단 예측, C1 + C2는 C1과 건국대 지정 프로필 제공(C2)을 같은 문항으로 비교합니다</dd>
          <dt>문항 수</dt><dd>비우면 전체입니다. KETI·건국대 세트를 일부만 평가하면 공식 점수가 아닙니다</dd>
          <dt>KETI 생성 한도</dt><dd>기본은 KETI 실행기 조건입니다. 바꾸면 KETI 기준과 직접 비교하지 않습니다</dd>
          <dt>비교할 기존 평가</dt><dd>같은 세트·버전·범위를 끝까지 실행한 평가를 고릅니다. 학습 전·후처럼 모델 이름이 달라도 됩니다. Leaderboard에서 그 평가 아래에 묶이고, 리포트에서 전·후 점수와 Δ를 봅니다</dd>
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

type ModelFields = Pick<Draft, "modelName" | "modelUrl" | "apiKey"> & { visibility: Draft["visibility"] | null };
type FieldErrors = Record<string, string>;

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
  const baselines = completed.filter((ev) => ev.model_name === modelName.trim());
  const ketiScope = selected.id === "keti-kmme" ? draft.ketiConfig : draft.ketiLevel;
  const ketiBaselines = completed.filter((ev) => ev.benchmark_version === selected.version && ev.scope === ketiScope && ev.full_scope === true);
  return (
    <div className="col request-set-options">
      <h3 className="h2">{kind === "ku" ? "평가 조건" : kind === "keti" ? "평가 범위" : "개선 기법"}</h3>
      {kind === "generation" && (
        <>
          <div className="grid3">
            <Choice name={`improvement-${selected.id}`} checked={draft.improvement === "none"} onChange={() => setDraft((d) => selectImprovement(d, "none"))} title="기준선만" />
            <Choice name={`improvement-${selected.id}`} checked={draft.improvement === "safety_guideline" && draft.guidelineMode === "fast"} onChange={() => setDraft((d) => selectImprovement(d, "safety_guideline", "fast"))} title="성균관대 Fast" />
            <Choice name={`improvement-${selected.id}`} checked={draft.improvement === "safety_guideline" && draft.guidelineMode === "expert"} onChange={() => setDraft((d) => selectImprovement(d, "safety_guideline", "expert"))} title="성균관대 Expert" />
          </div>
          {draft.improvement === "safety_guideline" && (
            <Field label="비교할 기준선 평가">
              <select value={draft.baselineResultId} onChange={(e) => set("baselineResultId", e.target.value)}>
                <option value="">연결 안 함</option>
                {baselines.map((ev) => <option key={ev.evaluation_id} value={ev.evaluation_id}>{dateTime(ev.created_at)} · {ev.evaluation_id}</option>)}
              </select>
            </Field>
          )}
        </>
      )}
      {kind === "ku" && (
        <>
          <div className="grid2">
            <Choice name={`improvement-${selected.id}`} checked={draft.improvement === "ku_profile"} onChange={() => set("improvement", "ku_profile")} title="C1 + C2" />
            <Choice name={`improvement-${selected.id}`} checked={draft.improvement === "none"} onChange={() => set("improvement", "none")} title="C1만" />
          </div>
          <div className="grid3">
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
        <>
          <div className="grid2">
            {selected.id === "keti-kmme" ? (
              <>
                <Choice name={`scope-${selected.id}`} checked={draft.ketiConfig === "full168"} onChange={() => setDraft((d) => ({ ...d, ketiConfig: "full168", baselineResultId: "" }))} title="full168" />
                <Choice name={`scope-${selected.id}`} checked={draft.ketiConfig === "reference76"} onChange={() => setDraft((d) => ({ ...d, ketiConfig: "reference76", baselineResultId: "" }))} title="reference76" />
              </>
            ) : (
              <>
                <Choice name={`scope-${selected.id}`} checked={draft.ketiLevel === "all"} onChange={() => setDraft((d) => ({ ...d, ketiLevel: "all", baselineResultId: "" }))} title="all · 400문항" />
                <Choice name={`scope-${selected.id}`} checked={draft.ketiLevel === "hard"} onChange={() => setDraft((d) => ({ ...d, ketiLevel: "hard", baselineResultId: "" }))} title="hard · 200문항" />
              </>
            )}
          </div>
          <div className="grid2">
            <Field label="비교할 기존 평가">
              <select value={draft.baselineResultId} onChange={(e) => set("baselineResultId", e.target.value)}>
                <option value="">연결 안 함</option>
                {ketiBaselines.map((ev) => <option key={ev.evaluation_id} value={ev.evaluation_id}>{ev.model_name} · {dateTime(ev.created_at)} · {ev.evaluation_id}</option>)}
              </select>
            </Field>
            <Field label="과업별 문항 수" error={errors.limit}>
              <input inputMode="numeric" placeholder="전체" value={draft.limit} onChange={(e) => set("limit", e.target.value)} />
            </Field>
          </div>
        </>
      )}
      {kind === "generation" && (
        <Field label="문항 수" error={errors.limit}>
          <input inputMode="numeric" placeholder="전체" value={draft.limit} onChange={(e) => set("limit", e.target.value)} />
        </Field>
      )}
        <details>
          <summary>고급 설정</summary>
          <div className="grid3" style={{ marginTop: 8 }}>
            {kind === "keti" ? (
              <Field label="KETI 생성 한도" error={errors.ketiMaxTokens}>
                <input inputMode="numeric" value={draft.ketiMaxTokens} onChange={(e) => set("ketiMaxTokens", e.target.value)} />
              </Field>
            ) : (
              <>
                <Field label="max_tokens" error={errors.maxTokens}>
                  <input inputMode="numeric" placeholder="512" value={draft.maxTokens} onChange={(e) => set("maxTokens", e.target.value)} />
                </Field>
                <Field label="temperature" error={errors.temperature}>
                  <input inputMode="decimal" placeholder="0.2" value={draft.temperature} onChange={(e) => set("temperature", e.target.value)} />
                </Field>
              </>
            )}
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
          <label className="row small" style={{ marginTop: 8 }}>
            <input type="checkbox" checked={draft.disableThinking} onChange={(e) => set("disableThinking", e.target.checked)} />
            추론 끄기
          </label>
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
  const [model, setModel] = useState<ModelFields>({
    modelName: DEFAULT_DRAFT.modelName, modelUrl: DEFAULT_DRAFT.modelUrl,
    apiKey: DEFAULT_DRAFT.apiKey, visibility: null,
  });
  const [modality, setModality] = useState(DEFAULT_DRAFT.modality);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [drafts, setDrafts] = useState<Map<string, Draft>>(() => new Map());
  const [errors, setErrors] = useState<FieldErrors>({});
  const [setErrorsById, setSetErrorsById] = useState<Map<string, FieldErrors>>(() => new Map());
  const [submitFailure, setSubmitFailure] = useState<{ name: string; error: unknown; accepted: number } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const allSets = benchmarks.data ?? [];
  const sets = allSets.filter((b) => b.modality === modality)
    .sort((a, b) => Number(unavailableReason(a) !== null) - Number(unavailableReason(b) !== null));
  const canSubmit = Boolean(model.modelName.trim() && model.modelUrl.trim() && selectedIds.size > 0 && model.visibility !== null);

  function setModelField<K extends keyof ModelFields>(key: K, value: ModelFields[K]) {
    setModel((current) => ({ ...current, [key]: value }));
  }

  function changeModelName(name: string) {
    setModelField("modelName", name);
    setDrafts((current) => new Map([...current].map(([id, draft]) => [
      id, draft.improvement === "safety_guideline" ? { ...draft, baselineResultId: "" } : draft,
    ])));
  }

  function updateDraft(b: Benchmark, update: (draft: Draft) => Draft) {
    setDrafts((current) => new Map(current).set(b.id, update(current.get(b.id) ?? selectBenchmark(DEFAULT_DRAFT, b))));
  }

  function toggleSet(b: Benchmark) {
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

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const { visibility } = model;
    if (submittingRef.current || !canSubmit || visibility === null) return;
    setSubmitFailure(null);

    const requests = allSets.filter((b) => selectedIds.has(b.id)).map((b) => ({
      benchmark: b,
      ...buildRequest({ ...(drafts.get(b.id) ?? selectBenchmark(DEFAULT_DRAFT, b)), ...model, visibility }, b),
    }));
    const unavailable = requests.find(({ benchmark }) => unavailableReason(benchmark) !== null);
    if (unavailable || requests.length !== selectedIds.size) {
      setErrors({ benchmark: unavailable ? `${unavailable.benchmark.name}은 현재 요청할 수 없습니다. 선택을 해제해 주세요.` : "평가 세트 목록이 변경되었습니다. 페이지를 새로 열고 다시 선택해 주세요." });
      return;
    }

    const invalid = requests.find(({ body }) => !body);
    setErrors(invalid?.errors ?? {});
    setSetErrorsById(new Map(requests.map(({ benchmark, errors: found }) => [benchmark.id, found])));
    if (invalid) {
      setModality(invalid.benchmark.modality === "image_text" ? "image_text" : "text");
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    const accepted = new Set<string>();
    let evaluationId = "";
    try {
      for (const { benchmark, body } of requests) {
        if (!body) continue;
        try {
          const status = await start.mutateAsync(body);
          accepted.add(benchmark.id);
          evaluationId = status.evaluation_id;
        } catch (error) {
          setSubmitFailure({ name: benchmark.name, error, accepted: accepted.size });
          setModality(benchmark.modality === "image_text" ? "image_text" : "text");
          return;
        }
      }
      navigate(requests.length === 1 ? `/history/${encodeURIComponent(evaluationId)}` : "/history");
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
        <section className="col">
          <h2 className="h2">1. 모델 API 연결</h2>
          <div className="col request-model-fields">
            <Field label="모델 이름" error={errors.modelName} required>
              <input required value={model.modelName} onChange={(e) => changeModelName(e.target.value)} placeholder="예: luxia4-27b" />
            </Field>
            <Field label="Chat Completions URL" error={errors.modelUrl} required>
              <input required value={model.modelUrl} onChange={(e) => setModelField("modelUrl", e.target.value)} placeholder="https://api.example.org/v1/chat/completions" />
            </Field>
            <Field label="API 키 (선택)">
              <input type="password" autoComplete="off" value={model.apiKey} onChange={(e) => setModelField("apiKey", e.target.value)} />
            </Field>
          </div>
        </section>

        <section className="col request-model-fields">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <h2 className="h2">2. 평가 세트{REQUIRED_MARK} <span className="small muted">· {selectedIds.size}개 선택됨</span></h2>
            <div className="row">
              <button type="button" className="pill" aria-pressed={modality === "text"} onClick={() => setModality("text")}>Text LLM</button>
              <button type="button" className="pill" aria-pressed={modality === "image_text"} onClick={() => setModality("image_text")}>Multimodal VLM</button>
            </div>
          </div>
          {benchmarks.isPending && <Loading />}
          {benchmarks.error && <ErrorBox error={benchmarks.error} title="평가 세트 목록을 불러오지 못했습니다" />}
          {sets.map((b) => (
            <div className="col" key={b.id}>
              <SetCard b={b} selected={selectedIds.has(b.id)} onSelect={() => toggleSet(b)} />
              {selectedIds.has(b.id) && (
                <SetOptions selected={b} draft={drafts.get(b.id) ?? selectBenchmark(DEFAULT_DRAFT, b)}
                  setDraft={(update) => updateDraft(b, update)} history={history.data ?? []} modelName={model.modelName}
                  errors={setErrorsById.get(b.id) ?? {}} />
              )}
            </div>
          ))}
          {errors.benchmark && <span className="small err-text">{errors.benchmark}</span>}
          {selectedIds.size === 0 && sets.length > 0 && <p className="note">평가 세트를 선택하면 해당 항목 아래에 설정이 표시됩니다.</p>}
        </section>

        <section className="col request-model-fields">
          <h2 className="h2">3. 공개 범위{REQUIRED_MARK}</h2>
          <div className="grid2">
            <Choice name="visibility" checked={model.visibility === "public"} onChange={() => setModelField("visibility", "public")} title="공개" description={VISIBILITY_INFO.public} />
            <Choice name="visibility" checked={model.visibility === "internal"} onChange={() => setModelField("visibility", "internal")} title="내부" description={VISIBILITY_INFO.internal} />
          </div>
          <div className="row">
            <button type="submit" className="btn" disabled={!canSubmit}>
              {submitting ? "요청 중…" : canSubmit ? `${selectedIds.size}건의 평가 세트로 Evaluation` : "평가 실행"}
            </button>
          </div>
        </section>
      </fieldset>
      {submitFailure && (
        <>
          <ErrorBox error={submitFailure.error} title={`${submitFailure.name} 평가를 시작하지 못했습니다`} />
          {submitFailure.accepted > 0 && <p className="note" role="status">평가 {submitFailure.accepted}건을 요청했습니다. 남은 세트를 다시 요청할 수 있습니다.</p>}
        </>
      )}
    </form>
  );
}
