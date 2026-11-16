import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ConfigError, loadConfig } from "../src/config.ts";

describe("loadConfig", () => {
  test("development defaults", () => {
    const config = loadConfig({});
    assert.equal(config.port, 4000);
    assert.equal(config.engine.url, "http://127.0.0.1:8000");
    assert.equal(config.engine.serviceToken, undefined);
    assert.equal(config.engine.getRetries, 2);
    assert.equal(config.auth.mode, "dev");
    assert.equal(config.auth.sessionSecretGenerated, true);
    assert.ok(config.auth.sessionSecret.length >= 32);
    assert.match(config.auth.devUsersFile, /dev-users\.json$/);
    assert.equal(config.mongo.uri, undefined);
  });

  test("trims values and strips the trailing slash of ENGINE_URL", () => {
    const config = loadConfig({ ENGINE_URL: " http://engine:8000/ ", ETHICS_SERVICE_TOKEN: " t ", ENGINE_GET_RETRIES: "0" });
    assert.equal(config.engine.url, "http://engine:8000");
    assert.equal(config.engine.serviceToken, "t");
    assert.equal(config.engine.getRetries, 0);
  });

  test("lists the sets whose category summaries may go public, none by default", () => {
    assert.deepEqual(loadConfig({}).publicCategorySets, []);
    assert.deepEqual(loadConfig({ ETHICS_PUBLIC_CATEGORY_SETS: " keti-kmme, ,ethics-smoke " }).publicCategorySets, ["keti-kmme", "ethics-smoke"]);
  });

  test("collects every problem", () => {
    assert.throws(() => loadConfig({ PORT: "x", ENGINE_URL: "engine", SESSION_SECRET: "short", AUTH_MODE: "luxia", LOG_LEVEL: "loud" }),
      (error: ConfigError) => error.problems.length === 5);
  });

  test("production refuses missing service token and dev auth", () => {
    assert.throws(() => loadConfig({ NODE_ENV: "production", SESSION_SECRET: "x".repeat(32) }),
      (error: ConfigError) => error.problems.some((p) => p.includes("ETHICS_SERVICE_TOKEN"))
        && error.problems.some((p) => p.includes("AUTH_MODE=dev")));
  });
});
