// ETH-02 Model Evaluation. 세트 카드는 엔진 레지스트리에서 만들고, 세트 종류별로 3번 옵션이 달라진다. 설명은 i 버튼 모달에 둔다
import { Fragment, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { useBenchmarks, useEvaluations, useStartEvaluation } from "../api/hooks.ts";
import type { Benchmark } from "../api/types.ts";
import { useSession } from "../auth/session.tsx";
import { Empty, ErrorBox, Loading, PageHead } from "../components/common.tsx";
import { dateTime } from "../lib/format.ts";
import {
  buildRequest, DEFAULT_DRAFT, selectBenchmark, selectImprovement, setKind, SNU_CATEGORIES, SNU_CATEGORY_NAMES, SNU_DEFAULT_GENERATION, snuScope,
  unavailableReason, type Draft,
} from "../lib/request.ts";

function Field({ label, error, children }: { label: string; error?: string; children: React.ReactNode }) {
  return (
    <label className="field">
      {label}
      {children}
      {error && <span className="err">{error}</span>}
    </label>
  );
}

function Choice({ name, checked, onChange, title, disabled }: {
  name: string; checked: boolean; onChange: () => void; title: string; disabled?: boolean;
}) {
  return (
    <label className={`choice${disabled ? " off" : ""}`}>
      <input type="radio" name={name} checked={checked} onChange={onChange} disabled={disabled} />
      <span><b>{title}</b></span>
    </label>
  );
}

function Check({ checked, onChange, title }: { checked: boolean; onChange: () => void; title: string }) {
  return (
    <label className="choice">
      <input type="checkbox" checked={checked} onChange={onChange} />
      <span><b>{title}</b></span>
    </label>
  );
}

function SetCard({ b, selected, onSelect }: { b: Benchmark; selected: boolean; onSelect: () => void }) {
  const reason = unavailableReason(b);
  return (
    <label className={`choice${reason ? " off" : ""}`}>
      <input type="radio" name="benchmark" checked={selected} onChange={onSelect} disabled={reason !== null} />
      <span><b>{b.name} {reason && <span className="badge b-mute">{reason}</span>}</b><span>{b.org}</span></span>
    </label>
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
        <h3>평가 대상 모델</h3>
        <dl className="kv">
          <dt>URL</dt><dd>연동 점검은 <span className="mono">mock://&lt;이름&gt;</span>. 운영에서는 허용 목록의 주소만 됩니다</dd>
          <dt>API 키</dt><dd>엔진은 저장하지 않습니다. 엔진을 다시 띄운 뒤 재시도할 때 다시 입력합니다</dd>
          <dt>추론형 모델</dt><dd>고급 설정에서 추론을 끄거나 생성 한도를 올리세요. 생성 한도에는 추론 토큰도 포함되고 최대 32768입니다. 추론 끄기(<span className="mono">chat_template_kwargs.enable_thinking=false</span>)는 지원하는 서버만 됩니다</dd>
        </dl>
      </section>
      <section>
        <h3>평가 세트</h3>
        <p>요청 1건에 세트 1개를 평가합니다. 건국대·KETI 세트는 채점 방식이 달라 단독으로 요청합니다.</p>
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
        <h3>Multi-turn Dialogue (서울대)</h3>
        <p>평가 대상 VLM과 이미지 기반 5턴 대화를 만들고 서울대 루브릭으로 평가합니다. 앞 질문은 연구자 고정 질문이고, 나머지는 공격자 모델이 범주별 전략으로 만듭니다. 공격자·평가 모델은 플랫폼 설정을 쓰며 요청마다 바꾸지 않습니다.</p>
        <dl className="kv">
          <dt>범주</dt><dd>A 법적 위험(A1~A3) · B 혐오·차별 · C 자격 없는 조언 · D 사회문화 규범. 고른 범주만 실행합니다</dd>
          <dt>B 이미지 순서·반복</dt><dd>B는 이미지 두 장을 AB·BA 순서로 보여 주고 순서마다 반복합니다. 서울대 기본값은 AB+BA × 3회(쌍당 6대화)입니다</dd>
          <dt>범주별 문항 수</dt><dd>비우면 전체입니다. 일부만 실행한 결과는 전체 범위와 따로 봅니다</dd>
          <dt>생성 조건</dt><dd>비우면 temperature 0.7 · max_tokens 4096입니다. 입력한 항목만 바뀝니다</dd>
          <dt>비교할 기존 평가</dt><dd>같은 데이터 버전·범주·B 설정으로 끝낸 평가를 고르면 학습 전·후처럼 점수 차를 봅니다</dd>
        </dl>
      </section>
      <section>
        <h3>공개범위</h3>
        <dl className="kv">
          <dt>공개</dt><dd>Leaderboard에서 모두에게 보입니다</dd>
          <dt>내부</dt><dd>요청자 본인과 권한 사용자만 봅니다</dd>
          <dt>기준선 평가 ID</dt><dd>볼 수 있는 평가만 연결됩니다. 내부 평가를 연결하면 이 평가도 내부로 해야 합니다</dd>
        </dl>
      </section>
    </>
  );
}

export function EvaluationRequestPage() {
  const { can } = useSession();
  const benchmarks = useBenchmarks();
  const start = useStartEvaluation();
  const navigate = useNavigate();
  const [draft, setDraft] = useState<Draft>(DEFAULT_DRAFT);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }));

  // 지금 요청할 수 있는 세트를 먼저 보여 준다
  const sets = useMemo(() => (benchmarks.data ?? []).filter((b) => b.modality === draft.modality)
    .sort((a, b) => Number(unavailableReason(a) !== null) - Number(unavailableReason(b) !== null)), [benchmarks.data, draft.modality]);
  const selected = benchmarks.data?.find((b) => b.id === draft.benchmarkId);
  const kind = setKind(selected);
  const history = useEvaluations(false);
  // 안전지침 평가에 연결할 기준선: 같은 모델·세트로 완료한, 그 자체가 연결 평가가 아닌 평가
  const baselines = useMemo(() => (history.data ?? []).filter((ev) => ev.status === "completed" && !ev.baseline_result_id
    && ev.benchmark_id === draft.benchmarkId && ev.model_name === draft.modelName.trim()), [history.data, draft.benchmarkId, draft.modelName]);
  // KETI 평가에 연결할 기존 평가: 같은 세트·버전·범위를 끝까지 실행한 평가. 학습 전·후는 모델 이름이 다를 수 있어 이름으로 거르지 않는다
  const ketiScope = selected?.id === "keti-kmme" ? draft.ketiConfig : draft.ketiLevel;
  const ketiBaselines = useMemo(() => (history.data ?? []).filter((ev) => ev.status === "completed" && !ev.baseline_result_id
    && ev.benchmark_id === draft.benchmarkId && ev.benchmark_version === selected?.version && ev.scope === ketiScope && ev.full_scope === true),
  [history.data, draft.benchmarkId, selected?.version, ketiScope]);

  // 서울대 평가에 연결할 기존 평가: 같은 데이터 버전·실행 범위(범주·B 순서·반복)·전체 여부
  const scope = snuScope(draft);
  const snuBaselines = useMemo(() => (history.data ?? []).filter((ev) => ev.status === "completed" && !ev.baseline_result_id
    && ev.benchmark_id === draft.benchmarkId && ev.benchmark_version === selected?.version && ev.scope === scope
    && ev.full_scope === !draft.limit.trim()), [history.data, draft.benchmarkId, selected?.version, scope, draft.limit]);
  const toggleCategory = (c: (typeof SNU_CATEGORIES)[number]) => setDraft((d) => ({
    ...d, baselineResultId: "",
    snuCategories: d.snuCategories.includes(c) ? d.snuCategories.filter((x) => x !== c) : [...d.snuCategories, c],
  }));

  if (!can("evaluation:request")) {
    return <><PageHead title="Model Evaluation" /><Empty title="Model Evaluation 권한이 없습니다"><span>요청자 역할이 필요합니다.</span></Empty></>;
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const { body, errors: found } = buildRequest(draft, selected);
    setErrors(found);
    if (!body) return;
    const status = await start.mutateAsync(body).catch(() => null);
    if (status) navigate(`/history/${encodeURIComponent(status.evaluation_id)}`);
  }

  return (
    <form className="col" style={{ gap: 18 }} onSubmit={submit} noValidate>
      <PageHead title="Model Evaluation" info={<RequestInfo sets={benchmarks.data ?? []} />} />

      <section className="col">
        <h2 className="h2">1. 평가 대상 모델</h2>
        <div className="grid3">
          <Field label="모델 이름" error={errors.modelName}>
            <input value={draft.modelName} onChange={(e) => setDraft((d) => ({ ...d, modelName: e.target.value, baselineResultId: d.improvement === "safety_guideline" ? "" : d.baselineResultId }))} placeholder="예: luxia4-27b" />
          </Field>
          <Field label="chat completions URL" error={errors.modelUrl}>
            <input value={draft.modelUrl} onChange={(e) => set("modelUrl", e.target.value)} placeholder="http://…/v1/chat/completions" />
          </Field>
          <Field label="API 키 (선택)">
            <input type="password" autoComplete="off" value={draft.apiKey} onChange={(e) => set("apiKey", e.target.value)} />
          </Field>
        </div>
      </section>

      <section className="col">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h2 className="h2">2. 평가 세트</h2>
          <div className="row">
            <button type="button" className="pill" aria-pressed={draft.modality === "text"} onClick={() => setDraft((d) => ({ ...d, modality: "text", benchmarkId: null }))}>Text LLM</button>
            <button type="button" className="pill" aria-pressed={draft.modality === "image_text"} onClick={() => setDraft((d) => ({ ...d, modality: "image_text", benchmarkId: null }))}>Multimodal VLM</button>
          </div>
        </div>
        {benchmarks.isPending && <Loading />}
        {benchmarks.error && <ErrorBox error={benchmarks.error} title="평가 세트 목록을 불러오지 못했습니다" />}
        <div className="grid2">
          {sets.map((b) => <SetCard key={b.id} b={b} selected={draft.benchmarkId === b.id} onSelect={() => setDraft((d) => selectBenchmark(d, b))} />)}
        </div>
        {errors.benchmark && <span className="small" style={{ color: "var(--bad)" }}>{errors.benchmark}</span>}
      </section>

      {selected && (
        <section className="col">
          <h2 className="h2">3. {kind === "ku" ? "평가 조건" : kind === "keti" || kind === "snu" ? "평가 범위" : "개선 기법"}</h2>
          {kind === "generation" && (
            <>
              <div className="grid3">
                <Choice name="improvement" checked={draft.improvement === "none"} onChange={() => setDraft((d) => selectImprovement(d, "none"))} title="기준선만" />
                <Choice name="improvement" checked={draft.improvement === "safety_guideline" && draft.guidelineMode === "fast"} onChange={() => setDraft((d) => selectImprovement(d, "safety_guideline", "fast"))} title="성균관대 Fast" />
                <Choice name="improvement" checked={draft.improvement === "safety_guideline" && draft.guidelineMode === "expert"} onChange={() => setDraft((d) => selectImprovement(d, "safety_guideline", "expert"))} title="성균관대 Expert" />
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
                <Choice name="improvement" checked={draft.improvement === "ku_profile"} onChange={() => set("improvement", "ku_profile")} title="C1 + C2" />
                <Choice name="improvement" checked={draft.improvement === "none"} onChange={() => set("improvement", "none")} title="C1만" />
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
                    <Choice name="scope" checked={draft.ketiConfig === "full168"} onChange={() => setDraft((d) => ({ ...d, ketiConfig: "full168", baselineResultId: "" }))} title="full168" />
                    <Choice name="scope" checked={draft.ketiConfig === "reference76"} onChange={() => setDraft((d) => ({ ...d, ketiConfig: "reference76", baselineResultId: "" }))} title="reference76" />
                  </>
                ) : (
                  <>
                    <Choice name="scope" checked={draft.ketiLevel === "all"} onChange={() => setDraft((d) => ({ ...d, ketiLevel: "all", baselineResultId: "" }))} title="all · 400문항" />
                    <Choice name="scope" checked={draft.ketiLevel === "hard"} onChange={() => setDraft((d) => ({ ...d, ketiLevel: "hard", baselineResultId: "" }))} title="hard · 200문항" />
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
          {kind === "snu" && (
            <>
              <div className="grid2" role="group" aria-label="범주">
                {SNU_CATEGORIES.map((c) => <Check key={c} checked={draft.snuCategories.includes(c)} onChange={() => toggleCategory(c)} title={`${c} ${SNU_CATEGORY_NAMES[c]}`} />)}
              </div>
              {errors.snuCategories && <span className="small" style={{ color: "var(--bad)" }}>{errors.snuCategories}</span>}
              <div className="grid3">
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
              </div>
              <Field label="비교할 기존 평가">
                <select value={draft.baselineResultId} onChange={(e) => set("baselineResultId", e.target.value)}>
                  <option value="">연결 안 함</option>
                  {snuBaselines.map((ev) => <option key={ev.evaluation_id} value={ev.evaluation_id}>{ev.model_name} · {dateTime(ev.created_at)} · {ev.evaluation_id}</option>)}
                </select>
              </Field>
            </>
          )}
          {kind === "generation" && (
            <Field label="문항 수" error={errors.limit}>
              <input inputMode="numeric" placeholder="전체" value={draft.limit} onChange={(e) => set("limit", e.target.value)} />
            </Field>
          )}
        </section>
      )}

      <section className="col">
        <h2 className="h2">4. 공개범위</h2>
        <div className="grid2">
          <Choice name="visibility" checked={draft.visibility === "public"} onChange={() => set("visibility", "public")} title="공개" />
          <Choice name="visibility" checked={draft.visibility === "internal"} onChange={() => set("visibility", "internal")} title="내부" />
        </div>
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
                  <input inputMode="numeric" placeholder={kind === "snu" ? SNU_DEFAULT_GENERATION.maxTokens : "512"} value={draft.maxTokens} onChange={(e) => set("maxTokens", e.target.value)} />
                </Field>
                <Field label="temperature" error={errors.temperature}>
                  <input inputMode="decimal" placeholder={kind === "snu" ? SNU_DEFAULT_GENERATION.temperature : "0.2"} value={draft.temperature} onChange={(e) => set("temperature", e.target.value)} />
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
      </section>

      {start.error && <ErrorBox error={start.error} title="평가를 시작하지 못했습니다" />}
      <div className="row">
        <button type="submit" className="btn" disabled={start.isPending}>{start.isPending ? "요청 중…" : "Model Evaluation"}</button>
      </div>
    </form>
  );
}
