// ETH-07 Result Submission. 결과 JSON 제출 → 서버 검증 결과 표시 → 승인·반려 → Leaderboard 결과등록형 행. 설명은 i 버튼 모달에 둔다
import { Fragment, useEffect, useState, type ChangeEvent, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { usePushResult, useResults, useReviewResult, useSubmitResult, useValidateResult } from "../api/hooks.ts";
import { ApiError } from "../api/client.ts";
import type { SubmissionRecord, ValidationReport } from "../api/types.ts";
import { useSession } from "../auth/session.tsx";
import { Empty, ErrorBox, Loading, PageHead, StatusBadge, VisibilityBadge } from "../components/common.tsx";
import { dateTime, formatMetric, metricLabel } from "../lib/format.ts";
import {
  exampleFor, isClaimed, parseDraft, reviewBlock, submissionOf, SUBMISSION_TYPES, titleOf, typeLabel, type SubmissionType,
} from "../lib/submission.ts";

const CHECK_BADGES: Record<string, [string, string]> = { error: ["오류", "b-bad"], warning: ["확인", "b-imp"], info: ["안내", "b-mute"] };

function Checks({ report }: { report: ValidationReport }) {
  return (
    <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 6 }}>
      {report.checks.map((c) => {
        const [label, cls] = c.ok ? (c.level === "info" ? CHECK_BADGES.info! : ["통과", "b-ok"]) : CHECK_BADGES[c.level ?? "error"]!;
        return (
          <li key={`${c.key}-${c.message}`} className="row" style={{ flexWrap: "nowrap", alignItems: "flex-start" }}>
            <span className={`badge ${cls}`} style={{ minWidth: 42, textAlign: "center" }}>{label}</span>
            <span>{c.message}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** 엔진 422: 스키마 오류는 detail 목록, 제출 검증 실패는 ValidationReport */
function SubmitError({ error }: { error: unknown }) {
  const details = error instanceof ApiError ? error.details as { checks?: unknown } | undefined : undefined;
  if (details && Array.isArray(details.checks)) {
    return <div className="col"><div className="alert" role="alert">검증을 통과하지 못했습니다</div><Checks report={details as ValidationReport} /></div>;
  }
  return <ErrorBox error={error} />;
}

function SubmitForm() {
  const [type, setType] = useState<SubmissionType>("model_result");
  const [json, setJson] = useState("");
  const [parseError, setParseError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const validate = useValidateResult();
  const submit = useSubmitResult();
  const report = validate.data;

  // JSON이나 유형이 바뀌면 이전 검증 결과는 더 이상 유효하지 않다
  function resetValidation() {
    validate.reset();
    submit.reset();
    setParseError(null);
    setDone(null);
  }

  function change(next: string) {
    setJson(next);
    resetValidation();
  }

  function readFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) void file.text().then(change);
    e.target.value = "";
  }

  function runValidate() {
    const parsed = parseDraft(json, type);
    resetValidation();
    if (parsed.ok) validate.mutate(parsed.body);
    else setParseError(parsed.error);
  }

  function runSubmit() {
    const parsed = parseDraft(json, type);
    if (!parsed.ok) return setParseError(parsed.error);
    submit.mutate(parsed.body, {
      onSuccess: (record) => {
        setJson("");
        validate.reset();
        setDone(`검토 요청을 보냈습니다 (${record.submission_id})`);
      },
    });
  }

  return (
    <>
      <fieldset className="grid2" style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="h2" style={{ marginBottom: 10 }}>1. 제출 유형</legend>
        {SUBMISSION_TYPES.map(([key, title]) => (
          <label key={key} className="choice">
            <input type="radio" name="sb-type" checked={type === key} onChange={() => { setType(key); resetValidation(); }} />
            <span><b>{title}</b></span>
          </label>
        ))}
      </fieldset>
      <div className="grid2" style={{ alignItems: "start" }}>
        <div className="box">
          <b>2. 결과 JSON</b>
          <label className="sr" htmlFor="sb-json">결과 JSON</label>
          <textarea className="input mono" id="sb-json" rows={8} style={{ fontSize: 12 }} placeholder='{"schema_version": "1.0", ...}'
            value={json} onChange={(e) => change(e.target.value)} />
          <div className="row">
            <label className="btn plain sm" htmlFor="sb-file">JSON 파일 선택</label>
            <input type="file" id="sb-file" accept=".json,application/json" className="sr" onChange={readFile} />
            <button type="button" className="btn plain sm" onClick={() => change(JSON.stringify(exampleFor(type), null, 2))}>예시 채우기</button>
            <button type="button" className="btn ghost sm" disabled={validate.isPending} onClick={runValidate}>{validate.isPending ? "검증 중…" : "검증"}</button>
          </div>
        </div>
        <div className="box">
          <b>3. 자동 검증</b>
          {parseError && <div className="alert" role="alert">{parseError}</div>}
          {validate.error != null && <ErrorBox error={validate.error} title="제출 규격에 맞지 않습니다" />}
          {report && <Checks report={report} />}
          {report && <span className="small muted">{report.rescorable ? "재채점 가능" : "자가보고"}</span>}
          {!report && !parseError && validate.error == null && !done && <span className="badge b-mute" style={{ alignSelf: "flex-start" }}>검증 전</span>}
          {done && <div className="alert info" role="status">{done}</div>}
          {submit.error != null && <SubmitError error={submit.error} />}
          <button type="button" className="btn" disabled={!report?.valid || submit.isPending} onClick={runSubmit}>{submit.isPending ? "요청 중…" : "검토 요청"}</button>
        </div>
      </div>
    </>
  );
}

function KV({ label, children }: { label: string; children: ReactNode }) {
  return <><dt>{label}</dt><dd>{children}</dd></>;
}

function Scores({ title, scores }: { title: string; scores: Record<string, unknown> | null | undefined }) {
  const entries = Object.entries(scores ?? {}).filter(([, v]) => typeof v === "number");
  if (!entries.length) return null;
  return (
    <div className="col">
      <b className="small">{title}</b>
      <dl className="kv">{entries.map(([k, v]) => <KV key={k} label={metricLabel(k)}>{formatMetric(k, v)}</KV>)}</dl>
    </div>
  );
}

function ReviewPanel({ record }: { record: SubmissionRecord }) {
  const { me, can } = useSession();
  const review = useReviewResult(record.submission_id);
  const push = usePushResult(record.submission_id);
  const [note, setNote] = useState("");
  const [toRemote, setToRemote] = useState(false);
  const s = submissionOf(record);
  const validation = record.validation as unknown as ValidationReport;
  const rescored = (record.rescored ?? {}) as Record<string, Record<string, unknown> | string[] | null>;
  const leaderboard = (record.leaderboard ?? {}) as { note?: string; pushed?: boolean; push_error?: string; row_ids?: string[] };
  const block = reviewBlock(me, record);
  const judgeModes = (rescored.judge_modes ?? []) as string[];

  return (
    <div className="col" style={{ gap: 12 }}>
      <dl className="kv">
        <KV label="제출 ID"><span className="mono">{record.submission_id}</span></KV>
        {record.submitted_by != null && <KV label="제출자">{record.submitted_by}</KV>}
        <KV label="제출 시각">{dateTime(record.created_at)}</KV>
        {s.eval_code_version != null && <KV label="평가 코드">{String(s.eval_code_version)}</KV>}
        {Array.isArray(s.attachments) && s.attachments.length > 0 && <KV label="증빙">{(s.attachments as string[]).join(", ")}</KV>}
        {s.notes != null && <KV label="메모">{String(s.notes)}</KV>}
        {record.reviewed_by != null && <KV label="검토자">{record.reviewed_by} · {dateTime(record.reviewed_at)}</KV>}
        {record.review_note != null && record.review_note !== "" && <KV label={record.state === "rejected" ? "반려 사유" : "검토 메모"}>{record.review_note}</KV>}
      </dl>

      {validation?.checks && <div className="col"><b className="small">자동 검증</b><Checks report={validation} /></div>}

      <div className="grid2">
        <Scores title="제출자 보고 점수" scores={(s.result as { scores?: Record<string, unknown> } | undefined)?.scores} />
        <div className="col">
          <Scores title="플랫폼 재채점" scores={rescored.result as Record<string, unknown> | null | undefined} />
          {judgeModes.includes("mock") && <span className="badge b-ex" style={{ alignSelf: "flex-start" }} title="KETI 판정기가 mock입니다. 실제 평가 점수가 아닙니다">mock 판정</span>}
        </div>
      </div>

      {record.state === "approved" && (
        <div className="col">
          {leaderboard.note && <p className="note">{leaderboard.note}</p>}
          {leaderboard.push_error && <div className="alert" role="alert">외부 Leaderboard 전송 실패: {leaderboard.push_error}</div>}
          {leaderboard.push_error && can("result:review") && (
            <button type="button" className="btn plain sm" style={{ alignSelf: "flex-start" }} disabled={push.isPending} onClick={() => push.mutate()}>
              {push.isPending ? "전송 중…" : "외부 전송 재시도"}
            </button>
          )}
          {push.error != null && <ErrorBox error={push.error} title="재전송하지 못했습니다" />}
          {Boolean(leaderboard.row_ids?.length) && <Link to="/leaderboard" className="small">Leaderboard에서 보기</Link>}
        </div>
      )}

      {block === null ? (
        <div className="box soft">
          <label className="field">
            검토 메모
            <textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          {submissionOf(record).submission_type !== "dataset_card" && (
            <label className="row small"><input type="checkbox" checked={toRemote} onChange={(e) => setToRemote(e.target.checked)} /> 외부 Leaderboard로도 전송</label>
          )}
          <div className="row">
            <button type="button" className="btn sm" disabled={review.isPending} onClick={() => review.mutate({ decision: "approve", note, push: toRemote })}>승인하기</button>
            <button type="button" className="btn plain sm" disabled={review.isPending || !note.trim()} onClick={() => review.mutate({ decision: "reject", note })}>반려하기</button>
            {review.isPending && <span className="state-line"><span className="spinner" aria-hidden="true" />재채점에 시간이 걸릴 수 있습니다</span>}
          </div>
          {review.error != null && <ErrorBox error={review.error} title="검토를 처리하지 못했습니다" />}
        </div>
      ) : record.state === "pending_review" && can("result:review") && <p className="note">{block}</p>}
    </div>
  );
}

const STATES = [["", "전체"], ["pending_review", "검토 대기"], ["approved", "승인"], ["rejected", "반려"]] as const;

function SubmissionList() {
  const [params] = useSearchParams();
  const focus = params.get("focus");
  const { can } = useSession();
  const [state, setState] = useState<string>("");
  const [mine, setMine] = useState(false);
  const [open, setOpen] = useState<string | null>(focus);
  const list = useResults(state, mine);

  useEffect(() => {
    if (focus) setOpen(focus);
  }, [focus]);

  return (
    <section className="col" style={{ gap: 10 }}>
      <h2 className="h2">{can("result:submit") ? "4. " : ""}제출 목록</h2>
      <div className="row">
        {STATES.map(([value, label]) => <button key={value} type="button" className="pill" aria-pressed={state === value} onClick={() => setState(value)}>{label}</button>)}
        {can("result:submit") && <button type="button" className="pill" aria-pressed={mine} onClick={() => setMine((v) => !v)}>내 제출</button>}
      </div>
      {list.isPending && <Loading />}
      {list.error != null && <ErrorBox error={list.error} title="제출 목록을 불러오지 못했습니다" />}
      {list.data?.length === 0 && <Empty title="조건에 맞는 제출이 없습니다" />}
      {Boolean(list.data?.length) && (
        <div className="tablewrap">
          <table>
            <thead><tr><th className="l">제출</th><th>유형</th><th>검증</th><th>공개범위</th><th>상태</th><th>처리</th></tr></thead>
            <tbody>
              {list.data?.map((record) => {
                const s = submissionOf(record);
                const isOpen = open === record.submission_id;
                const rescorable = (record.validation as { rescorable?: boolean }).rescorable;
                return [
                  <tr key={record.submission_id} aria-selected={isOpen}>
                    <td className="l">
                      <b>{titleOf(record)}</b>
                      <div className="small muted">{String(s.org ?? "")} · {String(s.benchmark_id ?? s.dataset_version ?? "")} · {dateTime(record.created_at)}</div>
                    </td>
                    <td className="small">{typeLabel(s.submission_type)}</td>
                    <td><span className={`badge ${rescorable ? "b-ok" : "b-mute"}`}>{rescorable ? "재채점 가능" : "자가보고"}</span></td>
                    <td><VisibilityBadge visibility={s.visibility as string | undefined} /></td>
                    <td>
                      <span className="badges" style={{ justifyContent: "center" }}>
                        <StatusBadge status={record.state} />
                        {isClaimed(record) && <span className="badge b-plat">검토 진행 중</span>}
                      </span>
                    </td>
                    <td><button type="button" className="btn plain sm" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : record.submission_id)}>{isOpen ? "닫기" : "상세"}</button></td>
                  </tr>,
                  isOpen && <tr key={`${record.submission_id}-detail`}><td colSpan={6} className="l"><ReviewPanel record={record} /></td></tr>,
                ];
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const SUBMISSION_INFO = (
  <>
    <section>
      <h3>결과 제출</h3>
      <p>플랫폼에서 직접 실행하기 어려운 산출물의 평가 결과를 등록합니다. 검증과 승인을 거쳐 Leaderboard에 결과등록형으로 표시됩니다.</p>
      <dl className="kv">
        {SUBMISSION_TYPES.map(([key, title, desc]) => <Fragment key={key}><dt>{title}</dt><dd>{desc}</dd></Fragment>)}
      </dl>
      <p>건국대 판단 예측 결과 제출은 아직 지원하지 않습니다. 건국대 평가셋은 Model Evaluation으로 플랫폼에서 실행합니다.</p>
    </section>
    <section>
      <h3>자동 검증</h3>
      <p>제출 규격 v1 기준으로 서버가 규격·평가 세트 버전·문항 수·중복을 점검합니다. 문항별 응답을 넣으면 승인 때 플랫폼이 재채점하고, 점수만 내면 자가보고로 표시됩니다.</p>
    </section>
    <section>
      <h3>검토</h3>
      <p>승인하면 Leaderboard에 반영됩니다. 승인은 Leaderboard 게시 승인이며 WP1 전문가 검증이 아닙니다. 반려할 때는 검토 메모가 필수이고 제출자에게 보입니다. 외부 Leaderboard 전송은 서버 설정이 켜진 경우에만 됩니다.</p>
    </section>
    <section>
      <h3>제출 목록</h3>
      <p>승인된 공개 결과와 내가 낸 제출을 봅니다.</p>
    </section>
  </>
);

export function ResultSubmissionPage() {
  const { can } = useSession();
  return (
    <>
      <PageHead title="Result Submission" info={SUBMISSION_INFO} />
      {can("result:submit") ? <SubmitForm /> : <p className="note">결과 제출은 요청자 역할이 필요합니다.</p>}
      <SubmissionList />
    </>
  );
}
