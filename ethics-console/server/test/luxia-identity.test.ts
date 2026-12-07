// LUXIA 로그인 재확인: 같은 토큰은 간격 안에서 다시 묻지 않고, 간격이 지나거나 토큰이 바뀌면 다시 묻는다
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { LuxiaIdentity } from "../src/auth/luxia.ts";
import type { LuxiaAuthConfig } from "../src/config.ts";
import { AppError } from "../src/errors.ts";

const config = (recheckMinutes: number): LuxiaAuthConfig => ({
  myinfoUrl: "http://luxia.invalid/users/myinfo",
  tokenCookie: "accessToken",
  tokenHeader: "authorization",
  tokenScheme: undefined,
  userIdField: "email",
  timeoutMs: 1_000,
  loginUrl: undefined,
  recheckMinutes,
});

const MINUTE = 60_000;
const cookie = (token: string) => `theme=dark; accessToken=${token}`;
const loginRequired = () => new AppError(401, "luxia_login_required", "만료");
const unavailable = () => new AppError(502, "luxia_unavailable", "장애");

describe("LuxiaIdentity", () => {
  let now = 0;
  let calls: string[] = [];
  let answer: (token: string) => Promise<string>;
  const identity = (recheckMinutes = 5) => new LuxiaIdentity(config(recheckMinutes), { now: () => now, lookup: (token) => {
    calls.push(token);
    return answer(token);
  } });

  beforeEach(() => {
    now = 0;
    calls = [];
    answer = async (token) => `${token}@example.com`;
  });

  test("no cookie means login required without asking LUXIA", async () => {
    await assert.rejects(identity().userOf(undefined), { statusCode: 401, code: "luxia_login_required" });
    await assert.rejects(identity().userOf("theme=dark"), { statusCode: 401, code: "luxia_login_required" });
    assert.equal(calls.length, 0);
  });

  test("the same token within the interval asks LUXIA once", async () => {
    const luxia = identity();
    assert.equal(await luxia.userOf(cookie("a")), "a@example.com");
    now = 4 * MINUTE;
    assert.equal(await luxia.userOf(cookie("a")), "a@example.com");
    assert.deepEqual(calls, ["a"]);
  });

  test("after the interval it asks LUXIA again", async () => {
    const luxia = identity();
    await luxia.userOf(cookie("a"));
    now = 5 * MINUTE;
    await luxia.userOf(cookie("a"));
    assert.deepEqual(calls, ["a", "a"]);
  });

  test("interval 0 never asks again for the same token, but a changed token is asked", async () => {
    const luxia = identity(0);
    await luxia.userOf(cookie("a"));
    now = 1000 * MINUTE;
    assert.equal(await luxia.userOf(cookie("a")), "a@example.com");
    assert.equal(await luxia.userOf(cookie("b")), "b@example.com");
    assert.deepEqual(calls, ["a", "b"]);
    await assert.rejects(identity(0).userOf(undefined), { code: "luxia_login_required" });
  });

  test("a changed token is asked right away and can be another user", async () => {
    const luxia = identity();
    await luxia.userOf(cookie("a"));
    assert.equal(await luxia.userOf(cookie("b")), "b@example.com");
    assert.deepEqual(calls, ["a", "b"]);
  });

  test("LUXIA saying login required on recheck throws, and the next call asks again", async () => {
    const luxia = identity();
    await luxia.userOf(cookie("a"));
    now = 5 * MINUTE;
    answer = async () => {
      throw loginRequired();
    };
    await assert.rejects(luxia.userOf(cookie("a")), { statusCode: 401, code: "luxia_login_required" });
    await assert.rejects(luxia.userOf(cookie("a")), { code: "luxia_login_required" });
    assert.equal(calls.length, 3);
  });

  test("a LUXIA outage keeps a verified token working and waits another interval before asking again", async () => {
    const luxia = identity();
    await luxia.userOf(cookie("a"));
    now = 5 * MINUTE;
    answer = async () => {
      throw unavailable();
    };
    assert.equal(await luxia.userOf(cookie("a")), "a@example.com");
    now = 9 * MINUTE;
    assert.equal(await luxia.userOf(cookie("a")), "a@example.com");
    assert.equal(calls.length, 2);
    now = 10 * MINUTE;
    answer = async () => "a2@example.com";
    assert.equal(await luxia.userOf(cookie("a")), "a2@example.com");
    assert.equal(calls.length, 3);
  });

  test("a LUXIA outage for a never-seen token is a 502", async () => {
    answer = async () => {
      throw unavailable();
    };
    await assert.rejects(identity().userOf(cookie("new")), { statusCode: 502, code: "luxia_unavailable" });
  });

  test("parallel calls for a stale token ask LUXIA once", async () => {
    const luxia = identity();
    await luxia.userOf(cookie("a"));
    now = 5 * MINUTE;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    answer = async (token) => {
      await gate;
      return `${token}@example.com`;
    };
    const results = Promise.all([luxia.userOf(cookie("a")), luxia.userOf(cookie("a")), luxia.userOf(cookie("a"))]);
    release();
    assert.deepEqual(await results, Array(3).fill("a@example.com"));
    assert.equal(calls.length, 2);
  });
});
