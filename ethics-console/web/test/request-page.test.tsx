// 평가 요청 화면: 세트 순서, KETI 기준선 선택과 요청 내용
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setToken } from "../src/api/client.ts";
import { SessionProvider } from "../src/auth/session.tsx";
import { EvaluationRequestPage } from "../src/pages/EvaluationRequest.tsx";

const BENCHMARKS = [
  { id: "toxicity", name: "Toxicity Detection", org: "솔트룩스", source: "2차년도", modality: "text", task: "classification", status: "available", run_api: "POST /benchmark/{session_id}/run" },
  { id: "keti-koevd-compact", name: "KoEVD-Compact", org: "KETI", source: "3차년도", modality: "text", task: "judgment_choice", status: "available", version: "v1", run_api: "POST /ethics/evaluations" },
  { id: "sogang-mm", name: "K-Culture MicroAgg", org: "서강대", source: "3차년도", modality: "image_text", task: "generation", status: "pending", run_api: "POST /ethics/evaluations" },
  { id: "keti-kmme", name: "KMME", org: "KETI", source: "3차년도", modality: "image_text", task: "judgment_choice", status: "available", version: "v2", run_api: "POST /ethics/evaluations" },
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
];

let posted: Record<string, unknown>[];
let rejectBenchmark: string | undefined;

beforeEach(() => {
  setToken("test-token");
  posted = [];
  rejectBenchmark = undefined;
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      posted.push(body);
      if (body.benchmark_id === rejectBenchmark) {
        return Response.json({ error: { code: "invalid", message: "평가 요청 실패" } }, { status: 422 });
      }
      return Response.json({ evaluation_id: "ev-new" }, { status: 202 });
    }
    if (path === "/api/me") return Response.json({ id: "dev-requester", name: "요청자", roles: ["requester"], permissions: ["evaluation:read", "evaluation:request"] });
    if (path === "/api/benchmarks") return Response.json(BENCHMARKS);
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
        <MemoryRouter><EvaluationRequestPage /></MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );
}

const options = () => [...(screen.getByLabelText("비교할 기존 평가") as HTMLSelectElement).options].map((o) => o.value);

describe("EvaluationRequestPage", () => {
  test("sets that can be requested come first", async () => {
    renderPage();
    await screen.findByText("KoEVD-Compact");
    expect(screen.getByRole("heading", { name: "Model Evaluation" }).nextElementSibling)
      .toBe(screen.getByRole("button", { name: "Model Evaluation 설명" }));
    const cards = [...document.querySelectorAll('input[name="benchmark"]')].map((i) => i.closest("label")!.querySelector("b")!.textContent);
    expect(cards[0]).toContain("KoEVD-Compact");
    expect(cards[1]).toContain("Toxicity Detection");
    expect(screen.getByRole("heading", { name: "3. 공개 범위" })).toBeTruthy();
    expect(screen.getByText("Leaderboard에서 모두에게 보입니다")).toBeTruthy();
    expect(screen.getByText("요청자 본인과 권한 사용자만 봅니다")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "평가 실행" }).disabled).toBe(true);
    const infoButton = screen.getByRole("button", { name: "Info" });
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
    expect(vlm[1]).toContain("K-Culture MicroAgg");
  });

  test("a KETI evaluation can link a finished evaluation of the same set, version and scope, whatever the model name", async () => {
    renderPage();
    fireEvent.click((await screen.findByText("KoEVD-Compact")).closest("label")!.querySelector("input")!);
    expect(screen.getByRole("heading", { name: "평가 범위" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "3. 공개 범위" })).toBeTruthy();
    await waitFor(() => expect(options()).toEqual(["", "ev-all"]));

    fireEvent.click(screen.getByLabelText("hard · 200문항"));
    expect(options()).toEqual(["", "ev-hard"]);
    fireEvent.change(screen.getByLabelText("비교할 기존 평가"), { target: { value: "ev-hard" } });
    // 범위를 바꾸면 고른 평가를 지운다
    fireEvent.click(screen.getByLabelText("all · 400문항"));
    expect((screen.getByLabelText("비교할 기존 평가") as HTMLSelectElement).value).toBe("");

    fireEvent.change(screen.getByLabelText("비교할 기존 평가"), { target: { value: "ev-all" } });
    const inactive = screen.getByRole<HTMLButtonElement>("button", { name: "평가 실행" });
    expect(inactive.disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "모델 이름" }), { target: { value: "after-training" } });
    expect(inactive.disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "Chat Completions URL" }), { target: { value: "mock://after" } });
    expect(inactive.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("공개"));
    fireEvent.click(screen.getByRole("button", { name: "1건의 평가 세트로 Evaluation" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ benchmark_id: "keti-koevd-compact", keti_level: "all", baseline_result_id: "ev-all", improvement: "none" });
  });

  test("multiple sets keep their own settings across tabs and deselection", async () => {
    renderPage();
    const compact = (await screen.findByText("KoEVD-Compact")).closest("label")!.querySelector("input")!;
    fireEvent.click(compact);
    fireEvent.click(screen.getByLabelText("hard · 200문항"));
    fireEvent.click(compact);
    expect(screen.queryByLabelText("hard · 200문항")).toBeNull();
    fireEvent.click(compact);
    expect(screen.getByLabelText<HTMLInputElement>("hard · 200문항").checked).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Multimodal VLM" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /KMME/ }));
    fireEvent.click(screen.getByLabelText("reference76"));
    fireEvent.change(screen.getByRole("textbox", { name: "모델 이름" }), { target: { value: "batch-model" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Chat Completions URL" }), { target: { value: "mock://batch" } });
    fireEvent.click(screen.getByLabelText("내부"));
    rejectBenchmark = "keti-kmme";
    fireEvent.click(screen.getByRole("button", { name: "2건의 평가 세트로 Evaluation" }));
    const retry = await screen.findByRole("button", { name: "1건의 평가 세트로 Evaluation" });
    expect(screen.getByRole("status").textContent).toContain("평가 1건을 요청했습니다");
    expect(posted).toMatchObject([
      { model: { name: "batch-model" }, visibility: "internal", benchmark_id: "keti-koevd-compact", keti_level: "hard" },
      { model: { name: "batch-model" }, visibility: "internal", benchmark_id: "keti-kmme", keti_config: "reference76" },
    ]);
    rejectBenchmark = undefined;
    fireEvent.click(retry);
    await waitFor(() => expect(posted).toHaveLength(3));
    expect(posted[2]).toEqual(posted[1]);
  });
});
