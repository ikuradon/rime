/* oxlint-disable vitest/no-conditional-in-test -- 試験: 失敗した項目名の表示・条件つきの検査・ループの中の待ち */
import { expect, test } from "vite-plus/test";
import { DEFAULT_LIMITS, RateLimiter } from "./limiter.ts";

test("measurements are limited per name, errors per type, and everything in total", () => {
  let now = 0;
  const limiter = new RateLimiter(() => now);
  const { perName, total } = DEFAULT_LIMITS;
  for (let i = 0; i < perName; i += 1) expect(limiter.allow("push.received", false)).toBe(true);
  expect(limiter.allow("push.received", false)).toBe(false);
  expect(limiter.allow("job.timeline", false)).toBe(true);
  expect(limiter.allow("err|push|TypeError", true)).toBe(true);
  expect(limiter.allow("err|push|TypeError", true)).toBe(false);
  now += DEFAULT_LIMITS.windowMs + 1;
  expect(limiter.allow("push.received", false)).toBe(true);
  expect(limiter.allow("err|push|TypeError", true)).toBe(true);
  expect(total).toBeGreaterThan(perName);
});

test("errors have a combined cap and a rejection consumes nothing", () => {
  const limiter = new RateLimiter(() => 0);
  const { errorTotal } = DEFAULT_LIMITS;
  for (let i = 0; i < errorTotal; i += 1) expect(limiter.allow(`e${i}`, true)).toBe(true);
  expect(limiter.allow("another", true)).toBe(false);
  expect(limiter.allow("another", false)).toBe(true);
});

test("the overall cap applies across names", () => {
  const limiter = new RateLimiter(() => 0);
  let allowed = 0;
  for (let i = 0; i < 200; i += 1) if (limiter.allow(`name-${i}`, false)) allowed += 1;
  expect(allowed).toBe(DEFAULT_LIMITS.total);
});
