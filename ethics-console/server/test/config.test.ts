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
    assert.match(config.auth.usersFile, /dev-users\.json$/);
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
    assert.throws(() => loadConfig({ PORT: "x", ENGINE_URL: "engine", SESSION_SECRET: "short", AUTH_MODE: "sso", LOG_LEVEL: "loud" }),
      (error: ConfigError) => error.problems.length === 5);
  });

  test("production refuses missing service token and dev auth", () => {
    assert.throws(() => loadConfig({ NODE_ENV: "production", SESSION_SECRET: "x".repeat(32) }),
      (error: ConfigError) => error.problems.some((p) => p.includes("ETHICS_SERVICE_TOKEN"))
        && error.problems.some((p) => p.includes("AUTH_MODE=dev")));
  });

  test("luxia auth needs the user info API and the users file", () => {
    assert.throws(() => loadConfig({ AUTH_MODE: "luxia" }), (error: ConfigError) => error.problems.length === 2
      && error.problems.some((p) => p.includes("LUXIA_MYINFO_URL")) && error.problems.some((p) => p.includes("LUXIA_USERS_FILE")));
    assert.throws(() => loadConfig({ AUTH_MODE: "luxia", LUXIA_MYINFO_URL: "myinfo", LUXIA_USERS_FILE: "u.json", LUXIA_TOKEN_HEADER: "a b" }),
      (error: ConfigError) => error.problems.length === 2);
  });

  test("luxia auth defaults follow what the LUXIA login screen does", () => {
    const config = loadConfig({ AUTH_MODE: "luxia", LUXIA_MYINFO_URL: "http://127.0.0.1:4900/users/myinfo", LUXIA_USERS_FILE: "luxia-users.json" });
    assert.equal(config.auth.mode, "luxia");
    assert.match(config.auth.usersFile, /luxia-users\.json$/);
    assert.ok(config.auth.mode === "luxia");
    assert.deepEqual(config.auth.luxia, {
      myinfoUrl: "http://127.0.0.1:4900/users/myinfo",
      tokenCookie: "accessToken",
      tokenHeader: "authorization",
      tokenScheme: undefined,
      userIdField: "email",
      timeoutMs: 5000,
      loginUrl: undefined,
      recheckMinutes: 5,
    });
    assert.deepEqual(config.auth.defaultRoles, ["viewer", "requester"]);
  });

  test("LUXIA_DEFAULT_ROLES takes none or viewer·requester, never approver or admin", () => {
    const env = { AUTH_MODE: "luxia", LUXIA_MYINFO_URL: "http://127.0.0.1:4900/users/myinfo", LUXIA_USERS_FILE: "u.json" };
    const roles = (value: string) => {
      const config = loadConfig({ ...env, LUXIA_DEFAULT_ROLES: value });
      assert.ok(config.auth.mode === "luxia");
      return config.auth.defaultRoles;
    };
    assert.deepEqual(roles("none"), []);
    assert.deepEqual(roles(" viewer "), ["viewer"]);
    assert.deepEqual(roles(""), ["viewer", "requester"]);
    for (const bad of ["admin", "viewer,approver", ",", "everyone"]) {
      assert.throws(() => loadConfig({ ...env, LUXIA_DEFAULT_ROLES: bad }),
        (error: ConfigError) => error.problems.length === 1 && error.problems[0]!.includes("LUXIA_DEFAULT_ROLES"), bad);
    }
  });

  test("LUXIA_RECHECK_MINUTES accepts 0 and rejects a negative number", () => {
    const env = { AUTH_MODE: "luxia", LUXIA_MYINFO_URL: "http://127.0.0.1:4900/users/myinfo", LUXIA_USERS_FILE: "u.json" };
    const config = loadConfig({ ...env, LUXIA_RECHECK_MINUTES: "0" });
    assert.ok(config.auth.mode === "luxia");
    assert.equal(config.auth.luxia.recheckMinutes, 0);
    assert.throws(() => loadConfig({ ...env, LUXIA_RECHECK_MINUTES: "-1" }),
      (error: ConfigError) => error.problems.length === 1 && error.problems[0]!.includes("LUXIA_RECHECK_MINUTES"));
  });

  test("production accepts luxia auth over https only", () => {
    const env = { NODE_ENV: "production", SESSION_SECRET: "x".repeat(32), ETHICS_SERVICE_TOKEN: "t", AUTH_MODE: "luxia", LUXIA_USERS_FILE: "u.json" };
    assert.throws(() => loadConfig({ ...env, LUXIA_MYINFO_URL: "http://manage.example/users/myinfo" }),
      (error: ConfigError) => error.problems.length === 1 && error.problems[0]!.includes("https"));
    assert.equal(loadConfig({ ...env, LUXIA_MYINFO_URL: "https://manage.example/users/myinfo" }).auth.mode, "luxia");
  });
});
