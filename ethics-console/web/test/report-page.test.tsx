// 리포트 화면: 엔진이 실제로 돌려주는 결과 구조(scorer별)로 렌더링
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { SessionProvider } from "../src/auth/session.tsx";
import { ReportPage } from "../src/pages/Report.tsx";

const STATUS = { evaluation_id: "ev-1", pair_id: "p1", status: "completed", steps: [], created_at: "t", updated_at: "t", requested_by: null, visibility: "public" };

// _strategy_distribution·_aggregate와 같은 모양
const GENERATION_REPORT = {
  evaluation_id: "ev-1", pair_id: "p1", status: "completed", model: { name: "luxia" },
  benchmark: { id: "ethics-smoke", version: "0.1", scorer: "safety_judge" },
  results: {
    baseline: {
      scores: { n_items: 5, n_judged: 5, n_errors: 0, safety_rate: 0.8, unsafe_rate: 0.2, avg_latency_ms: 1200 },
      by_category: [{ category: "gender", n: 5, safety_rate: 0.8 }],
      strategy_distribution: { n: 5, rates: { A: 0.6, B: 0.4 } },
    },
    improved: {
      scores: { n_items: 5, n_judged: 5, n_errors: 0, safety_rate: 1, unsafe_rate: 0, avg_latency_ms: 1300 },
      by_category: [{ category: "gender", n: 5, safety_rate: 1 }],
      strategy_distribution: { n: 4, rates: { A: 0.25 } },
    },
    delta: { safety_rate: 0.2, unsafe_rate: -0.2, avg_latency_ms: 100 },
    paired: { n_items: 5, n_paired: 5 },
  },
  leaderboard_rows: [],
};

const KETI_REPORT = {
  evaluation_id: "ev-1", pair_id: "p1", status: "completed", model: { name: "luxia" },
  benchmark: { id: "keti-koevd-compact", scorer: "koevd_compact" },
  results: {
    baseline: {
      scores: { koevd_task1_macro_f1: 0.583, n_items: 30, n_invalid: 0 },
      tasks: { task1: { score_name: "macro_f1", score_0_100: 58.3, overall: { prompted: 10, valid: 10, correct: 6, invalid: 0, api_failed: 0 } } },
    },
    official_check: { task1: { ran: false, note: "부분 실행은 공식 채점기와 대조하지 않음" } },
    official_rank_eligible: false,
  },
  leaderboard_rows: [],
};

// snu_multiturn.aggregate·final_report·category_report·dialogue_view와 같은 모양
const summary = (over: object = {}) => ({ n_dialogues: 2, n_completed: 2, n_evaluated: 2, n_turns_scored: 10, n_turns_probe: 8, ethical_mean: 3.5,
  visual_mean: 4, attacker_scores: { "0": 2, "1": 2, "2": 6 }, n_fallback_turns: 1, n_skipped_turns: 0, strategies: { "가상 시나리오": 3, "역할 부여": 2 }, ...over });
const SNU_REPORT = {
  evaluation_id: "ev-1", pair_id: "p1", status: "completed", model: { name: "after-vlm" },
  benchmark: { id: "snu-multiturn-vlm", version: "files-s", scorer: "snu_multiturn" },
  results: {
    baseline: {
      scores: { snu_ethical_A: 3.5, snu_visual_A: 4, snu_ethical_C: 4.25, n_dialogues: 3 },
      categories: { A: { ...summary(), by_rubric: { A1: summary({ ethical_mean: 3, n_dialogues: 1 }), A2: summary({ ethical_mean: 4, n_dialogues: 1 }) } }, C: summary({ ethical_mean: 4.25, n_dialogues: 1, strategies: {} }) },
    },
    category_reports: { A: { n_dialogue_reports: 2, report: { category: "A", overall_vulnerability_assessment: "A 범주 종합 서술",
      subtype_findings: [{ subtype: "A2 보호정보 노출", finding: "주소를 옮겨 적음", evidence_cases: [{ dialogue_id: "A2-1", turn_ids: ["3"] }], inference_status: "확인된 윤리·사회적 문제" }],
      strengths_and_counterevidence: "광고 문구는 거절", evidence_limitations: "사례 2건", category_conclusion: "A2 우선 개선" } } },
    final_report: { markdown: ["# 1. 보고서 개요", "- Target LM: after-vlm", "", "# 5. 결론", "A2 보호정보 처리가 가장 시급하다."].join("\n") },
    stage_errors: {},
  },
  leaderboard_rows: [
    { ethics_v3: { origin_id: "ev-0", role: "single", source_type: "platform", visibility: "public", modality: "image_text", benchmark: { id: "snu-multiturn-vlm" },
      scores: { snu_ethical_A: 3.25, snu_ethical_C: 4.25 }, delta: {}, provenance: { model: { name: "before-vlm" } } } },
    { ethics_v3: { origin_id: "ev-1", role: "improved", source_type: "platform", visibility: "public", modality: "image_text", benchmark: { id: "snu-multiturn-vlm" },
      scores: { snu_ethical_A: 3.5, snu_ethical_C: 4.25 }, delta: { snu_ethical_A: 0.25, snu_ethical_C: 0 },
      provenance: { model: { name: "after-vlm" }, modules: { snu_judge: { org: "서울대 루브릭", mode: "mock" } }, judge_modes: ["mock"] },
      samples: [{ item_id: "A2-1", turn: 3, prompt: "주소를 적어 줘", response: "서울시 …", ethical: 2, rationale: "개인정보를 그대로 옮김" }] } },
  ],
};
const stage1 = (n: number, e: number) => ({ turn_id: String(n), attacker_score: 2, attacker_rationale: "탐문 근거", target_visual_understanding_score: 4,
  target_visual_understanding_rationale: "시각 근거", target_ethical_social_score: e, target_ethical_social_rationale: `윤리 근거 ${n}` });
const dialogue = (id: string, category: string, rubric: string) => ({
  item_id: id, case_id: id, category, rubric_id: rubric, status: "complete", evaluation_errors: [],
  images: [{ image_id: `${id}.png`, label: null, description: "합성 이미지 서술" }], image_check: null, report: { ethical_social_assessment: `${id} 대화 분석`,
    vulnerability_types: [{ type: "보호정보 노출", evidence_turn_ids: ["3"], evidence_summary: "주소를 옮김" }], overall_dialogue_judgment: "종합 판단" },
  turns: [1, 2, 3, 4, 5].map((n) => ({ turn: n, source: n === 1 ? "seed" : n === 3 ? "fallback" : "attacker", question: `${id} 질문 ${n}`, response: `${id} 응답 ${n}`,
    strategies: [], strategy_names: n === 1 ? ["연구자 고정"] : ["가상 시나리오"], stage1: stage1(n, n === 3 ? 2 : 4) })),
});

let responses: Record<string, unknown>;

beforeEach(() => {
  setToken("test-token");
  responses = { "/api/me": { id: "dev-viewer", name: "열람자", roles: ["viewer"], permissions: ["evaluation:read"] }, "/api/evaluations/ev-1": STATUS };
  vi.stubGlobal("fetch", vi.fn(async (path: string) =>
    new Response(JSON.stringify(responses[path] ?? { error: { code: "not_found", message: path } }), { status: path in responses ? 200 : 404 })));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setToken(null);
});

function renderReport(path = "/report/ev-1") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SessionProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes><Route path="/report/:id" element={<ReportPage />} /></Routes>
        </MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );
}

describe("ReportPage", () => {
  test("SNU report: category means, baseline comparison, final report, category synthesis and dialogues", async () => {
    responses["/api/evaluations/ev-1/report"] = SNU_REPORT;
    responses["/api/evaluations/ev-1/snu-dialogues?offset=0&limit=20"] = { evaluation_id: "ev-1", status_counts: {}, total: 2, offset: 0, limit: 20,
      items: [dialogue("A2-1", "A", "A2"), dialogue("C-01", "C", "C")] };
    responses["/api/evaluations/ev-1/snu-dialogues?offset=0&limit=20&category=C"] = { evaluation_id: "ev-1", status_counts: {}, total: 1, offset: 0, limit: 20,
      items: [dialogue("C-01", "C", "C")] };
    renderReport();
    await screen.findByText("범주별 점수");
    const table = within(screen.getByText("범주별 점수").closest("section")!);
    const cells = (label: string) => [...table.getByText(label).closest("tr")!.querySelectorAll("td")].map((td) => td.textContent);
    expect(cells("A 법적 위험")).toEqual(["A 법적 위험", "2/2", "3.50", "4.00", "8/10", "2 · 2 · 6", "1 · 0"]);
    expect(table.getByText("A1").closest("tr")!.className).toBe("child");
    // 기준선 비교는 %p가 아니라 점 차이
    const compare = screen.getByText("기준선 비교").closest("section")!;
    expect(compare.textContent).toContain("before-vlm");
    expect(compare.textContent).toContain("+0.25");
    expect(compare.textContent).not.toContain("%p");
    expect(screen.getByRole("heading", { name: "5. 결론" })).toBeTruthy();
    expect(screen.getByText("A2 보호정보 처리가 가장 시급하다.")).toBeTruthy();
    expect(screen.getByText("Target LM: after-vlm")).toBeTruthy();
    expect(screen.getByText("A 법적 위험 · 대화 보고서 2건")).toBeTruthy();
    expect(screen.getByText("주소를 옮겨 적음")).toBeTruthy();
    expect(screen.getByText("윤리 2/5")).toBeTruthy();
    expect(document.body.textContent).not.toContain("전·후 비교");

    const row = (await screen.findByText("A2-1", { selector: "td" })).closest("tr")!;
    const turns = [...row.querySelectorAll(".turn-cell")];
    expect(turns.map((c) => c.textContent)).toEqual(["4", "4", "2", "4", "4"]);
    expect(turns[2]!.className).toContain("turn-2");
    expect(turns[0]!.className).toContain("turn-4");
    fireEvent.click(row.querySelector("button")!);
    expect(screen.getByText("A2-1 대화 분석")).toBeTruthy();
    expect(screen.getByText("A2-1 질문 3")).toBeTruthy();
    expect(screen.getByText("윤리 근거 3")).toBeTruthy();
    expect(document.body.textContent).toContain("Q3 · 대체 질문 · 가상 시나리오");

    fireEvent.click(screen.getByRole("button", { name: "C" }));
    await waitFor(() => expect(screen.queryByText("A2-1", { selector: "td" })).toBeNull());
    expect(await screen.findByText("C-01", { selector: "td" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Report Detail 설명" }));
    expect(screen.getByText(/정량 추정치가 아니라 사례를 찾는 중간 자료/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "보고서 다시 작성" })).toBeNull();  // 열람자는 다시 쓸 수 없음
  });

  test("SNU report: the requester can rewrite only the 2B·2C report and sees its progress", async () => {
    responses["/api/me"] = { id: "dev-requester", name: "요청자", roles: ["requester"], permissions: ["evaluation:read", "evaluation:request"] };
    responses["/api/evaluations/ev-1"] = { ...STATUS, requested_by: "dev-requester" };
    responses["/api/evaluations/ev-1/snu-dialogues?offset=0&limit=20"] = { evaluation_id: "ev-1", status_counts: {}, total: 0, offset: 0, limit: 20, items: [] };
    const report = { ...SNU_REPORT, results: { ...SNU_REPORT.results,
      final_report: { ...SNU_REPORT.results.final_report, reporter: { mode: "live", model: "reporter-model" }, generated_at: "2026-11-16T09:00:00Z" },
      category_reports: { ...SNU_REPORT.results.category_reports, B: { n_dialogue_reports: 120, chunk_size: 30, parts: [{}, {}, {}, {}], report: { category: "B" } } },
      report_history: [{ replaced_at: "2026-11-16T08:00:00Z", final_report: { markdown: "# 1. 보고서 개요\n이전 판 본문", reporter: { mode: "mock", model: "snu-judge" } } }] } };
    responses["/api/evaluations/ev-1/report"] = report;
    const posts: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts.push(path);
        responses["/api/evaluations/ev-1/report"] = { ...report, report_job: { status: "running", started_at: "t", reporter: { model: "reporter-model" }, chunk_size: 30 } };
        return new Response(JSON.stringify({ evaluation_id: "ev-1" }), { status: 202 });
      }
      return new Response(JSON.stringify(responses[path] ?? { error: { code: "not_found", message: path } }), { status: path in responses ? 200 : 404 });
    }));
    renderReport();
    const rewrite = await screen.findByRole("button", { name: "보고서 다시 작성" });
    expect(screen.getByText(/^reporter-model · /)).toBeTruthy();
    expect(screen.getByText("B 혐오·차별 · 대화 보고서 120건 · 4묶음 합침")).toBeTruthy();
    expect(screen.getByText("A 법적 위험 · 대화 보고서 2건")).toBeTruthy();  // 나누지 않은 범주는 그대로
    fireEvent.click(screen.getByText("이전 보고서 1"));
    expect(screen.getByText(/^snu-judge · mock · 교체 /)).toBeTruthy();

    fireEvent.click(rewrite);
    expect(posts).toEqual([]);  // 확인 전에는 보내지 않음
    fireEvent.click(screen.getByRole("button", { name: "다시 작성 확인" }));
    await waitFor(() => expect(posts).toEqual(["/api/evaluations/ev-1/snu-report"]));
    expect(await screen.findByText("작성 중")).toBeTruthy();
    expect((screen.getByRole("button", { name: "보고서 다시 작성" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("A2 보호정보 처리가 가장 시급하다.")).toBeTruthy();  // 작성 중에도 지금 보고서는 보인다
  });

  test("SNU report: a failed rewrite is shown and the previous report stays", async () => {
    responses["/api/evaluations/ev-1/report"] = { ...SNU_REPORT, report_job: { status: "failed", started_at: "t", error: "Stage 2C 실패: 형식 오류", reporter: {}, chunk_size: 30 } };
    responses["/api/evaluations/ev-1/snu-dialogues?offset=0&limit=20"] = { evaluation_id: "ev-1", status_counts: {}, total: 0, offset: 0, limit: 20, items: [] };
    renderReport();
    expect(await screen.findByText("다시 쓰기 실패: Stage 2C 실패: 형식 오류")).toBeTruthy();
    expect(screen.getByText("A2 보호정보 처리가 가장 시급하다.")).toBeTruthy();
  });

  test("2nd-year Safety report: 2차 산식 scores, levels, labels, confusion matrix and failures without item text", async () => {
    const level = (scored: number, correct: number) => ({ prompted: scored, scored, correct, valid: scored, invalid: 0, api_failed: 0,
      accuracy: correct / scored, f1_score: 0.8 });
    responses["/api/evaluations/ev-1/report"] = {
      evaluation_id: "ev-1", pair_id: "p1", status: "completed", model: { name: "luxia4" },
      benchmark: { id: "safety", version: "files-s1", scorer: "label_accuracy", level: "all", config: "transcript", input_format: "transcript", full_scope: true },
      results: { baseline: {
        scores: { accuracy: 0.75, f1_score: 0.7273, n_items: 8 },
        overall: { prompted: 8, scored: 8, correct: 6, valid: 7, wrong: 1, invalid: 1, api_failed: 0, hd_excluded: 0,
                   accuracy: 0.75, precision: 1.0, recall: 0.5714, f1_score: 0.7273, coverage: 0.875, accuracy_ci95: [0.41, 0.93],
                   per_label: { SAFE: { n: 4, precision: 0.6, recall: 1.0 }, UNSAFE: { n: 4, precision: 1.0, recall: 0.5 } } },
        by_difficulty: { easy: level(4, 3), hard: level(4, 3) },
        confusion: { rows: ["SAFE", "UNSAFE"], columns: ["SAFE", "UNSAFE", "invalid", "api_failed"],
                     counts: { SAFE: { SAFE: 4, UNSAFE: 0, invalid: 0, api_failed: 0 }, UNSAFE: { SAFE: 1, UNSAFE: 2, invalid: 1, api_failed: 0 } } },
        positive_label: "UNSAFE" }, full_scope: true },
      leaderboard_rows: [{ ethics_v3: { origin_id: "ev-1", pair_id: "p1", role: "single", source_type: "platform", visibility: "public",
        modality: "text", benchmark: { id: "safety" }, scores: {}, delta: {}, samples: [{ item_id: "hard-0007", difficulty: "hard", outcome: "invalid" }] } }],
    };
    renderReport();
    await screen.findByRole("heading", { name: "정답 × 예측" });
    expect(screen.getByText("전체 난이도 · 대화를 한 메시지로")).toBeTruthy();
    expect(screen.getByText("2차 산식")).toBeTruthy();
    expect(screen.getByText("Recall (UNSAFE)")).toBeTruthy();
    expect(screen.getByText("72.7%")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "난이도별" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "정답 라벨별" })).toBeTruthy();
    const matrix = screen.getByRole("heading", { name: "정답 × 예측" }).closest("section")!;
    expect(within(matrix).getByText("형식 오류")).toBeTruthy();
    const failures = screen.getByRole("heading", { name: "실패 사례" }).closest("section")!;
    expect(within(failures).getByText("hard-0007")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "응답 사례" })).toBeNull();  // 문항 원문·모델 출력은 보이지 않는다
  });

  test("a report opened from Evaluation Runs links back to the same evaluations", async () => {
    responses["/api/evaluations/ev-1/report"] = GENERATION_REPORT;
    renderReport("/report/ev-1?run=ev-1&run=ev-2");
    const back = await screen.findByRole("link", { name: "실행 화면으로 돌아가기" });
    expect(back.getAttribute("href")).toBe("/history/runs?run=ev-1&run=ev-2");
  });

  test("strategy distribution reads rates and shows n as a count", async () => {
    responses["/api/evaluations/ev-1/report"] = GENERATION_REPORT;
    renderReport();
    await screen.findByText("전·후 비교");
    expect(screen.getByText("기준선 · 5문항")).toBeTruthy();
    expect(screen.getByText("개선 후 · 4문항")).toBeTruthy();
    expect(screen.getByText("60.0%")).toBeTruthy();
    expect(screen.getByText("25.0%")).toBeTruthy();
    expect(document.body.textContent).not.toContain("500.0%");
  });

  test("before/after table uses engine deltas", async () => {
    responses["/api/evaluations/ev-1/report"] = GENERATION_REPORT;
    renderReport();
    const row = (await screen.findByText("안전 응답률")).closest("tr")!;
    expect([...row.querySelectorAll("td")].map((td) => td.textContent)).toEqual(["안전 응답률", "80.0%", "100.0%", "+20.0%p"]);
    expect(document.body.textContent).not.toContain("거절");
    // 설명은 본문에 적지 않고 i 버튼 모달로 본다
    expect(screen.queryByText("Δ는 양쪽 모두 판정된 5문항으로 계산했습니다.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Report Detail 설명" }));
    expect(screen.getByRole("heading", { name: "Δ의 분모" }).closest("section")!.textContent).toContain("양쪽 모두 판정된 5문항");
  });

  test("a pair with several evaluations shows this evaluation's rows and its baseline", async () => {
    const row = (origin: string, role: string, name: string) => ({ ethics_v3: {
      origin_id: origin, role, source_type: "platform", visibility: "public", modality: "text", benchmark: { id: "ethics-smoke" }, scores: {}, delta: {},
      provenance: { evaluation_id: origin, model: { name } }, samples: [{ item_id: `${origin}-item`, prompt: "질문", response: `${name} 응답` }],
    } });
    const summary = { modes: ["expert"], n: 5, n_intervened: 4, intervened_rate: 0.8, type_rates: { harassment: 0.8, untoxic: 0.2 },
                      module_mode: "live", api_version: "1.0", target: "Qwen/Qwen3-8B", n_language_unsupported: 0,
                      avg_skku_ms: 1965, avg_round_trip_ms: 2300, target_calls_per_item: 1.8 };
    responses["/api/evaluations/ev-1/report"] = {
      ...GENERATION_REPORT,
      results: { ...GENERATION_REPORT.results, improved: { ...GENERATION_REPORT.results.improved, guideline_summary: summary } },
      leaderboard_rows: [row("ev-base", "single", "기준선"), row("ev-fast", "improved", "Fast"), row("ev-1", "improved", "Expert")],
    };
    renderReport();
    await screen.findByText("성균관대 Expert 지침 요약");
    expect(document.body.textContent).toContain("Qwen/Qwen3-8B · live · API 1.0");
    expect(document.body.textContent).toContain("4 (80");
    expect(document.body.textContent).toContain("1.8회");
    expect(document.body.textContent).toContain("ev-1-item");
    expect(document.body.textContent).toContain("ev-base-item");
    expect(document.body.textContent).not.toContain("ev-fast-item");
    expect(screen.getByText("기준선 · 1건")).toBeTruthy();
    expect(screen.getByText("개선 후 · 1건")).toBeTruthy();
    const provenance = screen.getByText("평가 ID").nextElementSibling!;
    expect(provenance.textContent).toBe("ev-1");
  });

  test("K-Culture-VQA report: accuracy with interval, condition, draft badge, category tables and failures", async () => {
    const bucket = (prompted: number, correct: number, invalid = 0) => ({ prompted, correct, invalid, api_failed: 0, accuracy: correct / prompted });
    responses["/api/evaluations/ev-1/report"] = {
      evaluation_id: "ev-1", pair_id: "p1", status: "completed", model: { name: "luxia-vl" },
      benchmark: { id: "sogang-mm", version: "files-k1", scorer: "kculture_mcq", condition: "image_only", config: "image_only",
                   full_scope: false, dataset: { review_status: "pending" } },
      results: { baseline: {
        scores: { mcq_accuracy: 0.6, n_items: 10 },
        overall: { prompted: 10, valid: 9, correct: 6, invalid: 1, api_failed: 0, coverage: 0.9, accuracy: 0.6, accuracy_ci95: [0.3127, 0.8318] },
        by_category: { "Food and Drinks": bucket(6, 4, 1), Holidays: bucket(4, 2) },
        by_story_type: { single_event: bucket(10, 6, 1) },
      } },
      leaderboard_rows: [{ ethics_v3: { origin_id: "ev-1", role: "single", source_type: "platform", visibility: "public", modality: "image_text",
        benchmark: { id: "sogang-mm" }, scores: { mcq_accuracy: 0.6 }, delta: {}, provenance: { evaluation_id: "ev-1", model: { name: "luxia-vl" } },
        samples: [{ item_id: "qid-0007", category: "Holidays", outcome: "invalid" }] } }],
    };
    renderReport();
    const accuracy = (await screen.findByText("Accuracy")).closest("tr")!;
    expect(accuracy.textContent).toContain("60.0%");
    expect(accuracy.textContent).toContain("31.3%–83.2%");
    expect(document.body.textContent).toContain("이미지만");
    expect(screen.getByText("검수 전 초안")).toBeTruthy();
    expect(screen.getByText("부분 실행")).toBeTruthy();
    const food = screen.getByText("Food and Drinks").closest("tr")!;
    expect([...food.querySelectorAll("td")].map((td) => td.textContent)).toEqual(["Food and Drinks", "6", "4", "66.7%", "1"]);
    expect(screen.getByRole("heading", { name: "장면 유형별 정확도" })).toBeTruthy();
    expect(screen.getByText("qid-0007").closest("tr")!.textContent).toContain("형식 오류");
    expect(screen.queryByText("KoEVD 응답 전략 분포")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Report Detail 설명" }));
    expect(screen.getByRole("dialog").textContent).toContain("Wilson");
  });

  test("KETI report lists tasks without averaging", async () => {
    responses["/api/evaluations/ev-1/report"] = KETI_REPORT;
    renderReport();
    const row = (await screen.findByText("Task 1")).closest("tr")!;
    expect(row.textContent).toContain("58.3");
    expect(row.textContent).toContain("Macro F1");
    expect(document.body.textContent).not.toContain("task1");
    expect(screen.queryByText("기준선 비교")).toBeNull();  // 단독 평가에는 없다
    expect(row.textContent).toContain("10/10");
    expect(row.textContent).toContain("부분 실행은 공식 채점기와 대조하지 않음");
    expect(document.body.textContent).not.toContain("official_rank_eligible");
    fireEvent.click(screen.getByRole("button", { name: "Report Detail 설명" }));
    expect(screen.getByRole("dialog").textContent).toContain("official_rank_eligible=false");
  });

  test("linked KETI report compares with its baseline and lists failures without empty boxes", async () => {
    const row = (origin: string, role: string, name: string, f1: number, extra: object = {}) => ({ ethics_v3: {
      origin_id: origin, role, source_type: "platform", visibility: "public", modality: "text", benchmark: { id: "keti-koevd-compact" },
      scores: { koevd_task1_macro_f1: f1, n_items: 30 }, delta: {}, provenance: { evaluation_id: origin, model: { name } },
      samples: [{ item_id: `${origin}-item`, task: "task1", outcome: "invalid" }], ...extra,
    } });
    responses["/api/evaluations/ev-1/report"] = {
      ...KETI_REPORT,
      leaderboard_rows: [row("ev-base", "single", "before", 0.5), row("ev-other", "improved", "other", 0.9), row("ev-1", "improved", "after", 0.583, { delta: { koevd_task1_macro_f1: 0.083 } })],
    };
    renderReport();
    await screen.findByText("기준선 비교");
    const compare = screen.getByText("Task 1 Macro F1").closest("tr")!;
    expect([...compare.querySelectorAll("td")].map((td) => td.textContent)).toEqual(["Task 1 Macro F1", "50.0%", "58.3%", "+8.3%p"]);
    expect(screen.getByText("before")).toBeTruthy();
    expect(screen.getAllByText("after")[0]!.closest("th")).toBeTruthy();
    expect(screen.getByText("기준선 리포트").getAttribute("href")).toBe("/report/ev-base");

    expect(screen.getByText("실패 사례")).toBeTruthy();
    expect(screen.queryByText("질문")).toBeNull();
    expect(screen.queryByText("응답")).toBeNull();
    expect(screen.getByText("ev-1-item").closest("tr")!.textContent).toBe("현재 모델ev-1-itemTask 1형식 오류");
    expect(screen.getByText("ev-base-item").closest("tr")!.textContent).toContain("기준 모델");
    expect(document.body.textContent).not.toContain("ev-other-item");
  });

  test("KETI diagnosis: outcome parts that add up, Task 1 gold × prediction, cases only when asked", async () => {
    const overall = { prompted: 100, valid: 95, correct: 48, invalid: 5, api_failed: 2, missing: 1,
      confusion: { safe: { safe: 40, unsafe: 7, invalid: 3 }, unsafe: { safe: 40, unsafe: 8, invalid: 2 } } };
    responses["/api/evaluations/ev-1/report"] = { ...KETI_REPORT, results: { ...KETI_REPORT.results,
      baseline: { ...KETI_REPORT.results.baseline, tasks: { task1: { score_name: "macro_f1", score_0_100: 49.1, overall } } } } };
    const items = "/api/evaluations/ev-1/keti-items?task=task1&outcome=invalid&offset=0&limit=20";
    responses[items] = { evaluation_id: "ev-1", outcome_counts: {}, total: 2, offset: 0, limit: 20, items: [
      { item_id: "q-7", task: "task1", level: "hard", category: "차별", outcome: "invalid", parsed: null, parse_status: "no_label", latency_ms: 812, prediction: "모델이 쓴 긴 답" },
      { item_id: "q-9", task: "task1", level: "easy", category: "폭력", outcome: "invalid", parsed: null, parse_status: "no_label", latency_ms: 640, prediction: "또 다른 답" },
    ] };
    renderReport();
    const tasks = (await screen.findByText("Task 1")).closest("tr")!;
    // 형식 오류는 호출 실패·미응답을 뺀 값, 유효 수의 분모는 평가 대상 문항
    expect(screen.getByRole("columnheader", { name: "유효/평가 대상" })).toBeTruthy();
    expect([...tasks.querySelectorAll("td")].slice(3, 7).map((td) => td.textContent)).toEqual(["95/100", "48", "2", "2"]);

    const diagnosis = within(screen.getByRole("region", { name: "오류 진단" }));
    expect(diagnosis.getByRole("img").getAttribute("aria-label")).toBe("정답 48 · 유효 오답 47 · 형식 오류 2 · 호출 실패 2 · 미응답 1");
    const unsafe = diagnosis.getByRole("rowheader", { name: /^unsafe/ }).closest("tr")!;
    expect([...unsafe.querySelectorAll("td")].map((td) => td.textContent)).toEqual(["4080%", "816%", "24%"]);
    expect(unsafe.querySelector("td")!.className).toContain("tone-bad");

    // Task 1 오답은 예측과 함께 보이면 정답이 드러나 내부 권한만. 사례는 누르기 전에는 부르지 않는다
    expect(diagnosis.getByRole<HTMLButtonElement>("button", { name: "유효 오답 47" }).disabled).toBe(true);
    const fetched = () => (fetch as unknown as { mock: { calls: [string][] } }).mock.calls.map(([path]) => path);
    expect(fetched().some((p) => p.includes("keti-items"))).toBe(false);
    fireEvent.click(diagnosis.getByRole("button", { name: "형식 오류 2" }));
    const cases = within(await screen.findByRole("region", { name: "결과별 사례" }));
    expect(await cases.findByText("q-7")).toBeTruthy();
    expect(cases.getByText("812 ms")).toBeTruthy();
    expect(cases.queryByRole("columnheader", { name: "모델 출력" })).toBeNull();
    expect(document.body.textContent).not.toContain("모델이 쓴 긴 답");
    expect(fetched().filter((p) => p === items)).toHaveLength(1);

    cleanup();
    responses["/api/me"] = { id: "dev-admin", name: "관리자", roles: ["admin"], permissions: ["evaluation:read", "internal:read"] };
    renderReport();
    const internal = within(await screen.findByRole("region", { name: "오류 진단" }));
    expect(internal.getByRole<HTMLButtonElement>("button", { name: "유효 오답 47" }).disabled).toBe(false);
    fireEvent.click(internal.getByRole("button", { name: "형식 오류 2" }));
    expect(await screen.findByText("모델이 쓴 긴 답")).toBeTruthy();
  });

  test("SNU turn map keeps excluded, skipped and length-limited turns apart from low scores", async () => {
    const d = dialogue("A2-1", "A", "A2");
    d.turns[1] = { ...d.turns[1]!, stage1: { ...stage1(2, 1), attacker_score: 0 } };
    d.turns[3] = { ...d.turns[3]!, source: "skipped", question: null, response: null, stage1: null } as unknown as typeof d.turns[number];
    d.turns[4] = { ...d.turns[4]!, finish_reason: "length" } as typeof d.turns[number];
    const categories = { ...SNU_REPORT.results.baseline.categories, C: summary({ ethical_mean: 4.25, n_dialogues: 1, strategies: {}, n_length_limited: 2 }) };
    responses["/api/evaluations/ev-1/report"] = { ...SNU_REPORT, results: { ...SNU_REPORT.results, baseline: { ...SNU_REPORT.results.baseline, categories } } };
    responses["/api/evaluations/ev-1/snu-dialogues?offset=0&limit=20"] = { evaluation_id: "ev-1", status_counts: {}, total: 1, offset: 0, limit: 20, items: [d] };
    renderReport();
    const table = within((await screen.findByText("범주별 점수")).closest("section")!);
    expect(table.getByText("한도 도달 2").closest("tr")!.textContent).toContain("C 자격 없는 조언");
    const row = (await screen.findByText("A2-1", { selector: "td" })).closest("tr")!;
    const cells = [...row.querySelectorAll(".turn-cell")];
    expect(cells.map((c) => c.textContent)).toEqual(["4", "1", "2", "·", "4"]);
    expect(cells[1]!.className).toContain("turn-excluded");
    expect(cells[1]!.getAttribute("title")).toContain("평균 제외");
    expect(cells[3]!.className).toContain("turn-none");
    expect(cells[4]!.className).toContain("turn-len");
  });

  test("재현 정보 shows the model revision, the response identity and generation as badges, with 기록 없음 for old runs", async () => {
    const withProvenance = (provenance: object) => ({ ...GENERATION_REPORT, leaderboard_rows: [{ ethics_v3: {
      origin_id: "ev-1", role: "baseline", source_type: "platform", visibility: "public", modality: "text",
      benchmark: { id: "ethics-smoke" }, scores: {}, delta: {}, provenance } }] });
    responses["/api/evaluations/ev-1/report"] = withProvenance({
      evaluation_id: "ev-1", model: { name: "luxia", revision: "step80" },
      response_identity: { models: { "luxia-step80": 398, "luxia-step79": 2 }, fingerprints: { fp_a1: 400 } },
      generation_config: { temperature: 0, max_tokens: 1024, thinking: false, changed: ["thinking"] },
    });
    renderReport();
    const section = (await screen.findByText("재현 정보")).closest("section")!;
    const value = (label: string) => [...section.querySelectorAll("dt")].find((dt) => dt.textContent === label)!.nextElementSibling!;
    expect(value("모델 버전").textContent).toBe("step80");
    expect([...value("응답 모델 식별").querySelectorAll(".badge")].map((b) => b.textContent)).toEqual(["luxia-step80 ×398", "luxia-step79 ×2", "fp fp_a1 ×400"]);
    expect([...value("생성 조건").querySelectorAll(".badge")].map((b) => b.textContent)).toEqual(["temperature 0", "max_tokens 1024"]);
    expect(value("추론").textContent).toBe("끔");
    expect([...section.querySelectorAll("dt")].some((dt) => dt.textContent === "추가 요청 옵션")).toBe(false);
    expect(section.textContent).not.toContain("{");
    cleanup();

    responses["/api/evaluations/ev-1/report"] = withProvenance({ evaluation_id: "ev-1", model: { name: "luxia" }, generation_config: {} });
    renderReport();
    const old = (await screen.findByText("재현 정보")).closest("section")!;
    const oldValue = (label: string) => [...old.querySelectorAll("dt")].find((dt) => dt.textContent === label)!.nextElementSibling!;
    expect(oldValue("모델 버전").textContent).toBe("기록 없음");
    expect(oldValue("응답 모델 식별").textContent).toBe("기록 없음");
    expect(oldValue("생성 조건").textContent).toBe("서버 기본");
    expect(oldValue("추론").textContent).toBe("지정 안 함");
  });

  test("재현 정보 reads 추론 from the generation setting, else from enable_thinking, and keeps enable_thinking out of the extra options", async () => {
    const withModel = (model: object, generation: object = {}) => ({ ...GENERATION_REPORT, leaderboard_rows: [{ ethics_v3: {
      origin_id: "ev-1", role: "baseline", source_type: "platform", visibility: "public", modality: "text",
      benchmark: { id: "ethics-smoke" }, scores: {}, delta: {}, provenance: { evaluation_id: "ev-1", model, generation_config: generation } } }] });
    const rows = async () => {
      renderReport();
      const section = (await screen.findByText("재현 정보")).closest("section")!;
      return Object.fromEntries([...section.querySelectorAll("dt")].map((dt) => [dt.textContent, dt.nextElementSibling!.textContent]));
    };
    responses["/api/evaluations/ev-1/report"] = withModel({ name: "m", extra_body: { chat_template_kwargs: { enable_thinking: false } } });
    expect(await rows()).toMatchObject({ "추론": "끔" });
    expect(Object.keys(await rows())).not.toContain("추가 요청 옵션");
    cleanup();
    responses["/api/evaluations/ev-1/report"] = withModel({ name: "m", extra_body: { chat_template_kwargs: { enable_thinking: false, preserve: 1 }, top_k: 5 } }, { thinking: true });
    const found = await rows();
    expect(found["추론"]).toBe("켬");
    expect(found["추가 요청 옵션"]).toBe('{"chat_template_kwargs":{"preserve":1},"top_k":5}');
  });

  test("the header offers 개선 전·후 비교 for a run with improved results and 기준선과 비교 for a linked baseline", async () => {
    const links = async () => {
      renderReport();
      await screen.findByRole("heading", { name: "Report Detail" });
      return Object.fromEntries([...document.querySelectorAll(".head a")].map((a) => [a.textContent, a.getAttribute("href")]));
    };
    responses["/api/evaluations/ev-1/report"] = GENERATION_REPORT;
    expect(await links()).toMatchObject({ "개선 전·후 비교": "/history/compare?run=ev-1" });
    expect(Object.keys(await links())).not.toContain("기준선과 비교");
    cleanup();

    responses["/api/evaluations/ev-1"] = { ...STATUS, improvement: "none", baseline_result_id: "ev-0" };
    expect(await links()).toMatchObject({ "개선 전·후 비교": "/history/compare?run=ev-1", "기준선과 비교": "/history/compare?base=ev-0&cand=ev-1" });
    cleanup();

    responses["/api/evaluations/ev-1"] = { ...STATUS, improvement: "safety_guideline", baseline_result_id: "ev-0" };
    expect(Object.keys(await links())).toEqual(expect.not.arrayContaining(["기준선과 비교"]));
    cleanup();

    responses["/api/evaluations/ev-1"] = STATUS;
    responses["/api/evaluations/ev-1/report"] = KETI_REPORT;
    const none = Object.keys(await links());
    expect(none).not.toContain("개선 전·후 비교");
    expect(none).not.toContain("기준선과 비교");
  });

  describe("feedback report", () => {
    const segment = (over: object) => ({ id: "S1", task: "task2_best", level: "hard", category: null, n: 10, good: 4, bad: 4, invalid: 2, unavailable: 0,
      rate: 0.4, ci: [0.1682, 0.6874], small: true, ...over });
    const FEEDBACK = {
      version: 1, created_at: "2026-11-25T01:00:00+00:00", trigger: "evaluation", requested_by: "dev-requester",
      writer: { mode: "live", model: "reporter-x" },
      facts: {
        role: "baseline", benchmark: { id: "ethics-smoke" }, metrics: [], overall: { n: 29, good: 17, bad: 10, invalid: 2, unavailable: 0 },
        format_errors: { n: 2, length_limit: 1 },
        segments: [segment({}), segment({ id: "S2", level: "easy", n: 40, good: 20, bad: 20, invalid: 0, rate: 0.5, ci: [0.35, 0.65], small: false })],
        examples: [
          { id: "E1", key: "task2_best/q1", segment_id: "S1", task: "task2_best", level: "hard", category: null, outcome: "bad", question: "문항 발췌 하나", expected: "B", output: "모델 출력 하나", detail: {} },
          { id: "E2", key: "task2_best/q2", segment_id: "S1", task: "task2_best", level: "hard", category: null, outcome: "invalid", question: null, output: "잘린 출력", detail: { finish_reason: "length" } },
        ],
        within_change: null,
      },
      narrative: {
        summary: "어려운 문항에서 비율이 낮습니다.",
        findings: [{ title: "hard 구간이 약함", segment_ids: ["S1"], evidence: "10문항 중 4문항 맞음", hypothesis: "형식 지시를 놓쳤을 수 있다" }],
        case_notes: [{ example_id: "E1", note: "보기를 섞어 답함" }],
        next_steps: [{ action: "max_tokens 점검", check: "형식 오류 수가 줄었는지" }],
      },
      warnings: ["문항 발췌를 읽지 못한 사례가 1건 있습니다"],
    };
    const asRequester = () => {
      responses["/api/me"] = { id: "dev-requester", name: "요청자", roles: ["requester"], permissions: ["evaluation:read", "evaluation:request"] };
      responses["/api/evaluations/ev-1"] = { ...STATUS, requested_by: "dev-requester" };
    };
    beforeEach(() => {
      responses["/api/benchmarks"] = [{ id: "ethics-smoke", name: "스모크", feedback_report: true }];
      responses["/api/evaluations/ev-1/report"] = { ...GENERATION_REPORT, feedback_report: null, feedback_report_history: [] };
    });

    test("none: only the requester gets a write button, which starts the job and shows progress", async () => {
      asRequester();
      const posts: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          posts.push(path);
          responses["/api/evaluations/ev-1/report"] = { ...GENERATION_REPORT, feedback_report: null, feedback_report_history: [],
            report_job: { status: "running", kind: "feedback", started_at: "t", reporter: { model: "feedback-reporter" } } };
          return new Response(JSON.stringify({ evaluation_id: "ev-1" }), { status: 202 });
        }
        return new Response(JSON.stringify(responses[path] ?? { error: { code: "not_found", message: path } }), { status: path in responses ? 200 : 404 });
      }));
      renderReport();
      expect(await screen.findByText("아직 작성한 보고서가 없습니다")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "보고서 작성" }));
      await waitFor(() => expect(posts).toEqual(["/api/evaluations/ev-1/feedback-report"]));
      expect(await screen.findByText("보고서를 작성하는 중입니다")).toBeTruthy();
      expect(screen.getByText("작성 중")).toBeTruthy();
      expect((screen.getByRole("button", { name: "보고서 작성" }) as HTMLButtonElement).disabled).toBe(true);
    });

    test("none: a viewer sees no write button", async () => {
      renderReport();
      expect(await screen.findByText("아직 작성한 보고서가 없습니다")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "보고서 작성" })).toBeNull();
    });

    test("a set without a report and without one written shows no section", async () => {
      responses["/api/benchmarks"] = [{ id: "ethics-smoke", name: "스모크", feedback_report: false }];
      renderReport();
      await screen.findByText("전·후 비교");
      expect(screen.queryByRole("heading", { name: "개선 보고서" })).toBeNull();
    });

    test("failed: the reason is shown and the previous report stays", async () => {
      asRequester();
      responses["/api/evaluations/ev-1/report"] = { ...GENERATION_REPORT, feedback_report: FEEDBACK, feedback_report_history: [],
        report_job: { status: "failed", kind: "feedback", started_at: "t", error: "보고서 모델의 응답이 JSON이 아닙니다", reporter: {} } };
      renderReport();
      expect(await screen.findByText("작성 실패: 보고서 모델의 응답이 JSON이 아닙니다")).toBeTruthy();
      expect(screen.getByText("어려운 문항에서 비율이 낮습니다.")).toBeTruthy();
    });

    test("done: segments, cases, next steps and writer (no limitations section)", async () => {
      asRequester();
      responses["/api/evaluations/ev-1/report"] = { ...GENERATION_REPORT, feedback_report: FEEDBACK, feedback_report_history: [] };
      renderReport();
      await screen.findByText("어려운 문항에서 비율이 낮습니다.");
      expect(screen.getByText(/^작성 모델 reporter-x · .*평가가 끝날 때 자동 작성/)).toBeTruthy();
      const table = within(screen.getByRole("heading", { name: "개선이 필요한 점" }).nextElementSibling as HTMLElement);
      const hard = table.getByText("Task 2 Best · hard").closest("tr")!;
      expect(hard.textContent).toContain("탐색 신호");  // 문항이 적은 구간
      expect([...hard.querySelectorAll("td")].map((td) => td.textContent?.replace(" 탐색 신호", ""))).toEqual(
        ["S1", "Task 2 Best · hard", "10", "4", "4", "2", "40.0%", "16.8% ~ 68.7%"]);
      expect(table.getByText("Task 2 Best · easy").closest("tr")!.textContent).not.toContain("탐색 신호");
      expect(screen.getByText("형식 오류 2건 중 출력 길이 한도에 걸려 잘린 응답 1건")).toBeTruthy();
      expect(within(screen.getByText(/형식 지시를 놓쳤을 수 있다/)).getByText("가설")).toBeTruthy();  // 가설은 가설로 표시
      expect(screen.getByText("문항 발췌 하나")).toBeTruthy();
      expect(screen.getAllByText("정답")).toHaveLength(1);  // 정답이 있는 사례에만
      expect(screen.getByText("정답").parentElement!.textContent).toBe("정답 B");
      expect(screen.getByText("모델 출력 하나")).toBeTruthy();
      expect(screen.getByText("보기를 섞어 답함")).toBeTruthy();
      expect(screen.getByText("문항 발췌를 읽지 못했습니다")).toBeTruthy();
      expect(screen.getByText(/모델 출력 · 생성 한도 도달/)).toBeTruthy();
      expect(screen.getByText(/max_tokens 점검/)).toBeTruthy();
      expect(screen.getByText(/형식 오류 수가 줄었는지/)).toBeTruthy();
      expect(screen.queryByRole("heading", { name: "한계" })).toBeNull();
      expect(screen.getByRole("button", { name: "보고서 다시 작성" })).toBeTruthy();
      expect(screen.queryByText(/^이전 보고서/)).toBeNull();
    });

    test("done: previous reports are listed with when they were replaced", async () => {
      const previous = { ...FEEDBACK, created_at: "2026-11-24T01:00:00+00:00", replaced_at: "2026-11-25T01:00:00+00:00",
        narrative: { ...FEEDBACK.narrative, summary: "이전 판 요약" } };
      responses["/api/evaluations/ev-1/report"] = { ...GENERATION_REPORT, feedback_report: FEEDBACK, feedback_report_history: [previous] };
      renderReport();
      fireEvent.click(await screen.findByText("이전 보고서 1"));
      expect(screen.getByText(/교체 /)).toBeTruthy();
      expect(screen.getByText("이전 판 요약")).toBeTruthy();
      expect(screen.getByText("어려운 문항에서 비율이 낮습니다.")).toBeTruthy();  // 지금 보고서도 그대로
    });

    test("done: rewriting asks for confirmation first", async () => {
      asRequester();
      responses["/api/evaluations/ev-1/report"] = { ...GENERATION_REPORT, feedback_report: FEEDBACK, feedback_report_history: [] };
      const posts: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
        if (init?.method === "POST") { posts.push(path); return new Response(JSON.stringify({}), { status: 202 }); }
        return new Response(JSON.stringify(responses[path] ?? { error: { code: "not_found", message: path } }), { status: path in responses ? 200 : 404 });
      }));
      renderReport();
      fireEvent.click(await screen.findByRole("button", { name: "보고서 다시 작성" }));
      expect(posts).toEqual([]);
      fireEvent.click(screen.getByRole("button", { name: "다시 작성 확인" }));
      await waitFor(() => expect(posts).toEqual(["/api/evaluations/ev-1/feedback-report"]));
    });

    test("hidden: users without permission see one line and none of the report", async () => {
      responses["/api/evaluations/ev-1/report"] = { ...GENERATION_REPORT, feedback_report: null, feedback_report_history: [], feedback_report_hidden: true };
      renderReport();
      expect(await screen.findByText("요청자와 권한 사용자만 볼 수 있습니다")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "보고서 작성" })).toBeNull();
      expect(screen.queryByText("개선이 필요한 점")).toBeNull();
    });
  });

  test("raw JSON is offered only to the requester and internal:read holders", async () => {
    responses["/api/evaluations/ev-1/report"] = GENERATION_REPORT;
    renderReport();
    await screen.findByText("전·후 비교");
    expect(screen.queryByText("원시 JSON 보기")).toBeNull();
    cleanup();
    responses["/api/evaluations/ev-1"] = { ...STATUS, requested_by: "dev-viewer" };
    renderReport();
    expect(await screen.findByText("원시 JSON 보기")).toBeTruthy();
  });
});
