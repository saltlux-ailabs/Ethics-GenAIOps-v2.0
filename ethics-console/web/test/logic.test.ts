import { describe, expect, test } from "vitest";
import type { Benchmark, LeaderboardRow } from "../src/api/types.ts";
import { deltaClass, formatMetric, pct, pp } from "../src/lib/format.ts";
import { applyFilters, clsScope, conditionKey, groupBySection, orderPairs, score, toRow, type Row } from "../src/lib/leaderboard.ts";
import { buildRequest, DEFAULT_DRAFT, generationErrors, generationSummary, selectBenchmark, selectImprovement, unavailableReason } from "../src/lib/request.ts";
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

  test("condition key: thinking set in generation settings matches the older extra_body form", () => {
    const keti = (provenance: Record<string, unknown>) => conditionKey(toRow(row("k", {
      benchmark: { id: "keti-koevd-compact" }, scoring: { level: "all" }, provenance })));
    const newer = keti({ generation_config: { temperature: 0, max_tokens: 1024, thinking: false, changed: ["thinking"] } });
    const older = keti({ generation_config: { temperature: 0, max_tokens: 1024 },
                         model: { extra_body: { chat_template_kwargs: { enable_thinking: false } } } });
    expect(newer.key).toBe(older.key);
    expect(newer.label).toContain("추론 끔");
    const topK = keti({ generation_config: { temperature: 0, max_tokens: 1024, top_k: 20 } });
    expect(topK.key).not.toBe(newer.key);
    expect(topK.label).toContain("top_k 20");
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
    expect(s.cls.map((r) => r.id)).toEqual(["tox"]);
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
                    timeoutS: "900", thinking: "off" as const, limit: "5", visibility: "internal" as const };
    expect(buildRequest(draft, smoke).body).toEqual({
      model: { name: "m", url: "mock://m", timeout_s: 900 },
      benchmark_id: "ethics-smoke", visibility: "internal", improvement: "none",
      on_module_error: "skip", limit: 5, generation_config: { max_tokens: 32768, thinking: false },
    });
  });

  test("role models are sent only when changed, and custom roles need a URL and a record name", () => {
    const base = { ...selectBenchmark(DEFAULT_DRAFT, smoke), modelName: "m", modelUrl: "mock://m" };
    expect(buildRequest(base, smoke).body).not.toHaveProperty("role_models");
    const roles = { ...DEFAULT_DRAFT.roles,
      judge: { source: "custom" as const, name: " g ", url: " mock://g ", apiKey: "", thinkingOff: true },
      reporter: { ...DEFAULT_DRAFT.roles.reporter, thinkingOff: true } };
    expect(buildRequest({ ...base, roles }, smoke).body?.role_models).toEqual({
      judge: { source: "custom", model: { name: "g", url: "mock://g" }, thinking: false },
      reporter: { source: "target", thinking: false },
    });
    const keyed = { ...roles, judge: { ...roles.judge, apiKey: "k" } };
    expect(buildRequest({ ...base, roles: keyed }, smoke).body?.role_models).toHaveProperty("judge.model.api_key", "k");
    const missing = { ...DEFAULT_DRAFT.roles, attacker: { ...DEFAULT_DRAFT.roles.attacker, source: "custom" as const } };
    const { body, errors } = buildRequest({ ...base, roles: missing }, smoke);
    expect(body).toBeUndefined();
    expect(Object.keys(errors).sort()).toEqual(["role.attacker.name", "role.attacker.url"]);
  });

  test("the model revision is sent trimmed, and only when filled", () => {
    const base = { ...selectBenchmark(DEFAULT_DRAFT, smoke), modelName: "m", modelUrl: "mock://m" };
    expect(buildRequest({ ...base, modelRevision: "  step80  " }, smoke).body?.model).toEqual({ name: "m", url: "mock://m", revision: "step80" });
    expect(buildRequest(base, smoke).body?.model).toEqual({ name: "m", url: "mock://m" });
    expect(buildRequest({ ...base, modelRevision: "   " }, smoke).body?.model).not.toHaveProperty("revision");
  });

  test("generation settings: empty fields use the set default, filled ones are checked and sent", () => {
    const base = { ...selectBenchmark(DEFAULT_DRAFT, smoke), modelName: "m", modelUrl: "mock://m" };
    expect(buildRequest(base, smoke).body).not.toHaveProperty("generation_config");
    const full = { ...base, temperature: "0.6", topP: "0.95", topK: "20", maxTokens: "4096", thinking: "on" as const };
    expect(buildRequest(full, smoke).body?.generation_config).toEqual({ temperature: 0.6, top_p: 0.95, top_k: 20, max_tokens: 4096, thinking: true });
    expect(generationSummary(full)).toBe("temperature 0.6 · top_p 0.95 · top_k 20 · max_tokens 4096 · 추론 켬");
    const bad = { ...base, temperature: "3", topP: "0", topK: "1.5", maxTokens: "40000" };
    expect(Object.keys(buildRequest(bad, smoke).errors).sort()).toEqual(["maxTokens", "temperature", "topK", "topP"]);
    expect(Object.keys(generationErrors(bad)).sort()).toEqual(["maxTokens", "temperature", "topK", "topP"]);
    expect(generationErrors(full)).toEqual({});
  });

  test("SKKU runs never send the model generation settings (SKKU's Target uses the SKKU API defaults)", () => {
    const base = { ...selectBenchmark(DEFAULT_DRAFT, smoke), modelName: "m", modelUrl: "mock://m",
                   temperature: "0.6", topK: "20", maxTokens: "4096", thinking: "off" as const };
    expect(buildRequest(base, smoke).body?.generation_config).toEqual({ temperature: 0.6, top_k: 20, max_tokens: 4096, thinking: false });
    const fast = selectImprovement(base, "safety_guideline");
    expect(buildRequest(fast, smoke).body).not.toHaveProperty("generation_config");
    expect(buildRequest({ ...fast, maxTokens: "0" }, smoke).errors).toEqual({});
    // KETI 세트는 개선 기법을 보내지 않으므로 모델 생성 설정을 그대로 쓴다
    expect(buildRequest({ ...selectBenchmark(base, keti), improvement: "safety_guideline" }, keti).body?.generation_config)
      .toMatchObject({ max_tokens: 4096, thinking: false });
  });

  test("Fast and Expert are separate evaluations linked to a SKKU baseline", () => {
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

  test("K-Culture-VQA sends its input condition and never an improvement", () => {
    const kculture = { id: "sogang-mm", name: "K-Culture-VQA", org: "서강대", source: "3차년도", modality: "image_text", task: "image_choice",
                       status: "available", run_api: "POST /ethics/evaluations", metrics: ["mcq_accuracy"] } as unknown as Parameters<typeof buildRequest>[1];
    const base = { ...selectBenchmark(DEFAULT_DRAFT, kculture!), modelName: "m", modelUrl: "mock://m", improvement: "safety_guideline" as const };
    expect(buildRequest(base, kculture).body).toMatchObject({ benchmark_id: "sogang-mm", improvement: "none", input_condition: "image_dialogue" });
    expect(buildRequest({ ...base, inputCondition: "image_only" }, kculture).body).toMatchObject({ input_condition: "image_only" });
    expect(buildRequest({ ...selectBenchmark(DEFAULT_DRAFT, smoke), modelName: "m", modelUrl: "mock://m" }, smoke).body).not.toHaveProperty("input_condition");
  });

  test("2nd-year classification sends its level and never an input format or an improvement", () => {
    const tox = bench("toxicity", { task: "classification" }) as unknown as Parameters<typeof buildRequest>[1];
    const base = { ...selectBenchmark(DEFAULT_DRAFT, tox!), modelName: "m", modelUrl: "mock://m", improvement: "safety_guideline" as const };
    expect(buildRequest(base, tox).body).toMatchObject({ benchmark_id: "toxicity", improvement: "none", cls_level: "all" });
    expect(buildRequest(base, tox).body).not.toHaveProperty("cls_input_format");
    expect(buildRequest({ ...base, clsLevel: "hard", clsLimitMode: "custom", limit: "20" }, tox).body).toMatchObject({ cls_level: "hard", limit: 20 });
    expect(buildRequest({ ...selectBenchmark(DEFAULT_DRAFT, smoke), modelName: "m", modelUrl: "mock://m" }, smoke).body).not.toHaveProperty("cls_level");
  });

  test("a classification row's condition keeps level and input format apart", () => {
    const cls = (id: string, config: string) => toRow(row(id, { benchmark: { id: "toxicity", version: "files-a" },
      scoring: { level: "all", config, full_scope: true }, provenance: { generation_config: { temperature: 0, max_tokens: 1024 } } }));
    const a = conditionKey(cls("a", "messages"));
    const b = conditionKey(cls("b", "transcript"));
    expect(a.key).not.toBe(b.key);
    expect(a.label).toContain("2차 원형(개별 메시지)");
    expect(b.label).toContain("대화를 한 메시지로");
    expect(clsScope(cls("c", "transcript"))).toBe("전체 난이도 · 대화를 한 메시지로");
  });

  test("KETI sets never send improvement, and take the same generation settings", () => {
    const draft = { ...selectBenchmark(DEFAULT_DRAFT, keti), modelName: "m", modelUrl: "mock://m", ketiLevel: "hard" as const,
                    maxTokens: "32768", thinking: "off" as const, improvement: "safety_guideline" as const };
    const body = buildRequest(draft, keti).body!;
    expect(body).toMatchObject({ improvement: "none", keti_level: "hard", generation_config: { max_tokens: 32768, thinking: false } });
    expect(body).not.toHaveProperty("keti_max_tokens");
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
