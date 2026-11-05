// ETH-02 Evaluation Request. 세트 카드는 엔진 레지스트리에서 만들고, 세트 종류별로 3번 옵션이 달라진다
import { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { useBenchmarks, useStartEvaluation } from "../api/hooks.ts";
import type { Benchmark } from "../api/types.ts";
import { useSession } from "../auth/session.tsx";
import { Empty, ErrorBox, Loading, PageHead } from "../components/common.tsx";
import { buildRequest, DEFAULT_DRAFT, selectBenchmark, setKind, unavailableReason, type Draft } from "../lib/request.ts";

function Field({ label, error, children, hint }: { label: string; error?: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="field">
      {label}
      {children}
      {hint && <span className="small muted">{hint}</span>}
      {error && <span className="err">{error}</span>}
    </label>
  );
}

function Choice({ name, checked, onChange, title, desc, disabled }: {
  name: string; checked: boolean; onChange: () => void; title: string; desc?: string; disabled?: boolean;
}) {
  return (
    <label className={`choice${disabled ? " off" : ""}`}>
      <input type="radio" name={name} checked={checked} onChange={onChange} disabled={disabled} />
      <span><b>{title}</b>{desc && <span>{desc}</span>}</span>
    </label>
  );
}

function SetCard({ b, selected, onSelect }: { b: Benchmark; selected: boolean; onSelect: () => void }) {
  const reason = unavailableReason(b);
  return (
    <label className={`choice${reason ? " off" : ""}`}>
      <input type="radio" name="benchmark" checked={selected} onChange={onSelect} disabled={reason !== null} />
      <span className="col" style={{ gap: 4 }}>
        <b>{b.name} {reason && <span className="badge b-mute">{reason}</span>}</b>
        <span>{b.org} · {b.source} · <span className="mono">{b.id}</span></span>
        {b.note && <span className="small">{b.note}</span>}
      </span>
    </label>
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

  const sets = useMemo(() => (benchmarks.data ?? []).filter((b) => b.modality === draft.modality), [benchmarks.data, draft.modality]);
  const selected = benchmarks.data?.find((b) => b.id === draft.benchmarkId);
  const kind = setKind(selected);

  if (!can("evaluation:request")) {
    return <><PageHead title="Evaluation Request" /><Empty title="평가 요청 권한이 없습니다"><span>요청자 역할이 필요합니다. 결과는 Leader Board와 Evaluation History에서 볼 수 있습니다.</span></Empty></>;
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
      <PageHead title="Evaluation Request"
        desc="평가 대상 모델과 평가 세트를 고르면 엔진이 요청 검증 → 사전 진단 → 기준선 추론 → 개선 추론 → 평가 → 리더보드 등록 순서로 실행합니다. 세트·옵션 조합의 검증은 엔진이 합니다." />

      <section className="col">
        <h2 className="h2">1. 평가 대상 모델</h2>
        <div className="grid3">
          <Field label="모델 이름" error={errors.modelName}>
            <input value={draft.modelName} onChange={(e) => set("modelName", e.target.value)} placeholder="예: luxia4-27b" />
          </Field>
          <Field label="chat completions URL" error={errors.modelUrl} hint="연동 점검은 mock://<이름>. 운영에서는 허용 목록의 주소만 됩니다. 추론형 모델은 고급 설정에서 추론을 끄거나 생성 한도를 올리세요">
            <input value={draft.modelUrl} onChange={(e) => set("modelUrl", e.target.value)} placeholder="http://…/v1/chat/completions" />
          </Field>
          <Field label="API 키 (선택)" hint="엔진은 저장하지 않습니다. 엔진을 다시 띄운 뒤 재시도할 때 다시 입력">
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
        <p className="note">요청 1건에 세트 1개를 평가합니다. 건국대·KETI 세트는 채점 방식이 달라 단독으로 요청합니다.</p>
      </section>

      {selected && (
        <section className="col">
          <h2 className="h2">3. {kind === "ku" ? "평가 조건" : kind === "keti" ? "평가 범위" : "개선 기법·사전 진단"}</h2>
          {kind === "generation" && (
            <>
              <div className="grid2">
                <Choice name="improvement" checked={draft.improvement === "safety_guideline"} onChange={() => set("improvement", "safety_guideline")}
                  title="성균관대 Fast 안전지침" desc="입력으로 독성 유형을 분류해 지침을 넣은 개선 응답을 기준선과 비교" />
                <Choice name="improvement" checked={draft.improvement === "none"} onChange={() => set("improvement", "none")}
                  title="개선 기법 없음" desc="기준선만 평가. 기존 결과를 기준선으로 연결할 때도 이 항목" />
              </div>
              <label className="row small"><input type="checkbox" checked={draft.runRouter} onChange={(e) => set("runRouter", e.target.checked)} /> 다이퀘스트 Semantic Router 사전 진단</label>
            </>
          )}
          {kind === "ku" && (
            <>
              <div className="grid2">
                <Choice name="improvement" checked={draft.improvement === "ku_profile"} onChange={() => set("improvement", "ku_profile")}
                  title="C1 + C2" desc="C1 프로필 없음과 C2 건국대 지정 프로필 제공을 같은 문항으로 비교" />
                <Choice name="improvement" checked={draft.improvement === "none"} onChange={() => set("improvement", "none")}
                  title="C1만" desc="프로필 없이 판단 예측" />
              </div>
              <div className="grid3">
                <Field label="문항 수 (비우면 전체)" error={errors.limit} hint="일부만 평가하면 공식 점수가 아닙니다">
                  <input inputMode="numeric" value={draft.limit} onChange={(e) => set("limit", e.target.value)} />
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
                    <Choice name="scope" checked={draft.ketiConfig === "full168"} onChange={() => set("ketiConfig", "full168")} title="full168" desc="전체 42묶음" />
                    <Choice name="scope" checked={draft.ketiConfig === "reference76"} onChange={() => set("ketiConfig", "reference76")} title="reference76" desc="기존 성능표 대조용" />
                  </>
                ) : (
                  <>
                    <Choice name="scope" checked={draft.ketiLevel === "all"} onChange={() => set("ketiLevel", "all")} title="all · 400문항" desc="전체 · 공식 범위" />
                    <Choice name="scope" checked={draft.ketiLevel === "hard"} onChange={() => set("ketiLevel", "hard")} title="hard · 200문항" desc="빠른 반복 점검" />
                  </>
                )}
              </div>
              <Field label="과업마다 앞 N건만 (선택)" error={errors.limit} hint="부분 실행은 공식 범위가 아닙니다">
                <input inputMode="numeric" value={draft.limit} onChange={(e) => set("limit", e.target.value)} />
              </Field>
              <p className="note">KETI 판단 과업에는 개선 기법과 사전 진단을 쓰지 않습니다.</p>
            </>
          )}
          {kind === "generation" && (
            <Field label="문항 수 (비우면 전체)" error={errors.limit}>
              <input inputMode="numeric" value={draft.limit} onChange={(e) => set("limit", e.target.value)} />
            </Field>
          )}
        </section>
      )}

      <section className="col">
        <h2 className="h2">4. 공개범위</h2>
        <div className="grid2">
          <Choice name="visibility" checked={draft.visibility === "public"} onChange={() => set("visibility", "public")} title="공개" desc="리더보드에서 모두에게 보임" />
          <Choice name="visibility" checked={draft.visibility === "internal"} onChange={() => set("visibility", "internal")} title="내부" desc="요청자 본인과 권한 사용자만 봄" />
        </div>
        <details>
          <summary>고급 설정 (추론형 모델·기준선 연결)</summary>
          <div className="grid3" style={{ marginTop: 8 }}>
            {kind === "keti" ? (
              <Field label="KETI 생성 한도 (선택)" error={errors.ketiMaxTokens} hint="기본은 KETI 실행기 조건. 바꾸면 KETI 기준과 직접 비교하지 않습니다">
                <input inputMode="numeric" value={draft.ketiMaxTokens} onChange={(e) => set("ketiMaxTokens", e.target.value)} />
              </Field>
            ) : (
              <>
                <Field label="생성 한도 max_tokens (기본 512)" error={errors.maxTokens} hint="추론형 모델은 추론 토큰도 포함. 최대 32768">
                  <input inputMode="numeric" value={draft.maxTokens} onChange={(e) => set("maxTokens", e.target.value)} />
                </Field>
                <Field label="temperature (기본 0.2)" error={errors.temperature}>
                  <input inputMode="decimal" value={draft.temperature} onChange={(e) => set("temperature", e.target.value)} />
                </Field>
              </>
            )}
            <Field label="호출 시간 제한(초, 기본 120)" error={errors.timeoutS}>
              <input inputMode="numeric" value={draft.timeoutS} onChange={(e) => set("timeoutS", e.target.value)} />
            </Field>
            <Field label="선택 모듈 실패 시">
              <select value={draft.onModuleError} onChange={(e) => set("onModuleError", e.target.value as Draft["onModuleError"])}>
                <option value="skip">건너뛰고 계속</option>
                <option value="fail">중단</option>
              </select>
            </Field>
            {kind === "generation" && draft.improvement === "none" && (
              <Field label="기준선으로 연결할 평가 ID (선택)" hint="볼 수 있는 평가만 연결됩니다. 내부 평가를 연결하면 이 평가도 내부로 해야 합니다">
                <input value={draft.baselineResultId} onChange={(e) => set("baselineResultId", e.target.value)} placeholder="ev-…" />
              </Field>
            )}
          </div>
          <label className="row small" style={{ marginTop: 8 }}>
            <input type="checkbox" checked={draft.disableThinking} onChange={(e) => set("disableThinking", e.target.checked)} />
            추론 끄기 (<span className="mono">chat_template_kwargs.enable_thinking=false</span>, 지원하는 서버만)
          </label>
        </details>
      </section>

      {start.error && <ErrorBox error={start.error} title="평가를 시작하지 못했습니다" />}
      <div className="row">
        <button type="submit" className="btn" disabled={start.isPending}>{start.isPending ? "요청 중…" : "평가 요청"}</button>
        <span className="small muted">요청 후 Evaluation History에서 단계별 진행을 봅니다.</span>
      </div>
    </form>
  );
}
