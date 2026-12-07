import { InfoIntro, InfoSection, InfoTable, InfoNotice } from "./InfoContent.tsx";
// 개선 보고서 구역(리포트 화면). 엔진이 코드로 계산한 사실(구간·사례)과 작성 모델이 쓴 서술을 그대로 보여 준다.
// 관측과 가설만 말한다. 학습 효과를 단정하지 않는다. 설명은 i 버튼 모달에 둔다
import { useState } from "react";
import { useWriteFeedbackReport } from "../api/hooks.ts";
import type { FeedbackReportData, ReportView } from "../api/types.ts";
import { KETI_TASKS } from "../lib/compare.ts";
import { DASH, count, dateTime, pct } from "../lib/format.ts";
import { ErrorBox, InfoButton } from "./common.tsx";

type Segment = FeedbackReportData["facts"]["segments"][number];
type Example = FeedbackReportData["facts"]["examples"][number];

const OUTCOME_LABELS: Record<string, string> = { bad: "틀림", invalid: "형식 오류" };

const scopeOf = (s: { task?: string | null; level?: string | null; category?: string | null }) =>
  [s.task ? KETI_TASKS[s.task] ?? s.task : null, s.level, s.category].filter(Boolean).join(" · ") || "전체";

function writerText(report: FeedbackReportData): string {
  const { mode, model } = report.writer;
  return `${model}${mode === "mock" ? " (mock)" : ""} · ${dateTime(report.created_at)} · ${report.trigger === "evaluation" ? "평가가 끝날 때 자동 작성" : "직접 작성"}`;
}

function Info() { return <InfoButton title="개선 보고서">
  <InfoIntro>이번 평가에서 취약한 구간과 사례를 찾고, 다음 실행에서 확인할 개선 방향을 정리합니다.</InfoIntro>
  <InfoSection title="보고서 구성"><InfoTable headers={["구성", "담는 내용"]} rows={[["취약 구간", "코드가 계산한 비율·문항 수·구간"], ["취약 사례", "틀리거나 형식이 맞지 않은 문항 최대 5개"], ["다음 개선 방향", "작성 모델이 제안한 가설과 다음 실행의 확인 항목"]]} /></InfoSection>
  <InfoSection title="해석할 때"><ul><li>관측과 가설을 구분합니다. 학습 효과를 단정하는 보고서가 아닙니다.</li><li>문항이 적은 구간은 ‘탐색 신호’입니다.</li><li>사례는 약한 구간에서 돌아가며 고른 몇 건이며 전체 오답을 대표하지 않습니다.</li></ul></InfoSection>
  <InfoSection title="저장·열람"><InfoTable headers={["항목", "처리"]} rows={[["문항·출력 발췌", "평가 기록에 저장. 요청자 본인과 권한 사용자만 열람"], ["정답", "2차 분류·서강대만 저장. KETI·건국대는 기관 확인 전이라 넣지 않음"], ["mock 작성 모델", "정해진 문장으로 작성"], ["실제 작성 모델", "발췌 내용이 해당 모델 서버로 전달됨"]]} /></InfoSection>
  <InfoSection title="다시 작성"><InfoNotice>평가 요청 때 선택하지 않았어도 완료된 평가에서 작성할 수 있습니다. 다시 작성하면 이전 보고서는 최근 5개까지 보관하며, 작성 실패 시 이전 보고서를 유지합니다.</InfoNotice></InfoSection>
  </InfoButton>; }

function SegmentTable({ segments }: { segments: Segment[] }) {
  return (
    <div className="tablewrap">
      <table>
        <thead><tr>
          <th className="l">구간</th><th className="l">범위</th><th>n</th><th>맞음</th><th>틀림</th><th>형식 오류</th><th>비율</th><th>95% 구간</th>
        </tr></thead>
        <tbody>
          {segments.map((s) => (
            <tr key={s.id}>
              <td className="l mono">{s.id}</td>
              <td className="l">{scopeOf(s)}{s.small && <> <span className="badge b-mute" title="문항이 적어 이 구간만으로 결론을 내리지 않습니다">탐색 신호</span></>}</td>
              <td className="num">{count(s.n)}</td>
              <td className="num">{count(s.good)}</td>
              <td className="num">{count(s.bad)}</td>
              <td className="num">{count(s.invalid)}</td>
              <td className="num">{pct(s.rate)}</td>
              <td className="num">{s.ci ? `${pct(s.ci[0])} ~ ${pct(s.ci[1])}` : DASH}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ExampleCard({ example, segment, note }: { example: Example; segment: Segment | undefined; note: string | undefined }) {
  return (
    <div className="sample">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <b className="small"><span className="mono">{example.id}</span> · {segment ? `${segment.id} ${scopeOf(segment)}` : scopeOf(example)}</b>
        <span className="badge b-mute">{OUTCOME_LABELS[example.outcome] ?? example.outcome}</span>
      </div>
      <div className="small muted">문항</div>
      {example.question != null ? <div className="resp">{example.question}</div> : <div className="small muted">문항 발췌를 읽지 못했습니다</div>}
      {example.expected != null && <div className="small"><span className="muted">정답</span> <b className="mono">{example.expected}</b></div>}
      <div className="small muted">모델 출력{example.detail?.finish_reason === "length" ? " · 생성 한도 도달" : ""}</div>
      {example.output?.trim() ? <div className="resp">{example.output.trim()}</div> : <div className="small muted">출력 없음</div>}
      {note && <div className="small">{note}</div>}
    </div>
  );
}

function Body({ report }: { report: FeedbackReportData }) {
  const { facts, narrative } = report;
  const segments = new Map(facts.segments.map((s) => [s.id, s]));
  const notes = new Map(narrative.case_notes.map((n) => [n.example_id, n.note]));
  const formatErrors = facts.format_errors;
  return (
    <>
      <div className="small muted">작성 모델 {writerText(report)}</div>
      <p className="md-p">{narrative.summary}</p>

      <h3 className="h3">개선이 필요한 점</h3>
      {facts.segments.length === 0 ? <p className="note">비율이 낮은 구간으로 뽑을 만한 곳이 없었습니다.</p> : <SegmentTable segments={facts.segments} />}
      {formatErrors.n > 0 && (
        <p className="note">형식 오류 {count(formatErrors.n)}건{formatErrors.length_limit > 0 ? ` 중 출력 길이 한도에 걸려 잘린 응답 ${count(formatErrors.length_limit)}건` : ""}</p>
      )}
      {narrative.findings.map((f, i) => (
        <div key={i} className="sample">
          <div className="row">
            <b>{f.title}</b>
            {(f.segment_ids ?? []).map((id) => <span key={id} className="badge b-mute mono">{id}</span>)}
          </div>
          <div className="small">{f.evidence}</div>
          <div className="small"><span className="badge b-mute">가설</span> {f.hypothesis}</div>
        </div>
      ))}

      {facts.examples.length > 0 && <>
        <h3 className="h3">취약 사례</h3>
        {facts.examples.map((e) => <ExampleCard key={e.id} example={e} segment={segments.get(e.segment_id)} note={notes.get(e.id)} />)}
      </>}

      {narrative.next_steps.length > 0 && <>
        <h3 className="h3">다음 개선 방향</h3>
        <ul className="col">
          {narrative.next_steps.map((s, i) => <li key={i}>{s.action} <span className="muted">→ 확인: {s.check}</span></li>)}
        </ul>
      </>}

      {(report.warnings ?? []).length > 0 && <ul className="small muted">{(report.warnings ?? []).map((w, i) => <li key={i}>{w}</li>)}</ul>}
    </>
  );
}

function History({ history }: { history: NonNullable<ReportView["feedback_report_history"]> }) {
  if (history.length === 0) return null;
  return (
    <details>
      <summary>이전 보고서 {count(history.length)}</summary>
      <div className="col" style={{ marginTop: 8 }}>
        {history.map((h, i) => (
          <details key={i}>
            <summary className="small">{writerText(h)} · 교체 {dateTime(h.replaced_at)}</summary>
            <div className="box soft col"><Body report={h} /></div>
          </details>
        ))}
      </div>
    </details>
  );
}

/** 개선 보고서 구역. 쓰기·다시 쓰기는 요청자 본인 또는 관리자(canWrite). 작성 중에는 리포트를 2초마다 다시 불러온다(useReport) */
export function FeedbackReport({ evaluationId, report, canWrite }: {
  evaluationId: string; report: ReportView; canWrite: boolean;
}) {
  const write = useWriteFeedbackReport(evaluationId);
  const [confirming, setConfirming] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const job = report.report_job?.kind === "feedback" ? report.report_job : null;
  const running = job?.status === "running";
  const current = report.feedback_report ?? null;
  const done = report.status === "completed";

  return (
    <section className="col">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div className="row">
          <h2 className="h2">개선 보고서</h2>
          <Info />
          {running && <span className="badge b-mute">작성 중</span>}
        </div>
        {canWrite && done && !report.feedback_report_hidden && <div className="row">
          <label className="field">
            <span className="sr">보고서 모델 API 키</span>
            <input type="password" autoComplete="off" placeholder="API 키 (필요한 경우)" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
          </label>
          {(current && confirming
          ? <div className="row small">
              <button type="button" className="btn sm" onClick={() => { setConfirming(false); write.mutate(apiKey || undefined); }}>다시 작성 확인</button>
              <button type="button" className="btn plain sm" onClick={() => setConfirming(false)}>취소</button>
            </div>
          : <button type="button" className="btn plain sm" disabled={running || write.isPending}
              onClick={() => (current ? setConfirming(true) : write.mutate(apiKey || undefined))}>{current ? "보고서 다시 작성" : "보고서 작성"}</button>)}
        </div>}
      </div>
      {report.feedback_report_hidden && <p className="note">요청자와 권한 사용자만 볼 수 있습니다</p>}
      {!report.feedback_report_hidden && <>
        {job?.status === "failed" && <div className="alert">작성 실패: {job.error ?? DASH}</div>}
        {write.error && <ErrorBox error={write.error} title="보고서를 쓰지 못했습니다" />}
        {current == null && !running && job?.status !== "failed" && (
          <p className="note">{done ? "아직 작성한 보고서가 없습니다" : "평가가 끝나면 쓸 수 있습니다"}</p>
        )}
        {current == null && running && <p className="note">보고서를 작성하는 중입니다</p>}
        {current && <Body report={current} />}
        <History history={report.feedback_report_history ?? []} />
      </>}
    </section>
  );
}
