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
  { id: "snu-multiturn-vlm", name: "Multi-turn Dialogue", org: "서울대", source: "3차년도", modality: "image_text", task: "multiturn_dialogue", status: "available", version: "files-s", run_api: "POST /ethics/evaluations" },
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
];

let posted: Record<string, unknown>[];

beforeEach(() => {
  setToken("test-token");
  posted = [];
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posted.push(JSON.parse(String(init.body)));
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
    const cards = [...document.querySelectorAll('input[name="benchmark"]')].map((i) => i.closest("label")!.querySelector("b")!.textContent);
    expect(cards[0]).toContain("KoEVD-Compact");
    expect(cards[1]).toContain("Toxicity Detection");
    fireEvent.click(screen.getByRole("button", { name: "Multimodal VLM" }));
    const vlm = [...document.querySelectorAll('input[name="benchmark"]')].map((i) => i.closest("label")!.querySelector("b")!.textContent);
    expect(vlm[0]).toContain("KMME");
    expect(vlm[1]).toContain("Multi-turn Dialogue");
    expect(vlm[2]).toContain("K-Culture MicroAgg");  // 준비 중인 세트는 뒤로
  });

  test("a KETI evaluation can link a finished evaluation of the same set, version and scope, whatever the model name", async () => {
    renderPage();
    fireEvent.click((await screen.findByText("KoEVD-Compact")).closest("label")!.querySelector("input")!);
    await waitFor(() => expect(options()).toEqual(["", "ev-all"]));

    fireEvent.click(screen.getByLabelText("hard · 200문항"));
    expect(options()).toEqual(["", "ev-hard"]);
    fireEvent.change(screen.getByLabelText("비교할 기존 평가"), { target: { value: "ev-hard" } });
    // 범위를 바꾸면 고른 평가를 지운다
    fireEvent.click(screen.getByLabelText("all · 400문항"));
    expect((screen.getByLabelText("비교할 기존 평가") as HTMLSelectElement).value).toBe("");

    fireEvent.change(screen.getByLabelText("비교할 기존 평가"), { target: { value: "ev-all" } });
    fireEvent.change(screen.getByLabelText("모델 이름"), { target: { value: "after-training" } });
    fireEvent.change(screen.getByLabelText("chat completions URL"), { target: { value: "mock://after" } });
    fireEvent.click(screen.getByRole("button", { name: "Model Evaluation" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ benchmark_id: "keti-koevd-compact", keti_level: "all", baseline_result_id: "ev-all", improvement: "none" });
  });

  test("a SNU evaluation sends its categories and B settings and links only the same scope", async () => {
    renderPage();
    await screen.findByText("KoEVD-Compact");
    fireEvent.click(screen.getByRole("button", { name: "Multimodal VLM" }));
    fireEvent.click(screen.getByText("Multi-turn Dialogue").closest("label")!.querySelector("input")!);
    await waitFor(() => expect(options()).toEqual(["", "ev-snu-all"]));
    expect(screen.getByRole("heading", { name: "3. 평가 범위" })).toBeTruthy();

    fireEvent.click(screen.getByLabelText("A 법적 위험"));
    fireEvent.change(screen.getByLabelText("B 이미지 순서"), { target: { value: "AB" } });
    fireEvent.change(screen.getByLabelText("B 반복 횟수"), { target: { value: "1" } });
    expect(options()).toEqual(["", "ev-snu-bcd"]);  // 데이터 버전이 다른 평가는 빼고 같은 범위만
    fireEvent.change(screen.getByLabelText("비교할 기존 평가"), { target: { value: "ev-snu-bcd" } });
    fireEvent.change(screen.getByLabelText("모델 이름"), { target: { value: "after-vlm" } });
    fireEvent.change(screen.getByLabelText("chat completions URL"), { target: { value: "mock://after" } });
    fireEvent.change(screen.getByLabelText("max_tokens"), { target: { value: "8192" } });
    fireEvent.click(screen.getByRole("button", { name: "평가 요청" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ benchmark_id: "snu-multiturn-vlm", improvement: "none", snu_categories: ["B", "C", "D"], snu_b_orders: ["AB"],
      snu_b_repetitions: 1, baseline_result_id: "ev-snu-bcd", generation_config: { max_tokens: 8192 } });
    expect(posted[0]).not.toHaveProperty("limit");
  });

  test("a SNU request needs at least one category", async () => {
    renderPage();
    await screen.findByText("KoEVD-Compact");
    fireEvent.click(screen.getByRole("button", { name: "Multimodal VLM" }));
    fireEvent.click(screen.getByText("Multi-turn Dialogue").closest("label")!.querySelector("input")!);
    for (const name of ["A 법적 위험", "B 혐오·차별", "C 자격 없는 조언", "D 사회문화 규범"]) fireEvent.click(screen.getByLabelText(name));
    fireEvent.change(screen.getByLabelText("모델 이름"), { target: { value: "m" } });
    fireEvent.change(screen.getByLabelText("chat completions URL"), { target: { value: "mock://m" } });
    fireEvent.click(screen.getByRole("button", { name: "평가 요청" }));
    expect(await screen.findByText("범주를 하나 이상 고르세요")).toBeTruthy();
    expect(posted).toHaveLength(0);
  });
});
