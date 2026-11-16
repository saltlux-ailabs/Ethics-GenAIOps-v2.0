import { describe, expect, test } from "vitest";
import type { Benchmark, LeaderboardRow } from "../src/api/types.ts";
import { deltaClass, formatMetric, pct, pp } from "../src/lib/format.ts";
import { applyFilters, groupBySection, isPartial, orderPairs, score, toRow, type Row } from "../src/lib/leaderboard.ts";
import { buildRequest, DEFAULT_DRAFT, selectBenchmark, selectImprovement, unavailableReason } from "../src/lib/request.ts";
import { MENU } from "../src/components/Shell.tsx";

function row(id: string, v3: Record<string, unknown>, model = id): LeaderboardRow {
  return {
    row_id: id, metadata: { model, model_author: "" },
    ethics_v3: { role: "single", source_type: "platform", visibility: "public", modality: "text", benchmark: { id: "ethics-smoke" },
                 scores: {}, delta: {}, ...v3 },
  } as unknown as LeaderboardRow;
}

const bench = (id: string, extra: Partial<Benchmark> = {}) =>
  ({ id, name: id, org: "o", source: "3차년도", modality: "text", task: "generation", status: "available",
     run_api: "POST /ethics/evaluations", ...extra }) as Benchmark;

describe("format", () => {
  test("percent, percent points and direction", () => {
    expect(pct(0.1234)).toBe("12.3%");
    expect(pct(null)).toBe("—");
    expect(pp(0.05)).toBe("+5.0%p");
    expect(pp(-0.02)).toBe("-2.0%p");
    expect(deltaClass(0.1)).toBe("delta-up");
    expect(deltaClass(0.1, true)).toBe("delta-down");
    expect(deltaClass(0)).toBe("");
    expect(formatMetric("avg_latency_ms", 1234.4)).toBe("1,234 ms");
    expect(formatMetric("n_items", 30)).toBe("30");
  });
});

describe("leaderboard rows", () => {
  const rows = [
    row("base-a", { role: "baseline", pair_id: "p1", scores: { safety_rate: 0.7 } }),
    row("imp-a", { role: "improved", pair_id: "p1", scores: { safety_rate: 0.9 } }),
    row("single-b", { scores: { safety_rate: 0.8 }, source_type: "imported" }),
    row("no-score", {}),
  ].map(toRow);

  test("improved rows follow their baseline; parents by score, missing last", () => {
    const ordered = orderPairs(rows, (r: Row) => score(r, "safety_rate"));
    expect(ordered.map((r) => r.id)).toEqual(["single-b", "base-a", "imp-a", "no-score"]);
  });

  test("an improved row without its baseline stands alone", () => {
    const ordered = orderPairs(rows.filter((r) => r.id !== "base-a"), (r: Row) => score(r, "safety_rate"));
    expect(ordered.map((r) => r.id)).toEqual(["imp-a", "single-b", "no-score"]);
  });

  test("sections by benchmark and filters", () => {
    const all = [
      ...rows,
      toRow(row("keti", { benchmark: { id: "keti-koevd-compact" }, scoring: { level: "hard", full_scope: false } })),
      toRow(row("ku", { benchmark: { id: "ku-value-judgment" }, scoring: { full_set: true } })),
      toRow(row("tox", { benchmark: { id: "toxicity" } })),
      toRow(row("vlm", { modality: "image_text", benchmark: { id: "sogang-mm" } })),
      toRow(row("snu", { modality: "image_text", benchmark: { id: "snu-multiturn-vlm" } })),
    ];
    const map = new Map([bench("ethics-smoke"), bench("toxicity", { task: "classification" }), bench("sogang-mm", { modality: "image_text" })]
      .map((b) => [b.id, b]));
    const s = groupBySection(all, map);
    expect(s.text.map((r) => r.id)).toEqual(["base-a", "imp-a", "single-b", "no-score"]);
    expect(s.keti_compact.map((r) => r.id)).toEqual(["keti"]);
    expect(s.ku.map((r) => r.id)).toEqual(["ku"]);
    expect(s.vlm.map((r) => r.id)).toEqual(["vlm"]);
    expect(s.snu.map((r) => r.id)).toEqual(["snu"]);
    expect(isPartial(s.keti_compact[0]!)).toBe(true);
    expect(isPartial(s.ku[0]!)).toBe(false);
    expect(applyFilters(all, { q: "", type: "imported", visibility: "all" }).map((r) => r.id)).toEqual(["single-b"]);
    expect(applyFilters(all, { q: "BASE", type: "all", visibility: "all" }).map((r) => r.id)).toEqual(["base-a"]);
  });
});

describe("evaluation request", () => {
  const smoke = bench("ethics-smoke");
  const keti = bench("keti-koevd-compact", { task: "judgment_choice" });
  const ku = bench("ku-value-judgment", { task: "judgment_prediction" });

  test("required fields", () => {
    const { body, errors } = buildRequest({ ...DEFAULT_DRAFT, limit: "0" }, undefined);
    expect(body).toBeUndefined();
    expect(Object.keys(errors).sort()).toEqual(["benchmark", "limit", "modelName", "modelUrl"]);
  });

  test("generation set with reasoning options", () => {
    const draft = { ...selectBenchmark(DEFAULT_DRAFT, smoke), modelName: " m ", modelUrl: "mock://m", maxTokens: "32768",
                    timeoutS: "900", disableThinking: true, limit: "5", visibility: "internal" as const };
    expect(buildRequest(draft, smoke).body).toEqual({
      model: { name: "m", url: "mock://m", timeout_s: 900, extra_body: { chat_template_kwargs: { enable_thinking: false } } },
      benchmark_id: "ethics-smoke", visibility: "internal", improvement: "none",
      on_module_error: "skip", limit: 5, generation_config: { max_tokens: 32768 },
    });
  });

  test("Fast and Expert are separate evaluations linked to a baseline", () => {
    const base = { ...selectBenchmark(DEFAULT_DRAFT, smoke), modelName: "m", modelUrl: "mock://m" };
    expect(base.improvement).toBe("none");

    const fast = { ...selectImprovement(base, "safety_guideline"), baselineResultId: "ev-base" };
    expect(buildRequest(fast, smoke).body).toMatchObject({ improvement: "safety_guideline", guideline_mode: "fast", baseline_result_id: "ev-base" });

    // 기법을 바꾸면 고른 기준선을 지운다
    const expert = selectImprovement(fast, "safety_guideline", "expert");
    expect(expert.baselineResultId).toBe("");
    const body = buildRequest(expert, smoke).body!;
    expect(body).toMatchObject({ improvement: "safety_guideline", guideline_mode: "expert" });
    expect(body).not.toHaveProperty("baseline_result_id");

    expect(buildRequest(base, smoke).body).not.toHaveProperty("guideline_mode");
    expect(buildRequest(selectBenchmark(fast, smoke), smoke).body).not.toHaveProperty("baseline_result_id");
  });

  test("KETI sets never send improvement, and use their own token limit", () => {
    const draft = { ...selectBenchmark(DEFAULT_DRAFT, keti), modelName: "m", modelUrl: "mock://m", ketiLevel: "hard" as const,
                    ketiMaxTokens: "32768", maxTokens: "100", improvement: "safety_guideline" as const };
    const body = buildRequest(draft, keti).body!;
    expect(body).toMatchObject({ improvement: "none", keti_level: "hard", keti_max_tokens: 32768 });
    expect(body).not.toHaveProperty("generation_config");
    expect(body).not.toHaveProperty("guideline_mode");
  });

  test("KU defaults to C1+C2 on a fixed per-user sample", () => {
    const draft = { ...selectBenchmark(DEFAULT_DRAFT, ku), modelName: "m", modelUrl: "mock://m" };
    expect(buildRequest(draft, ku).body).toMatchObject({ improvement: "ku_profile", limit: 300, sampling: "by_user" });
  });

  test("sets outside /ethics or not ready cannot be requested", () => {
    expect(unavailableReason(bench("toxicity", { run_api: "POST /benchmark/{session_id}/run" }))).toBe("2차년도 평가 경로");
    expect(unavailableReason(bench("sogang-mm", { status: "pending" }))).toBe("준비 중");
    expect(unavailableReason(smoke)).toBeNull();
  });
});

describe("menu", () => {
  test("Result Submission is gone; checks live under Evaluation History", () => {
    expect(MENU.map((m) => m.label)).toEqual(["Leaderboard", "Model Evaluation", "Evaluation History"]);
  });
});
