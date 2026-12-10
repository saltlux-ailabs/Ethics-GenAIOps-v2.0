// 재실행 설정: 지금 설정으로 채우고 바뀐 항목만 엔진 change로 보낸다
import { describe, expect, test } from "vitest";
import type { RunConfig } from "../src/api/types.ts";
import { buildRestart, restartDraft } from "../src/lib/request.ts";

const CONFIG: RunConfig = {
  model: { name: "Qwen3.8-27B", url: "http://llm.internal/v1/chat/completions", revision: null, timeout_s: 120, extra_body: null },
  generation_config: { temperature: null, top_p: null, top_k: null, max_tokens: 4096, seed: 7, thinking: false },
  role_models: {
    judge: { source: "custom", model: { name: "judge-x", url: "http://judge.internal/v1/chat/completions", timeout_s: 120 }, thinking: null },
    attacker: { source: "target", model: null, thinking: false },
    reporter: { source: "target", model: null, thinking: null },
  },
  max_workers: 4,
  resumable_fields: ["model.url", "model.timeout_s", "max_workers"],
  restarts: [],
} as RunConfig;

describe("restart settings", () => {
  test("unchanged settings send no change", () => {
    const draft = restartDraft(CONFIG);
    expect(draft).toMatchObject({ modelName: "Qwen3.8-27B", maxTokens: "4096", thinking: "off", timeoutS: "120", maxWorkers: "4" });
    expect(draft.roles.attacker.thinkingOff).toBe(true);
    const out = buildRestart(CONFIG, draft);
    expect(out).toMatchObject({ body: {}, changed: [], revalidate: false, errors: {} });
  });

  test("connection settings resume from the stopped step", () => {
    const out = buildRestart(CONFIG, { ...restartDraft(CONFIG), modelUrl: "http://llm2.internal/v1/chat/completions", maxWorkers: "2", apiKey: "sk" });
    expect(out.changed).toEqual(["model.url", "max_workers"]);
    expect(out.revalidate).toBe(false);
    expect(out.body).toEqual({ change: { model: { url: "http://llm2.internal/v1/chat/completions" }, max_workers: 2 }, api_key: "sk" });
  });

  test("model name and generation settings restart from validation and keep seed", () => {
    const out = buildRestart(CONFIG, { ...restartDraft(CONFIG), modelName: "Qwen3.8-27B-v2", temperature: "0.7", thinking: "" });
    expect(out.revalidate).toBe(true);
    expect(out.changed).toEqual(["model.name", "generation_config"]);
    expect(out.body?.change).toEqual({ model: { name: "Qwen3.8-27B-v2" }, generation_config: { seed: 7, temperature: 0.7, max_tokens: 4096 } });
  });

  test("switching between mock and a real address is a condition change", () => {
    expect(buildRestart(CONFIG, { ...restartDraft(CONFIG), modelUrl: "mock://qwen" }).revalidate).toBe(true);
  });

  test("role keys go with role changes, or alone when roles are unchanged", () => {
    const draft = restartDraft(CONFIG);
    const keyOnly = buildRestart(CONFIG, { ...draft, roles: { ...draft.roles, judge: { ...draft.roles.judge, apiKey: "sk-j" } } });
    expect(keyOnly.body).toEqual({ role_api_keys: { judge: "sk-j" } });
    expect(keyOnly.changed).toEqual([]);

    const swapped = buildRestart(CONFIG, { ...draft, roles: { ...draft.roles,
      attacker: { source: "custom", name: "atk", url: "http://atk.internal/v1/chat/completions", apiKey: "sk-a", thinkingOff: true } } });
    expect(swapped.revalidate).toBe(true);
    expect(swapped.body?.change?.role_models).toEqual({
      judge: { source: "custom", model: { name: "judge-x", url: "http://judge.internal/v1/chat/completions" } },
      attacker: { source: "custom", model: { name: "atk", url: "http://atk.internal/v1/chat/completions", api_key: "sk-a" }, thinking: false },
    });
  });

  test("invalid input returns errors and no body", () => {
    const out = buildRestart(CONFIG, { ...restartDraft(CONFIG), modelName: " ", maxWorkers: "40", temperature: "9" });
    expect(out.body).toBeUndefined();
    expect(Object.keys(out.errors).sort()).toEqual(["maxWorkers", "modelName", "temperature"]);
  });
});
