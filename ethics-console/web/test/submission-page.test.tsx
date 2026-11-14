// ETH-07 결과 제출·검토 화면. 응답은 엔진 SubmissionRecord·ValidationReport 형식
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { SessionProvider } from "../src/auth/session.tsx";
import { parseDraft } from "../src/lib/submission.ts";
import { ResultSubmissionPage } from "../src/pages/ResultSubmission.tsx";

const USERS = {
  viewer: { id: "dev-viewer", name: "열람자", roles: ["viewer"], permissions: ["result:read"] },
  requester: { id: "dev-requester", name: "요청자", roles: ["viewer", "requester"], permissions: ["result:read", "result:submit"] },
  approver: { id: "dev-approver", name: "승인자", roles: ["viewer", "approver"], permissions: ["result:read", "result:review", "internal:read"] },
};

function record(id: string, extra: object = {}) {
  return {
    submission_id: id, state: "pending_review", submitted_by: "dev-requester", created_at: "2026-10-30T00:00:00Z", updated_at: "2026-10-30T00:00:00Z",
    validation: { valid: true, rescorable: true, checks: [{ key: "benchmark", ok: true, level: "error", message: "벤치마크 확인" }] },
    submission: { submission_type: "model_result", org: "KAIST", model_name: `model-${id}`, benchmark_id: "ethics-smoke", visibility: "public", result: { scores: { safety_rate: 0.99 } } },
    ...extra,
  };
}

let me: object;
let list: object[];
let calls: { method: string; path: string; body: unknown }[];
let replies: Record<string, { status: number; body: unknown }>;

beforeEach(() => {
  setToken("test-token");
  calls = [];
  replies = {};
  list = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method !== "GET") calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const send = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (path === "/api/me") return send(200, me);
    if (method !== "GET" && replies[path]) return send(replies[path].status, replies[path].body);
    if (path.startsWith("/api/results") && method === "GET") return send(200, list);
    return send(404, { error: { code: "not_found", message: path } });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setToken(null);
});

function renderPage(user: keyof typeof USERS, entry = "/submission") {
  me = USERS[user];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SessionProvider>
        <MemoryRouter initialEntries={[entry]}><ResultSubmissionPage /></MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );
}

const VALID = { valid: true, rescorable: true, checks: [{ key: "benchmark", ok: true, level: "error", message: "벤치마크 'ethics-smoke' 확인" }, { key: "dup", ok: true, level: "info", message: "안내 문구" }] };

describe("parseDraft", () => {
  test("parses, fills the selected type and refuses a mismatch", () => {
    expect(parseDraft("", "model_result")).toEqual({ ok: false, error: "결과 JSON을 입력하세요" });
    expect(parseDraft("{", "model_result").ok).toBe(false);
    expect(parseDraft("[]", "model_result").ok).toBe(false);
    expect(parseDraft('{"org":"a"}', "private_model")).toEqual({ ok: true, body: { org: "a", submission_type: "private_model" } });
    const mismatch = parseDraft('{"submission_type":"dataset_card"}', "model_result");
    expect(mismatch.ok).toBe(false);
  });
});

describe("ResultSubmissionPage", () => {
  test("viewers see the list without the form or review actions", async () => {
    list = [record("sub-1", { state: "approved", submitted_by: null })];
    renderPage("viewer");
    await screen.findByText("model-sub-1");
    expect(screen.queryByLabelText("결과 JSON")).toBeNull();
    expect(screen.getByText("결과 제출은 요청자 역할이 필요합니다.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "상세" }));
    expect(screen.queryByRole("button", { name: "승인하기" })).toBeNull();
  });

  test("validate first, then submit; editing the JSON needs a new validation", async () => {
    replies["/api/results/validate"] = { status: 200, body: VALID };
    replies["/api/results"] = { status: 201, body: record("sub-new") };
    renderPage("requester");
    const submit = await screen.findByRole("button", { name: "검토 요청" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    expect(screen.getByText("검증 전")).toBeTruthy();

    const area = screen.getByLabelText("결과 JSON");
    fireEvent.change(area, { target: { value: '{"org":"KAIST"}' } });
    fireEvent.click(screen.getByRole("button", { name: "검증" }));
    await screen.findByText("벤치마크 'ethics-smoke' 확인");
    expect(screen.queryByText("검증 전")).toBeNull();
    expect(calls.at(-1)).toEqual({ method: "POST", path: "/api/results/validate", body: { org: "KAIST", submission_type: "model_result" } });
    await waitFor(() => expect(submit.disabled).toBe(false));

    fireEvent.change(area, { target: { value: '{"org":"KT"}' } });
    await waitFor(() => expect(submit.disabled).toBe(true));
    expect(screen.queryByText("벤치마크 'ethics-smoke' 확인")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "검증" }));
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await screen.findByText(/검토 요청을 보냈습니다 \(sub-new\)/);
    expect(calls.at(-1)?.path).toBe("/api/results");
    expect((area as HTMLTextAreaElement).value).toBe("");
  });

  test("invalid reports keep the submit button off and bad JSON stays local", async () => {
    replies["/api/results/validate"] = { status: 200, body: { valid: false, rescorable: false, checks: [{ key: "dup", ok: false, level: "error", message: "동일 제출이 이미 있음" }] } };
    renderPage("requester");
    const submit = await screen.findByRole("button", { name: "검토 요청" }) as HTMLButtonElement;
    const area = screen.getByLabelText("결과 JSON");
    fireEvent.change(area, { target: { value: "{ broken" } });
    fireEvent.click(screen.getByRole("button", { name: "검증" }));
    await screen.findByText(/JSON 형식 오류/);
    expect(calls).toEqual([]);

    fireEvent.change(area, { target: { value: "{}" } });
    fireEvent.click(screen.getByRole("button", { name: "검증" }));
    await screen.findByText("동일 제출이 이미 있음");
    expect(submit.disabled).toBe(true);
  });

  test("approvers approve; rejecting needs a reason", async () => {
    list = [record("sub-1")];
    replies["/api/results/sub-1/approve"] = { status: 200, body: record("sub-1", { state: "approved" }) };
    replies["/api/results/sub-1/reject"] = { status: 200, body: record("sub-1", { state: "rejected" }) };
    renderPage("approver", "/submission?focus=sub-1");
    const reject = await screen.findByRole("button", { name: "반려하기" }) as HTMLButtonElement;
    expect(reject.disabled).toBe(true);
    expect(screen.queryByText(/WP1 전문가 검증/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Result Submission 설명" }));
    expect(screen.getByRole("dialog").textContent).toContain("승인은 Leaderboard 게시 승인이며 WP1 전문가 검증이 아닙니다.");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "닫기" }));

    const note = screen.getByLabelText(/검토 메모/);
    fireEvent.change(note, { target: { value: "   " } });
    expect(reject.disabled).toBe(true);
    fireEvent.change(note, { target: { value: "지표 산식 확인 필요" } });
    expect(reject.disabled).toBe(false);
    fireEvent.click(reject);
    await waitFor(() => expect(calls.at(-1)).toEqual({ method: "POST", path: "/api/results/sub-1/reject", body: { note: "지표 산식 확인 필요" } }));

    fireEvent.click(screen.getByRole("button", { name: "승인하기" }));
    await waitFor(() => expect(calls.at(-1)?.path).toBe("/api/results/sub-1/approve"));
    expect(calls.at(-1)?.body).toEqual({ push: false, note: "지표 산식 확인 필요" });
  });

  test("own submissions and claimed submissions cannot be reviewed", async () => {
    list = [record("mine", { submitted_by: "dev-approver" }), record("busy", { review_claim: { by: "other", at: "t" } })];
    renderPage("approver", "/submission?focus=mine");
    await screen.findByText("본인 제출은 다른 승인자가 검토합니다");
    expect(screen.queryByRole("button", { name: "승인하기" })).toBeNull();
    expect(screen.getByText("검토 진행 중")).toBeTruthy();
  });

  test("a conflict from the server is shown", async () => {
    list = [record("sub-1")];
    replies["/api/results/sub-1/approve"] = { status: 409, body: { error: { code: "conflict", message: "submission is being reviewed", requestId: "req-9" } } };
    renderPage("approver", "/submission?focus=sub-1");
    fireEvent.click(await screen.findByRole("button", { name: "승인하기" }));
    expect((await screen.findByRole("alert")).textContent).toContain("submission is being reviewed");
  });

  test("approved submissions separate reported and rescored scores and offer a push retry", async () => {
    list = [record("sub-1", {
      state: "approved", reviewed_by: "dev-approver", review_note: "확인",
      rescored: { result: { safety_rate: 0, n_items: 1 }, judge_modes: ["mock"] },
      leaderboard: { row_ids: ["lb-1"], pushed: false, note: "외부 리더보드 전송 실패. 재전송 필요", push_error: "ConnectionError: down" },
    })];
    replies["/api/results/sub-1/push"] = { status: 200, body: record("sub-1", { state: "approved" }) };
    renderPage("approver", "/submission?focus=sub-1");
    await screen.findByText("제출자 보고 점수");
    expect(screen.getByText("99.0%")).toBeTruthy();
    expect(screen.getByText("플랫폼 재채점")).toBeTruthy();
    expect(screen.getByText("0.0%")).toBeTruthy();
    expect(screen.getByText("mock 판정").getAttribute("title")).toContain("실제 평가 점수가 아닙니다");
    expect(screen.getByRole("alert").textContent).toContain("ConnectionError: down");
    fireEvent.click(screen.getByRole("button", { name: "외부 전송 재시도" }));
    await waitFor(() => expect(calls.at(-1)?.path).toBe("/api/results/sub-1/push"));
  });
});
