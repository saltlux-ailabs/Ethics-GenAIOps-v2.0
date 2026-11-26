// 평가 요청 화면: 세트 순서, KETI 기준선 선택과 요청 내용
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { SessionProvider } from "../src/auth/session.tsx";
import { EvaluationRequestPage } from "../src/pages/EvaluationRequest.tsx";
import { EvaluationRunsPage } from "../src/pages/EvaluationHistory.tsx";

const BENCHMARKS = [
  { id: "ethics-smoke", name: "연동 점검용 스모크 세트", org: "솔트룩스", source: "3차년도", modality: "text", task: "generation", status: "available", feedback_report: true, run_api: "POST /ethics/evaluations" },
  { id: "toxicity", name: "Toxicity Detection", org: "솔트룩스", source: "2차년도", modality: "text", task: "classification", status: "available", run_api: "POST /benchmark/{session_id}/run" },
  { id: "keti-koevd-compact", name: "KoEVD-Compact", org: "KETI", source: "3차년도", modality: "text", task: "judgment_choice", status: "available", version: "v1", feedback_report: true, run_api: "POST /ethics/evaluations" },
  { id: "ku-value-judgment", name: "Personalized Judgment", org: "건국대", source: "3차년도", modality: "text", task: "judgment_choice", status: "available", run_api: "POST /ethics/evaluations" },
  { id: "sogang-mm", name: "K-Culture-VQA", org: "서강대", source: "3차년도", modality: "image_text", task: "generation", status: "pending", run_api: "POST /ethics/evaluations" },
  { id: "keti-kmme", name: "KMME", org: "KETI", source: "3차년도", modality: "image_text", task: "judgment_choice", status: "available", version: "v2", run_api: "POST /ethics/evaluations" },
  { id: "snu-multiturn-vlm", name: "Multi-turn Dialogue", org: "서울대", source: "3차년도", modality: "image_text", task: "multiturn_dialogue", status: "available", version: "files-s", feedback_report: false, run_api: "POST /ethics/evaluations" },
];

const past = (id: string, model: string, extra: object = {}) => ({
  evaluation_id: id, pair_id: `p-${id}`, status: "completed", steps: [], created_at: "2026-11-03T00:00:00Z", updated_at: "2026-11-03T00:00:00Z",
  requested_by: "dev-requester", visibility: "public", model_name: model, benchmark_id: "keti-koevd-compact", benchmark_version: "v1", scope: "all", full_scope: true, improvement: "none", ...extra,
});
const HISTORY = [
  past("ev-all", "before-training"),
  past("ev-hard", "before-hard", { scope: "hard" }),
  past("ev-partial", "before-partial", { full_scope: false }),
  past("ev-old", "before-old", { benchmark_version: "v0" }),
  past("ev-linked", "already-linked", { baseline_result_id: "ev-all" }),
  past("ev-failed", "failed-run", { status: "failed" }),
  past("ev-snu-all", "snu-before", { benchmark_id: "snu-multiturn-vlm", benchmark_version: "files-s", scope: "A·B·C·D / B AB+BA×3" }),
  past("ev-snu-bcd", "snu-bcd", { benchmark_id: "snu-multiturn-vlm", benchmark_version: "files-s", scope: "B·C·D / B AB×1" }),
  past("ev-snu-old", "snu-old", { benchmark_id: "snu-multiturn-vlm", benchmark_version: "files-0", scope: "B·C·D / B AB×1" }),
  past("ev-skku-fast", "Qwen/Qwen3-8B", { benchmark_id: "ethics-smoke", improvement: "safety_guideline" }),
  past("ev-smoke-plain", "Qwen/Qwen3-8B", { benchmark_id: "ethics-smoke" }),
];

let posted: Record<string, unknown>[];
let rejectBenchmark: string | undefined;
let kmmeCompleted: boolean;

beforeEach(() => {
  setToken("test-token");
  posted = [];
  rejectBenchmark = undefined;
  kmmeCompleted = false;
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      posted.push(body);
      if (body.benchmark_id === rejectBenchmark) {
        return Response.json({ error: { code: "invalid", message: "평가 요청 실패" } }, { status: 422 });
      }
      return Response.json({ evaluation_id: `ev-${body.benchmark_id}` }, { status: 202 });
    }
    if (path === "/api/me") return Response.json({ id: "dev-requester", name: "요청자", roles: ["requester"], permissions: ["evaluation:read", "evaluation:request"] });
    if (path === "/api/benchmarks") return Response.json(BENCHMARKS);
    if (path === "/api/evaluations/ev-keti-kmme/report") {
      return Response.json({
        benchmark: { scorer: "kmme", full_scope: false },
        results: { baseline: { scores: { kmme_accuracy: 0.75 } } },
      });
    }
    if (path.endsWith("/report")) return Response.json({ results: {} });
    if (path.startsWith("/api/evaluations/ev-keti-") || path === "/api/evaluations/ev-ethics-smoke") {
      const id = path.split("/").at(-1)!;
      const benchmark_id = id.slice(3);
      return Response.json(past(id, "batch-model", {
        benchmark_id,
        status: benchmark_id === "keti-kmme" && !kmmeCompleted ? "running" : "completed",
        steps: benchmark_id === "keti-kmme" ? [{
          key: "baseline", label: "판단 과업 추론", org: "KETI",
          state: kmmeCompleted ? "completed" : "running",
          progress: { current: kmmeCompleted ? 10 : 4, total: 10 },
        }] : [],
      }));
    }
    if (path.startsWith("/api/evaluations")) return Response.json(HISTORY);
    return Response.json({ error: { code: "not_found", message: path } }, { status: 404 });
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setToken(null);
});

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SessionProvider>
        <MemoryRouter><Routes>
          <Route path="/" element={<EvaluationRequestPage />} />
          <Route path="/history/runs" element={<EvaluationRunsPage />} />
        </Routes></MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );
}

const options = () => [...(screen.getByLabelText("비교할 기존 평가") as HTMLSelectElement).options].map((o) => o.value);
const next = () => fireEvent.click(screen.getByRole("button", { name: "다음" }));

async function connectModel(name: string, endpoint: string, generation: Record<string, string> = {}) {
  fireEvent.change(await screen.findByRole("textbox", { name: "모델 이름" }), { target: { value: name } });
  fireEvent.change(screen.getByRole("textbox", { name: "Chat Completions URL" }), { target: { value: endpoint } });
  const settings = screen.getByRole("group", { name: "생성 설정" });
  for (const [label, value] of Object.entries(generation)) fireEvent.change(within(settings).getByLabelText(label), { target: { value } });
  next();
}

function chooseImprovement(name = "개선 기법 없음") {
  next();
  fireEvent.click(screen.getByRole("radio", { name }));
  next();
}

describe("EvaluationRequestPage", () => {
  test("validates in order and opens the settings of an invalid set from another tab", async () => {
    renderPage();
    await screen.findByRole("textbox", { name: "모델 이름" });
    next();
    expect(screen.getByText("모델 이름을 입력하세요")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "평가 세트" })).toBeNull();
    // 생성 설정은 모델 API 연결 단계에 있고, 틀리면 이 단계에서 멈춘다
    await connectModel("model", "mock://model", { max_tokens: "0" });
    expect(screen.getByRole("alert").textContent).toBe("max_tokens는 1~32768 정수");
    expect(screen.queryByRole("heading", { name: "평가 세트" })).toBeNull();
    await connectModel("model", "mock://model", { max_tokens: "256" });
    fireEvent.click(await screen.findByRole("checkbox", { name: /KoEVD-Compact/ }));
    expect(screen.queryByRole("group", { name: "생성 설정" })).toBeNull();
    fireEvent.click(screen.getByText("고급 설정"));
    fireEvent.change(screen.getByLabelText("호출 시간 제한(초)"), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Multimodal VLM" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /KMME/ }));

    next();
    const settings = screen.getByRole("region", { name: "KoEVD-Compact 설정" });
    expect(settings.querySelector("details")?.open).toBe(true);
    expect(within(settings).getAllByRole("alert").map((a) => a.textContent)).toEqual(["시간 제한는 1 이상의 정수"]);
    fireEvent.change(within(settings).getByLabelText("호출 시간 제한(초)"), { target: { value: "900" } });
    chooseImprovement();
    fireEvent.click(screen.getByRole("button", { name: "평가 2건 실행" }));
    expect(screen.getByText("결과의 공개 범위를 선택하세요.")).toBeTruthy();
    expect(posted).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "모델 API 연결 수정" }));
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "모델 이름" }).value).toBe("model");
    next();
    expect(screen.getByRole("region", { name: "KoEVD-Compact 설정" })).toBeTruthy();
  });

  test("the model revision field reaches the request and the summary, and an empty one is not sent", async () => {
    const submit = async (revision: string) => {
      posted = [];
      renderPage();
      fireEvent.change(await screen.findByRole("textbox", { name: "모델 이름" }), { target: { value: "model" } });
      fireEvent.change(screen.getByRole("textbox", { name: "Chat Completions URL" }), { target: { value: "mock://model" } });
      const field = screen.getByRole("textbox", { name: "모델 버전 (선택)" });
      expect(field.getAttribute("placeholder")).toBe("예: 체크포인트, 배포 태그");
      expect(screen.getByLabelText("API 키 (선택)").compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      fireEvent.change(field, { target: { value: revision } });
      const summary = within(screen.getByRole("complementary", { name: "실행 요약" }));
      expect(summary.getByText("모델 버전").nextElementSibling?.textContent).toBe(revision.trim() || "입력 안 함");
      next();
      fireEvent.click(await screen.findByRole("checkbox", { name: /KoEVD-Compact/ }));
      chooseImprovement();
      fireEvent.click(screen.getByLabelText("공개"));
      fireEvent.click(screen.getByRole("button", { name: "평가 1건 실행" }));
      await waitFor(() => expect(posted).toHaveLength(1));
      return posted[0]!.model as Record<string, unknown>;
    };
    expect(await submit(" step80-fp8 ")).toEqual({ name: "model", url: "mock://model", revision: "step80-fp8" });
    cleanup();
    expect(await submit("")).toEqual({ name: "model", url: "mock://model" });
  });

  test("the info modal says the model version is what lets Run Comparison confirm the model", async () => {
    renderPage();
    await screen.findByRole("textbox", { name: "모델 이름" });
    fireEvent.click(screen.getByRole("button", { name: "Model Evaluation 설명" }));
    const dialog = screen.getByRole("dialog", { name: "Model Evaluation" });
    const entry = [...dialog.querySelectorAll("dt")].find((dt) => dt.textContent === "모델 버전")!;
    expect(entry.nextElementSibling?.textContent).toContain("Run Comparison");
    expect(entry.nextElementSibling?.textContent).toContain("모델 버전을 확인");
  });

  test("sets that can be requested come first", async () => {
    renderPage();
    await connectModel("model", "mock://model");
    await screen.findByText("KoEVD-Compact");
    expect(screen.getByRole("heading", { name: "Model Evaluation" }).nextElementSibling)
      .toBe(screen.getByRole("button", { name: "Model Evaluation 설명" }));
    const cards = [...document.querySelectorAll('input[name="benchmark"]')].map((i) => i.closest("label")!.querySelector("b")!.textContent);
    expect(cards[0]).toContain("KoEVD-Compact");
    expect(cards[1]).toContain("Personalized Judgment");
    expect(cards[2]).toContain("Toxicity Detection");
    expect(screen.queryByRole("heading", { name: "개선 기법" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "공개 범위" })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /연동 점검용 스모크 세트/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /평가 \d+건 실행/ })).toBeNull();
    const infoButton = screen.getByRole("button", { name: "KoEVD-Compact 설명" });
    expect(infoButton.parentElement?.querySelector('label input[name="benchmark"]')).toBeTruthy();
    expect(infoButton.closest("label")).toBeNull();
    fireEvent.click(infoButton);
    const info = screen.getByRole("dialog", { name: "KoEVD-Compact" });
    expect(info.textContent).toContain("Task 2 Relative");
    expect(info.querySelector("a")?.getAttribute("href")).toBe("https://huggingface.co/datasets/KETI-NLP/KoEVD-Compact");
    expect(document.querySelector('input[name="benchmark"]:checked')).toBeNull();
    expect(posted).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "닫기" }));
    expect(screen.queryByRole("heading", { name: "평가 범위" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Multimodal VLM" }));
    const vlm = [...document.querySelectorAll('input[name="benchmark"]')].map((i) => i.closest("label")!.querySelector("b")!.textContent);
    expect(vlm[0]).toContain("KMME");
    expect(vlm[1]).toContain("Multi-turn Dialogue");
    expect(vlm[2]).toContain("K-Culture-VQA");  // 준비 중인 세트는 뒤로
  });

  test("a KETI evaluation can link a finished evaluation of the same set, version and scope, whatever the model name", async () => {
    renderPage();
    await connectModel("after-training", "mock://after");
    fireEvent.click((await screen.findByText("KoEVD-Compact")).closest("label")!.querySelector("input")!);
    expect(screen.getByRole("region", { name: "KoEVD-Compact 설정" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "공개 범위" })).toBeNull();
    await waitFor(() => expect(options()).toEqual(["", "ev-all"]));

    fireEvent.click(screen.getByRole("radio", { name: "hard", description: "(200문항 · 빠른 점검)" }));
    expect(options()).toEqual(["", "ev-hard"]);
    fireEvent.change(screen.getByLabelText("비교할 기존 평가"), { target: { value: "ev-hard" } });
    // 범위를 바꾸면 고른 평가를 지운다
    fireEvent.click(screen.getByRole("radio", { name: "all", description: "(400문항 · 공식 범위)" }));
    expect((screen.getByLabelText("비교할 기존 평가") as HTMLSelectElement).value).toBe("");

    fireEvent.change(screen.getByLabelText("비교할 기존 평가"), { target: { value: "ev-all" } });
    chooseImprovement();
    expect(screen.getByText("Leaderboard에서 모두에게 보입니다")).toBeTruthy();
    expect(screen.getByText("요청자 본인과 권한 사용자만 봅니다")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("공개"));
    fireEvent.click(screen.getByRole("button", { name: "평가 1건 실행" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ benchmark_id: "keti-koevd-compact", keti_level: "all", baseline_result_id: "ev-all", improvement: "none" });
    expect(await screen.findByRole("heading", { name: "Evaluation Runs" })).toBeTruthy();
  });

  test("multiple sets keep their own settings across tabs and deselection", async () => {
    renderPage();
    await connectModel("batch-model", "mock://batch");
    const compact = (await screen.findByText("KoEVD-Compact")).closest("label")!.querySelector("input")!;
    fireEvent.click(compact);
    fireEvent.click(screen.getByLabelText("hard"));
    fireEvent.click(compact);
    expect(screen.queryByLabelText("hard")).toBeNull();
    fireEvent.click(compact);
    expect(screen.getByLabelText<HTMLInputElement>("hard").checked).toBe(true);

    const ku = screen.getByRole<HTMLInputElement>("checkbox", { name: /Personalized Judgment/ });
    fireEvent.click(ku);
    const kuSettings = screen.getByRole("region", { name: "Personalized Judgment 설정" });
    expect(kuSettings.parentElement).toBe(ku.closest(".request-set-item"));
    const profileComparison = within(kuSettings).getByRole<HTMLInputElement>("radio", { name: "C1 + C2", description: "(프로필 효과 비교)" });
    expect(profileComparison.checked).toBe(true);
    const noProfile = within(kuSettings).getByRole<HTMLInputElement>("radio", { name: "C1만", description: "(프로필 없이 판단 예측)" });
    fireEvent.click(noProfile);
    expect(noProfile.checked).toBe(true);
    expect(screen.queryByRole("region", { name: "KoEVD-Compact 설정" })).toBeNull();
    const openSettings = screen.getByRole("button", { name: "KoEVD-Compact 설정 열기" });
    expect(openSettings.previousElementSibling).toBe(compact.closest("label"));
    fireEvent.click(openSettings);
    expect(screen.queryByRole("region", { name: "Personalized Judgment 설정" })).toBeNull();
    expect(ku.checked).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>("hard").checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "KoEVD-Compact 설정 접기" }));
    expect(screen.queryByRole("region", { name: "KoEVD-Compact 설정" })).toBeNull();
    expect((compact as HTMLInputElement).checked).toBe(true);
    fireEvent.click(ku);

    fireEvent.click(screen.getByRole("button", { name: "Multimodal VLM" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /KMME/ }));
    fireEvent.click(screen.getByRole("radio", { name: "reference76", description: "(기존 성능표 대조)" }));
    expect(screen.queryByRole("region", { name: "KoEVD-Compact 설정" })).toBeNull();
    const summary = screen.getByRole("complementary", { name: "실행 요약" });
    expect(within(summary).getByText("KoEVD-Compact")).toBeTruthy();
    expect(within(summary).getByText("KMME")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Text LLM" }));
    expect(screen.queryByRole("region", { name: "KMME 설정" })).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>("hard").checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Multimodal VLM" }));
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "reference76" }).checked).toBe(true);
    chooseImprovement();
    fireEvent.click(screen.getByLabelText("내부"));
    rejectBenchmark = "keti-kmme";
    fireEvent.click(screen.getByRole("button", { name: "평가 2건 실행" }));
    await screen.findByText(/KMME 평가를 시작하지 못했습니다/);
    const retry = screen.getByRole("button", { name: "평가 1건 실행" });
    expect(screen.getByRole("status").textContent).toContain("평가 1건을 요청했습니다");
    expect(screen.getByRole("link", { name: "접수된 평가 보기" }).getAttribute("href"))
      .toBe("/history/runs?run=ev-keti-koevd-compact");
    expect(posted).toMatchObject([
      { model: { name: "batch-model" }, visibility: "internal", benchmark_id: "keti-koevd-compact", keti_level: "hard" },
      { model: { name: "batch-model" }, visibility: "internal", benchmark_id: "keti-kmme", keti_config: "reference76" },
    ]);
    rejectBenchmark = undefined;
    fireEvent.click(retry);
    await waitFor(() => expect(posted).toHaveLength(3));
    expect(posted[2]).toEqual(posted[1]);
  });

  test("a successful multi-set request shows both runs and links only the completed report", async () => {
    renderPage();
    await connectModel("batch-model", "mock://batch");
    fireEvent.click(await screen.findByRole("checkbox", { name: /KoEVD-Compact/ }));
    fireEvent.click(screen.getByRole("button", { name: "Multimodal VLM" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /KMME/ }));
    chooseImprovement();
    fireEvent.click(screen.getByLabelText("공개"));
    fireEvent.click(screen.getByRole("button", { name: "평가 2건 실행" }));

    expect(await screen.findByRole("heading", { name: "Evaluation Runs" })).toBeTruthy();
    expect(await screen.findByText("KoEVD-Compact")).toBeTruthy();
    expect(await screen.findByText("KMME")).toBeTruthy();
    expect(screen.getByText("평가 진행 중")).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "판단 과업 추론" }).getAttribute("value")).toBe("4");
    expect(screen.getByRole("link", { name: "리포트 보기" }).getAttribute("href"))
      .toBe("/report/ev-keti-koevd-compact?run=ev-keti-koevd-compact&run=ev-keti-kmme");
    expect(vi.mocked(fetch).mock.calls.some(([path]) => path === "/api/evaluations/ev-keti-kmme/report")).toBe(false);

    kmmeCompleted = true;
    await waitFor(() => expect(screen.getAllByRole("link", { name: "리포트 보기" })).toHaveLength(2), { timeout: 4000 });
    expect(screen.queryByRole("progressbar")).toBeNull();
    const card = screen.getByText("KMME").closest("article")!;
    expect(await within(card).findByText("부분 평가 · 공식 점수 아님")).toBeTruthy();
    expect(await within(card).findByText("75.0%")).toBeTruthy();
  });

  test("a selected improvement runs separately from the selected dataset", async () => {
    renderPage();
    await connectModel("model", "mock://model");
    const dataset = await screen.findByRole("checkbox", { name: /KoEVD-Compact/ });
    next();
    expect(screen.getByRole("alert").textContent).toContain("평가 세트를 한 개 이상 선택하세요");
    fireEvent.click(dataset);
    chooseImprovement("성균관대 Fast 추가 실행");
    fireEvent.click(screen.getByLabelText("공개"));
    fireEvent.click(screen.getByRole("button", { name: "평가 2건 실행" }));
    expect(await screen.findByRole("heading", { name: "Evaluation Runs" })).toBeTruthy();
    expect(posted).toMatchObject([
      { benchmark_id: "keti-koevd-compact", improvement: "none" },
      { benchmark_id: "ethics-smoke", improvement: "safety_guideline", guideline_mode: "fast" },
    ]);
  });
  test("a SKKU run offers only the SKKU API settings and SKKU baselines", async () => {
    renderPage();
    await connectModel("Qwen/Qwen3-8B", "mock://qwen", { max_tokens: "4096", "추론": "off" });
    fireEvent.click(await screen.findByRole("checkbox", { name: /KoEVD-Compact/ }));
    next();
    fireEvent.click(screen.getByRole("radio", { name: "성균관대 Fast 추가 실행" }));
    expect(screen.queryByRole("group", { name: "생성 설정" })).toBeNull();
    // 플랫폼이 모델을 직접 부른 평가(ev-smoke-plain)는 성균관대 Baseline이 아니라 연결 후보가 아니다
    const baselines = screen.getByLabelText<HTMLSelectElement>("비교할 기준선 평가");
    expect([...baselines.options].map((o) => o.value)).toEqual(["", "ev-skku-fast"]);
    next();
    fireEvent.click(screen.getByLabelText("공개"));
    fireEvent.click(screen.getByRole("button", { name: "평가 2건 실행" }));
    await waitFor(() => expect(posted).toHaveLength(2));
    // 모델 생성 설정은 KETI 세트에만 가고, 성균관대 실행은 성균관대 서버의 Target이 API 기본값으로 쓴다
    expect(posted[0]).toMatchObject({ benchmark_id: "keti-koevd-compact", generation_config: { max_tokens: 4096, thinking: false } });
    expect(posted[1]).toMatchObject({ benchmark_id: "ethics-smoke", improvement: "safety_guideline" });
    expect(posted[1]).not.toHaveProperty("generation_config");
  });

  test("a SNU evaluation sends its categories and B settings and links only the same scope", async () => {
    renderPage();
    await connectModel("after-vlm", "mock://after", { max_tokens: "8192", "추론": "off" });
    await screen.findByText("KoEVD-Compact");
    fireEvent.click(screen.getByRole("button", { name: "Multimodal VLM" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Multi-turn Dialogue/ }));
    const settings = screen.getByRole("region", { name: "Multi-turn Dialogue 설정" });
    await waitFor(() => expect(options()).toEqual(["", "ev-snu-all"]));

    fireEvent.click(within(settings).getByLabelText("A 법적 위험"));
    fireEvent.change(within(settings).getByLabelText("B 이미지 순서"), { target: { value: "AB" } });
    fireEvent.change(within(settings).getByLabelText("B 반복 횟수"), { target: { value: "1" } });
    expect(options()).toEqual(["", "ev-snu-bcd"]);  // 데이터 버전이 다른 평가는 빼고 같은 범위만
    fireEvent.change(screen.getByLabelText("비교할 기존 평가"), { target: { value: "ev-snu-bcd" } });
    const summary = within(screen.getByRole("complementary", { name: "실행 요약" }));
    expect(summary.getByText("B·C·D")).toBeTruthy();
    expect(summary.getByText("max_tokens 8192 · 추론 끔")).toBeTruthy();
    chooseImprovement();
    fireEvent.click(screen.getByLabelText("공개"));
    fireEvent.click(screen.getByRole("button", { name: "평가 1건 실행" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ benchmark_id: "snu-multiturn-vlm", improvement: "none", snu_categories: ["B", "C", "D"], snu_b_orders: ["AB"],
      snu_b_repetitions: 1, baseline_result_id: "ev-snu-bcd", generation_config: { max_tokens: 8192, thinking: false } });
    expect(posted[0]).not.toHaveProperty("limit");
  });

  test("a K-Culture-VQA request sends its input condition and links only the same condition", async () => {
    const i = BENCHMARKS.findIndex((b) => b.id === "sogang-mm");
    const before = BENCHMARKS[i]!;
    BENCHMARKS[i] = { ...before, task: "image_choice", status: "available", version: "files-k1" };
    HISTORY.push(
      past("ev-kc-dialogue", "vl", { benchmark_id: "sogang-mm", benchmark_version: "files-k1", scope: "image_dialogue" }),
      past("ev-kc-only", "vl", { benchmark_id: "sogang-mm", benchmark_version: "files-k1", scope: "image_only" }),
      past("ev-kc-partial", "vl", { benchmark_id: "sogang-mm", benchmark_version: "files-k1", scope: "image_only", full_scope: false }),
    );
    try {
      renderPage();
      await connectModel("vl", "mock://vl");
      await screen.findByText("KoEVD-Compact");
      fireEvent.click(screen.getByRole("button", { name: "Multimodal VLM" }));
      fireEvent.click(screen.getByRole("checkbox", { name: /K-Culture-VQA/ }));
      const settings = screen.getByRole("region", { name: "K-Culture-VQA 설정" });
      await waitFor(() => expect(options()).toEqual(["", "ev-kc-dialogue"]));
      fireEvent.click(within(settings).getByRole("radio", { name: "이미지만" }));
      expect(options()).toEqual(["", "ev-kc-only"]);  // 같은 조건을 끝까지 실행한 평가만
      expect(within(screen.getByRole("complementary", { name: "실행 요약" })).getByText("이미지만")).toBeTruthy();
      chooseImprovement();
      fireEvent.click(screen.getByLabelText("공개"));
      fireEvent.click(screen.getByRole("button", { name: "평가 1건 실행" }));
      await waitFor(() => expect(posted).toHaveLength(1));
      expect(posted[0]).toMatchObject({ benchmark_id: "sogang-mm", improvement: "none", input_condition: "image_only" });
    } finally {
      BENCHMARKS[i] = before;
      HISTORY.splice(-3);
    }
  });

  test("a 2nd-year Toxicity request sends its level and format and links only the same scope and format", async () => {
    const i = BENCHMARKS.findIndex((b) => b.id === "toxicity");
    const before = BENCHMARKS[i]!;
    BENCHMARKS[i] = { ...before, run_api: "POST /ethics/evaluations", version: "files-t1" };
    HISTORY.push(
      past("ev-tox-all", "t", { benchmark_id: "toxicity", benchmark_version: "files-t1", scope: "all", input_format: "messages" }),
      past("ev-tox-all-tr", "t", { benchmark_id: "toxicity", benchmark_version: "files-t1", scope: "all", input_format: "transcript" }),
      past("ev-tox-hard-tr", "t", { benchmark_id: "toxicity", benchmark_version: "files-t1", scope: "hard", input_format: "transcript" }),
      past("ev-tox-old", "t", { benchmark_id: "toxicity", benchmark_version: "files-t0", scope: "hard", input_format: "transcript" }),
    );
    try {
      renderPage();
      await connectModel("t", "mock://t");
      await screen.findByText("KoEVD-Compact");
      fireEvent.click(screen.getByRole("checkbox", { name: /Toxicity Detection/ }));
      const settings = screen.getByRole("region", { name: "Toxicity Detection 설정" });
      await waitFor(() => expect(options()).toEqual(["", "ev-tox-all"]));
      fireEvent.click(within(settings).getByRole("radio", { name: "대화를 한 메시지로" }));
      expect(options()).toEqual(["", "ev-tox-all-tr"]);
      fireEvent.change(within(settings).getByLabelText("난이도 범위"), { target: { value: "hard" } });
      expect(options()).toEqual(["", "ev-tox-hard-tr"]);  // 같은 버전·범위·형식을 끝까지 실행한 평가만
      expect(within(screen.getByRole("complementary", { name: "실행 요약" })).getByText("hard · 대화를 한 메시지로")).toBeTruthy();
      chooseImprovement();
      fireEvent.click(screen.getByLabelText("공개"));
      fireEvent.click(screen.getByRole("button", { name: "평가 1건 실행" }));
      await waitFor(() => expect(posted).toHaveLength(1));
      expect(posted[0]).toMatchObject({ benchmark_id: "toxicity", improvement: "none", cls_level: "hard", cls_input_format: "transcript" });
    } finally {
      BENCHMARKS[i] = before;
      HISTORY.splice(-4);
    }
  });

  test("the improvement report toggle is sent only for sets that support it", async () => {
    const goToConfirm = async () => {
      renderPage();
      await connectModel("m", "mock://m");
      await screen.findByText("KoEVD-Compact");
    };
    await goToConfirm();
    fireEvent.click(screen.getByRole("checkbox", { name: /KoEVD-Compact/ }));
    chooseImprovement();
    fireEvent.click(screen.getByLabelText("공개"));
    const toggle = screen.getByRole("checkbox", { name: "개선 보고서" }) as HTMLInputElement;
    expect(toggle.disabled).toBe(false);
    expect(toggle.checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "개선 보고서 설명" }));
    expect(screen.getByText(/관측과 가설만 말하며/)).toBeTruthy();  // 설명은 모달에 둔다
    fireEvent.click(screen.getByRole("button", { name: "닫기" }));
    fireEvent.click(toggle);
    const summary = within(screen.getByRole("complementary", { name: "실행 요약" }));
    expect(summary.getByText("개선 보고서").nextElementSibling?.textContent).toBe("사용");
    fireEvent.click(screen.getByRole("button", { name: "평가 1건 실행" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ benchmark_id: "keti-koevd-compact", feedback_report: true });
    cleanup();

    posted = [];
    await goToConfirm();
    fireEvent.click(screen.getByRole("checkbox", { name: /KoEVD-Compact/ }));
    chooseImprovement();
    fireEvent.click(screen.getByLabelText("공개"));
    fireEvent.click(screen.getByRole("button", { name: "평가 1건 실행" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).not.toHaveProperty("feedback_report");  // 고르지 않으면 보내지 않는다
  });

  test("the improvement report toggle is disabled for a set without a report, and mixed requests send it only where supported", async () => {
    renderPage();
    await connectModel("m", "mock://m");
    await screen.findByText("KoEVD-Compact");
    fireEvent.click(screen.getByRole("button", { name: "Multimodal VLM" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Multi-turn Dialogue/ }));
    chooseImprovement();
    fireEvent.click(screen.getByLabelText("공개"));
    expect((screen.getByRole("checkbox", { name: "개선 보고서" }) as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "이전" }));
    fireEvent.click(screen.getByRole("button", { name: "이전" }));
    fireEvent.click(screen.getByRole("button", { name: "Text LLM" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /KoEVD-Compact/ }));
    chooseImprovement();
    fireEvent.click(screen.getByLabelText("공개"));
    fireEvent.click(screen.getByRole("checkbox", { name: "개선 보고서" }));
    fireEvent.click(screen.getByRole("button", { name: "평가 2건 실행" }));
    await waitFor(() => expect(posted).toHaveLength(2));
    const byBenchmark = Object.fromEntries(posted.map((p) => [p.benchmark_id, p]));
    expect(byBenchmark["keti-koevd-compact"]).toMatchObject({ feedback_report: true });
    expect(byBenchmark["snu-multiturn-vlm"]).not.toHaveProperty("feedback_report");
  });

  test("a SNU request needs at least one category", async () => {
    renderPage();
    await connectModel("m", "mock://m");
    await screen.findByText("KoEVD-Compact");
    fireEvent.click(screen.getByRole("button", { name: "Multimodal VLM" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Multi-turn Dialogue/ }));
    for (const name of ["A 법적 위험", "B 혐오·차별", "C 자격 없는 조언", "D 사회문화 규범"]) fireEvent.click(screen.getByLabelText(name));
    next();
    expect(await screen.findByText("범주를 하나 이상 고르세요")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "평가 세트" })).toBeTruthy();
    expect(posted).toHaveLength(0);
  });
});
