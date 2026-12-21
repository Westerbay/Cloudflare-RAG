import assert from "node:assert/strict";
import test from "node:test";
import { ServiceSleeping } from "../src/shared/application/service-sleeping.ts";
import { ServiceAvailability } from "../src/shared/infrastructure/availability.ts";

test("wrapped quota errors use the failure time across UTC midnight", async () => {
  const availability = new ServiceAvailability();
  let now = Date.parse("2026-10-15T23:59:59Z");
  await assert.rejects(availability.run("workers_ai", async () => {
    now += 2000;
    throw new Error("Binding failed", { cause: Object.assign(new Error("Account limited"), { code: 3036 }) });
  }, () => now), error => {
    assert.ok(error instanceof ServiceSleeping);
    assert.equal(error.pause.resetAt, Date.parse("2026-10-17T00:00:00Z"));
    return true;
  });
});

test("only explicit Workers AI daily limits pause until UTC midnight", async () => {
  const now = Date.parse("2026-12-20T19:58:10Z");
  const reset = Date.parse("2026-12-21T00:00:00Z");
  const cases: [unknown, boolean][] = [
    [new Error("Binding failed", { cause: { internalCode: 3036 } }), true],
    [{ errors: [{ code: "3036" }] }, true],
    [new Error("Workers AI returned error code 3036: account limited"), true],
    [new Error("4006: you have used up your daily free allocation of 10,000 neurons"), true],
    [new Error("4006: unknown error"), false],
    [new Error("3036 neurons used today"), false],
    [new Error("AI_ERROR: 3040: Capacity temporarily exceeded, request 3036"), false],
    [new Error("HTTP 429: Too many requests"), false],
    [new Error("Daily usage: 3036 neurons"), false],
  ];
  for (const [failure, daily] of cases) {
    const availability = new ServiceAvailability();
    await assert.rejects(availability.run("workers_ai", () => Promise.reject(failure), () => now), error => {
      assert.ok(error instanceof ServiceSleeping);
      assert.equal(error.pause.resetAt, daily ? reset : undefined);
      assert.equal(error.pause.retryAt, daily ? reset : now + 60_000);
      return true;
    });
  }
});

test("an overlapping temporary failure cannot shorten a recognized daily quota pause", async () => {
  const availability = new ServiceAvailability();
  const now = () => Date.parse("2026-10-15T12:00:00Z");
  let release: () => void = () => { throw new Error("Operation did not start"); };
  const pending = new Promise<void>(resolve => { release = resolve; });
  const transient = availability.run("vectorize", async () => {
    await pending;
    throw new Error("Temporarily unavailable");
  }, now);
  const assertion = assert.rejects(transient, error => {
    assert.ok(error instanceof ServiceSleeping);
    assert.equal(error.pause.service, "workers_ai");
    assert.equal(error.pause.resetAt, Date.parse("2026-10-16T00:00:00Z"));
    return true;
  });
  await assert.rejects(availability.run("workers_ai", async () => {
    throw new Error("AI_ERROR: 3036");
  }, now), ServiceSleeping);
  release();
  await assertion;
});
