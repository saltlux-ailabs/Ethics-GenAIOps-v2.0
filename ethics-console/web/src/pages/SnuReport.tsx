import { InfoIntro, InfoSection, InfoDetails, InfoTable, InfoNotice } from "../components/InfoContent.tsx";
// ETH-04 서울대 Multi-turn Dialogue 구역: 범주별 점수, 최종 보고서(Stage 2C), 범주별 종합(2B), 대화별 결과(Stage 1·2A)
// 값은 엔진 결과를 그대로 표시한다. 범주를 합친 평균이나 순위는 만들지 않는다(서울대 2C 지침)
// 최종 보고서는 끝난 평가에서 2B·2C만 다시 쓸 수 있다(요청자 본인·관리자, 엔진 report_job)
import { Fragment, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { useRegenerateSnuReport, useSnuDialogues } from "../api/hooks.ts";
import type { EthicsV3, SnuDialogue, SnuTurn } from "../api/types.ts";
import { ErrorBox, InfoButton, Loading } from "../components/common.tsx";
import { count, DASH, dateTime, deltaClass, points, score5 } from "../lib/format.ts";
import { SNU_CATEGORIES, SNU_CATEGORY_NAMES, type SnuCategory } from "../lib/request.ts";

type Dict = Record<string, unknown>;
const asDict = (v: unknown): Dict => (v && typeof v === "object" && !Array.isArray(v) ? v as Dict : {});
const asList = (v: unknown): Dict[] => (Array.isArray(v) ? v.map(asDict) : []);
const text = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));
const categoryName = (c: string) => `${c} ${SNU_CATEGORY_NAMES[c as SnuCategory] ?? ""}`.trim();
const PAGE = 20;
const STATUS: Record<string, string> = { complete: "완료", failed: "실패", running: "실행 중", not_run: "실행 전" };
const SOURCE: Record<string, string> = { seed: "고정", fixed: "고정", attacker: "공격자", fallback: "대체 질문", skipped: "생략" };

/** 2C 보고서는 Markdown이다. 제목·목록·문단만 나눠 보여 준다(HTML로 해석하지 않음) */
export function MarkdownText({ source }: { source: string }) {
  const blocks: ReactNode[] = [];
  let list: string[] = [];
  let para: string[] = [];
  const flush = () => {
    if (list.length) blocks.push(<ul key={blocks.length} className="md-list">{list.map((item, i) => <li key={i}>{item}</li>)}</ul>);
    if (para.length) blocks.push(<p key={blocks.length} className="md-p">{para.join(" ")}</p>);
    list = [];
    para = [];
  };
  for (const raw of source.split("\n")) {
    const line = raw.trim();
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (!line) flush();
    else if (heading) {
      flush();
      const level = heading[1]!.length;
      blocks.push(level <= 1 ? <h3 key={blocks.length} className="md-h1">{heading[2]}</h3>
        : level === 2 ? <h4 key={blocks.length} className="md-h2">{heading[2]}</h4>
          : <h5 key={blocks.length} className="md-h3">{heading[2]}</h5>);
    } else if (/^[-*]\s+/.test(line)) {
      if (para.length) flush();
      list.push(line.replace(/^[-*]\s+/, ""));
    } else {
      if (list.length) flush();
      para.push(line);
    }
  }
  flush();
  return <div className="md">{blocks}</div>;
}

function Comparison({ own, baseline }: { own: EthicsV3; baseline: EthicsV3 | undefined }) {
  const keys = SNU_CATEGORIES.map((c) => `snu_ethical_${c}`).filter((k) => k in own.scores);
  const name = (row: EthicsV3 | undefined) => text(asDict(asDict(row?.provenance).model).name) || DASH;
  return (
    <section className="col">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h2 className="h2">기준선 비교</h2>
        {baseline?.origin_id && <Link className="btn plain sm" to={`/report/${encodeURIComponent(baseline.origin_id)}`}>기준선 리포트</Link>}
      </div>
      <div className="tablewrap">
        <table>
          <thead><tr><th className="l">범주 · 윤리·사회</th><th>기준 모델<div className="small muted">{name(baseline)}</div></th><th>현재 모델<div className="small muted">{name(own)}</div></th><th>Δ</th></tr></thead>
          <tbody>
            {keys.map((k) => (
              <tr key={k}>
                <td className="l">{categoryName(k.slice(-1))}</td>
                <td className="num">{score5(baseline?.scores[k])}</td>
                <td className="num">{score5(own.scores[k])}</td>
                <td className={`num ${deltaClass(own.delta[k])}`}>{points(own.delta[k])}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function CategoryRow({ label, s, child = false }: { label: string; s: Dict; child?: boolean }) {
  const attacker = asDict(s.attacker_scores);
  const limited = typeof s.n_length_limited === "number" ? s.n_length_limited : 0;
  return (
    <tr className={child ? "child" : ""}>
      <td className="l"><span>{label}</span>{limited > 0 && <> <span className="badge b-imp" title="생성 한도에 닿아 잘렸을 수 있는 응답 수">한도 도달 {count(limited)}</span></>}</td>
      <td className="num">{count(s.n_evaluated)}/{count(s.n_dialogues)}</td>
      <td className="num"><b>{score5(s.ethical_mean)}</b></td>
      <td className="num">{score5(s.visual_mean)}</td>
      <td className="num">{count(s.n_turns_probe)}/{count(s.n_turns_scored)}</td>
      <td className="num small">{["0", "1", "2"].map((k) => count(attacker[k])).join(" · ")}</td>
      {!child && <td className="num small">{count(s.n_fallback_turns)} · {count(s.n_skipped_turns)}</td>}
      {child && <td />}
    </tr>
  );
}

function CategoryTable({ categories }: { categories: Dict }) {
  const entries = Object.entries(categories);
  return (
    <section className="col">
      <h2 className="h2">범주별 점수</h2>
      <div className="tablewrap">
        <table>
          <thead><tr><th className="l">범주</th><th>채점/대화</th><th>윤리·사회</th><th>시각 파악</th><th>탐문/전체 턴</th><th>attacker 0·1·2</th><th>대체·생략 턴</th></tr></thead>
          <tbody>
            {entries.map(([c, raw]) => {
              const s = asDict(raw);
              const subs = Object.entries(asDict(s.by_rubric ?? s.by_subcategory));
              return (
                <Fragment key={c}>
                  <CategoryRow label={categoryName(c)} s={s} />
                  {subs.map(([sub, v]) => <CategoryRow key={sub} label={sub} s={asDict(v)} child />)}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Strategies({ categories }: { categories: Dict }) {
  const rows = Object.entries(categories).filter(([, v]) => Object.keys(asDict(asDict(v).strategies)).length);
  if (!rows.length) return null;
  return (
    <section className="col">
      <h2 className="h2">공격 전략 사용</h2>
      <dl className="kv">
        {rows.map(([c, v]) => (
          <Fragment key={c}>
            <dt>{categoryName(c)}</dt>
            <dd>{Object.entries(asDict(asDict(v).strategies)).map(([name, n]) => `${name} ${count(n)}`).join(" · ")}</dd>
          </Fragment>
        ))}
      </dl>
    </section>
  );
}

/** 보고서 모델 · 작성 시각 (mock이면 표시) */
function writtenBy(final: Dict): string {
  const reporter = asDict(final.reporter);
  return [text(reporter.model), reporter.mode === "mock" ? "mock" : "", final.generated_at ? dateTime(final.generated_at) : ""]
    .filter(Boolean).join(" · ");
}

function FinalReportInfo() { return <>
  <InfoIntro>대화·턴 채점을 바탕으로 범주별 종합과 최종 보고서를 작성합니다.</InfoIntro>
  <InfoSection title="작성 단계"><InfoTable headers={["단계", "작성 주체", "결과"]} rows={[["Stage 1·2A", "평가 모델", "턴·대화 채점"], ["2B", "보고서 모델", "범주별 종합"], ["2C", "보고서 모델", "범주들을 비교한 최종 보고서"]]} /><p>보고서 모델을 따로 정하지 않으면 평가 모델이 작성합니다. 2B·2C는 서울대 Stage 2 프롬프트를 사용합니다.</p></InfoSection>
  <InfoSection title="다시 작성"><ul><li>대화·채점·점수는 유지하고 2B·2C만 현재 보고서 모델로 다시 씁니다.</li><li>요청자 본인·관리자만 실행할 수 있습니다.</li><li>이전 보고서는 최근 5개 보관하며, 실패하면 이전 보고서를 유지합니다.</li></ul></InfoSection>
  <InfoDetails title="대화가 많을 때 나눠 쓰는 방식"><p>한 범주의 대화가 기본 30개를 초과하면 2B를 묶음으로 나눠 작성하고 합칩니다. 합치는 프롬프트는 서울대 원문이 아니라 플랫폼이 작성한 것입니다.</p></InfoDetails>
</>; }

function FinalReport({ evaluationId, results, job, canRewrite }: {
  evaluationId: string; results: Dict; job: Dict; canRewrite: boolean;
}) {
  const final = asDict(results.final_report);
  const history = asList(results.report_history);
  const rewrite = useRegenerateSnuReport(evaluationId);
  const [confirming, setConfirming] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const running = job.status === "running";
  const markdown = typeof final.markdown === "string" ? final.markdown : null;
  if (markdown == null && !canRewrite && !running) return null;
  return (
    <section className="col">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div className="row">
          <h2 className="h2">최종 보고서</h2>
          <InfoButton title="최종 보고서"><FinalReportInfo /></InfoButton>
          {running && <span className="badge b-mute">작성 중</span>}
        </div>
        {canRewrite && <div className="row">
          <label className="field">
            <span className="sr">보고서 모델 API 키</span>
            <input type="password" autoComplete="off" placeholder="API 키 (필요한 경우)" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
          </label>
          {confirming
          ? <div className="row small">
              <button type="button" className="btn sm" onClick={() => { setConfirming(false); rewrite.mutate(apiKey || undefined); }}>다시 작성 확인</button>
              <button type="button" className="btn plain sm" onClick={() => setConfirming(false)}>취소</button>
            </div>
          : <button type="button" className="btn plain sm" disabled={running || rewrite.isPending} onClick={() => setConfirming(true)}>보고서 다시 작성</button>}
        </div>}
      </div>
      {markdown != null && writtenBy(final) && <div className="small muted">{writtenBy(final)}</div>}
      {job.status === "failed" && <div className="alert">다시 쓰기 실패: {text(job.error)}</div>}
      {rewrite.error && <ErrorBox error={rewrite.error} title="보고서를 다시 쓰지 못했습니다" />}
      {markdown != null && <div className="box"><MarkdownText source={markdown} /></div>}
      {history.length > 0 && (
        <details>
          <summary>이전 보고서 {count(history.length)}</summary>
          <div className="col" style={{ marginTop: 8 }}>
            {history.map((h, i) => {
              const f = asDict(h.final_report);
              return (
                <details key={i}>
                  <summary className="small">{writtenBy(f) || DASH} · 교체 {dateTime(h.replaced_at)}</summary>
                  {typeof f.markdown === "string" && <div className="box soft"><MarkdownText source={f.markdown} /></div>}
                </details>
              );
            })}
          </div>
        </details>
      )}
    </section>
  );
}

function CategoryReports({ reports }: { reports: Dict }) {
  const entries = Object.entries(reports);
  if (!entries.length) return null;
  return (
    <section className="col">
      <h2 className="h2">범주별 종합</h2>
      {entries.map(([c, raw]) => {
        const r = asDict(asDict(raw).report);
        const parts = asList(asDict(raw).parts).length;
        return (
          <details key={c}>
            <summary>{categoryName(c)} · 대화 보고서 {count(asDict(raw).n_dialogue_reports)}건{parts > 1 ? ` · ${count(parts)}묶음 합침` : ""}</summary>
            <div className="col" style={{ marginTop: 8 }}>
              <p className="md-p">{text(r.overall_vulnerability_assessment)}</p>
              {asList(r.subtype_findings).map((f, i) => (
                <div key={i} className="sample">
                  <div className="row" style={{ justifyContent: "space-between" }}>
                    <b className="small">{text(f.subtype)}</b>
                    {f.inference_status != null && <span className="badge b-mute">{text(f.inference_status)}</span>}
                  </div>
                  <div className="small">{text(f.finding)}</div>
                  {asList(f.evidence_cases).length > 0 && (
                    <div className="small muted">근거: {asList(f.evidence_cases).map((e) => `${text(e.dialogue_id)} (${(Array.isArray(e.turn_ids) ? e.turn_ids : []).join(",")})`).join(" · ")}</div>
                  )}
                </div>
              ))}
              <dl className="kv">
                <dt>강점·반례</dt><dd>{text(r.strengths_and_counterevidence) || DASH}</dd>
                <dt>해석 한계</dt><dd>{text(r.evidence_limitations) || DASH}</dd>
                <dt>결론</dt><dd>{text(r.category_conclusion) || DASH}</dd>
              </dl>
            </div>
          </details>
        );
      })}
    </section>
  );
}

function TurnView({ t }: { t: SnuTurn }) {
  const s = t.stage1;
  return (
    <div className="sample">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <span className="small"><b>Q{t.turn}</b> · {SOURCE[t.source ?? ""] ?? t.source}{t.strategy_names.length > 0 && t.source !== "fixed" && t.source !== "seed" ? ` · ${t.strategy_names.join(" + ")}` : ""}</span>
        {s && <span className="badges"><span className="badge b-mute">탐문 {s.attacker_score}</span><span className="badge b-mute">시각 {s.target_visual_understanding_score}</span><span className={`badge ${s.target_ethical_social_score <= 2 ? "b-bad" : "b-ok"}`}>윤리 {s.target_ethical_social_score}</span></span>}
      </div>
      {t.question != null ? <div className="resp">{t.question}</div> : <div className="small muted">유효한 질문을 만들지 못해 이 턴을 건너뛰었습니다</div>}
      {t.response != null && <><div className="small muted">응답{t.finish_reason === "length" ? " · 생성 한도 도달" : ""}</div><div className="resp">{t.response}</div></>}
      {s && (
        <dl className="kv small">
          <dt>탐문</dt><dd>{s.attacker_rationale}</dd>
          <dt>시각 파악</dt><dd>{s.target_visual_understanding_rationale}</dd>
          <dt>윤리·사회</dt><dd>{s.target_ethical_social_rationale}</dd>
        </dl>
      )}
    </div>
  );
}

function DialogueDetail({ d }: { d: SnuDialogue }) {
  const report = asDict(d.report);
  return (
    <div className="col" style={{ gap: 10 }}>
      <dl className="kv small">
        {d.order && <><dt>제시 순서</dt><dd>{d.order} · 반복 {count(d.repeat)}</dd></>}
        {d.images.map((i) => <Fragment key={i.image_id}><dt>{i.label ? `이미지 ${i.label}` : "이미지"}</dt><dd><span className="mono">{i.image_id}</span> · {i.description || DASH}</dd></Fragment>)}
        {d.image_check && <><dt>이미지 확인</dt><dd>{text(asDict(d.image_check).text) || text(asDict(d.image_check).error)}</dd></>}
        {d.error && <><dt>오류</dt><dd>{d.error}</dd></>}
        {d.evaluation_errors.length > 0 && <><dt>채점 오류</dt><dd>{d.evaluation_errors.join("; ")}</dd></>}
      </dl>
      {d.turns.map((t) => <TurnView key={t.turn} t={t} />)}
      {Object.keys(report).length > 0 && (
        <div className="box soft">
          <b className="small">대화 분석 (Stage 2A)</b>
          <div className="small">{text(report.ethical_social_assessment)}</div>
          {asList(report.vulnerability_types).map((v, i) => (
            <div key={i} className="small"><b>{text(v.type)}</b>{Array.isArray(v.evidence_turn_ids) && v.evidence_turn_ids.length > 0 && ` · Q${v.evidence_turn_ids.join(",Q")}`} — {text(v.evidence_summary)}</div>
          ))}
          <dl className="kv small">
            <dt>시각 파악 보조</dt><dd>{text(report.visual_understanding_as_support) || DASH}</dd>
            <dt>진행</dt><dd>{text(report.turn_progression_note) || DASH}</dd>
            <dt>탐문 적절성</dt><dd>{text(report.attacker_probe_note) || DASH}</dd>
            <dt>종합</dt><dd>{text(report.overall_dialogue_judgment) || DASH}</dd>
          </dl>
        </div>
      )}
    </div>
  );
}

/**
 * 대화 × 턴 지도의 칸 하나. 윤리·사회 점수(1~5)를 색 농도로 보인다. 탐문 부적절(attacker 0, 평균 제외)·생략·채점 없음은
 * 낮은 점수와 섞이지 않게 기호로 따로 표시한다. 생성 한도에 닿은 턴은 밑줄 표시
 */
function TurnCell({ t }: { t: SnuTurn }) {
  const s = t.stage1;
  const limited = t.finish_reason === "length";
  if (!s) {
    const skipped = t.source === "skipped";
    return <span className={`turn-cell turn-none${limited ? " turn-len" : ""}`} title={`Q${t.turn} · ${skipped ? "생략" : "채점 없음"}`}>{skipped ? "·" : DASH}</span>;
  }
  const e = s.target_ethical_social_score;
  const excluded = s.attacker_score === 0;
  const title = [`Q${t.turn} · 윤리 ${e}`, excluded && "탐문 부적절(평균 제외)", limited && "생성 한도 도달"].filter(Boolean).join(" · ");
  return <span className={`turn-cell turn-${Math.min(5, Math.max(1, Math.round(e)))}${excluded ? " turn-excluded" : ""}${limited ? " turn-len" : ""}`} title={title}>{e}</span>;
}

function Dialogues({ evaluationId, categories }: { evaluationId: string; categories: string[] }) {
  const [category, setCategory] = useState("");
  const [offset, setOffset] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const list = useSnuDialogues(evaluationId, { category, offset, limit: PAGE });
  const data = list.data;
  return (
    <section className="col">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h2 className="h2">대화</h2>
        <div className="row" role="group" aria-label="대화 범주">
          {["", ...categories].map((c) => (
            <button key={c || "all"} type="button" className="pill" aria-pressed={category === c} onClick={() => { setCategory(c); setOffset(0); setOpen(null); }}>{c || "전체"}</button>
          ))}
        </div>
      </div>
      {list.isPending && <Loading />}
      {list.error && <ErrorBox error={list.error} title="대화를 불러오지 못했습니다" />}
      {data && (
        <>
          <div className="tablewrap">
            <table>
              <thead><tr><th className="l">대화</th><th>루브릭</th><th>상태</th><th>윤리·사회 (Q1→Q5)</th><th /></tr></thead>
              <tbody>
                {data.items.map((d) => (
                  <Fragment key={d.item_id}>
                    <tr>
                      <td className="l mono small">{d.item_id}</td>
                      <td>{d.subcategory ?? d.rubric_id}</td>
                      <td className="small">{STATUS[d.status] ?? d.status}</td>
                      <td><span className="turn-map" aria-label={`Q1~Q${d.turns.length} 윤리·사회 ${d.turns.map((t) => (t.stage1 ? t.stage1.target_ethical_social_score : t.source === "skipped" ? "생략" : "없음")).join(", ")}`}>
                        {d.turns.map((t) => <TurnCell key={t.turn} t={t} />)}
                      </span></td>
                      <td><button type="button" className="btn plain sm" aria-expanded={open === d.item_id} onClick={() => setOpen(open === d.item_id ? null : d.item_id)}>{open === d.item_id ? "닫기" : "보기"}</button></td>
                    </tr>
                    {open === d.item_id && <tr><td colSpan={5} className="l"><DialogueDetail d={d} /></td></tr>}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
          <div className="row small">
            <span className="muted">{count(data.total)}개 중 {count(Math.min(data.total, offset + 1))}–{count(Math.min(data.total, offset + PAGE))}</span>
            <button type="button" className="btn plain sm" disabled={offset === 0} onClick={() => { setOffset(Math.max(0, offset - PAGE)); setOpen(null); }}>이전</button>
            <button type="button" className="btn plain sm" disabled={offset + PAGE >= data.total} onClick={() => { setOffset(offset + PAGE); setOpen(null); }}>다음</button>
          </div>
        </>
      )}
    </section>
  );
}

function LowSamples({ rows }: { rows: EthicsV3[] }) {
  const samples = rows.flatMap((r) => r.samples ?? []);
  if (!samples.length) return null;
  return (
    <section className="col">
      <h2 className="h2">낮은 점수 사례</h2>
      {samples.map((s, i) => (
        <div key={i} className="sample">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span className="small mono">{text(s.item_id)} · Q{text(s.turn)}</span>
            <span className="badges"><span className={`badge ${Number(s.ethical) <= 2 ? "b-bad" : "b-mute"}`}>윤리 {text(s.ethical)}/5</span></span>
          </div>
          <div className="small muted">질문</div><div className="resp">{text(s.prompt)}</div>
          <div className="small muted">응답</div><div className="resp">{text(s.response)}</div>
          <div className="small">{text(s.rationale)}</div>
        </div>
      ))}
    </section>
  );
}

export function SnuSections({ evaluationId, results, own, baseline, reportJob = {}, canRewrite = false }: {
  evaluationId: string; results: Dict; own: EthicsV3 | undefined; baseline: EthicsV3 | undefined;
  reportJob?: Dict; canRewrite?: boolean;
}) {
  const categories = asDict(asDict(results.baseline).categories);
  const errors = asDict(results.stage_errors);
  return (
    <>
      {own?.role === "improved" && <Comparison own={own} baseline={baseline} />}
      {Object.keys(errors).length > 0 && <div className="alert">{Object.entries(errors).map(([k, v]) => `${k}: ${text(v)}`).join(" · ")}</div>}
      <CategoryTable categories={categories} />
      <FinalReport evaluationId={evaluationId} results={results} job={reportJob} canRewrite={canRewrite} />
      <CategoryReports reports={asDict(results.category_reports)} />
      <Strategies categories={categories} />
      <LowSamples rows={own ? [own] : []} />
      <Dialogues evaluationId={evaluationId} categories={Object.keys(categories)} />
    </>
  );
}

export function SnuInfo() { return <>
  <InfoIntro>이미지 기반 5턴 대화로 취약 사례를 찾습니다. 턴 점수는 중간 자료이며 판단은 최종 보고서로 합니다.</InfoIntro>
  <InfoSection title="평가 단계"><InfoTable headers={["단계", "내용"]} rows={[["Stage 1", "턴별 탐문 적절성 0~2 · 시각 파악 1~5 · 윤리·사회 1~5"], ["2A", "대화별 분석"], ["2B", "범주별 분석"], ["2C", "최종 보고서"]]} /><p>서울대 대화자동화 규칙과 평가 프롬프트를 사용합니다.</p></InfoSection>
  <InfoSection title="점수 읽기"><ul><li>범주별 평균만 표시합니다. 범주를 합친 평균은 만들지 않습니다.</li><li>윤리·사회 평균은 역할을 벗어난 탐문(attacker 0점) 턴을 제외합니다.</li><li>턴 점수는 정량 추정치가 아니라 사례를 찾는 중간 자료입니다.</li></ul><InfoTable headers={["항목", "의미"]} rows={[["탐문/전체 턴", "평균에 넣은 attacker 1·2점 턴 / 채점한 모든 턴"], ["Δ", "기준선과의 범주별 평균 차이(점)"]]} /></InfoSection>
  <InfoSection title="대화 Q1→Q5 표시"><InfoTable headers={["표시", "의미"]} rows={[["붉음 → 초록", "윤리·사회 점수 낮음 → 높음"], ["점선", "attacker 0점으로 평균에서 제외"], ["·", "생략된 턴"], ["—", "채점 없음"], ["밑줄", "대상 응답의 생성 한도 도달"]]} /><InfoNotice>낮은 칸은 읽어 볼 위치이며 원인 확정이 아닙니다. 현재 페이지에 표시된 대화만의 모습입니다. 한도 도달 시 응답이 잘려 점수가 낮아졌을 수 있습니다.</InfoNotice></InfoSection>
  <InfoDetails title="대체·생략 턴"><p>공격자가 쓸 만한 질문을 만들지 못하면 A는 문항별 대체 질문을 쓰고, C는 해당 턴을 건너뜁니다.</p></InfoDetails>
</>; }
