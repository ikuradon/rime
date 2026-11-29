import { expect, test } from "vite-plus/test";
import { mockConnection, freshFactory, hex, tab } from "../storage/test-support.ts";
import { runTestJob, seedCurrentAccount } from "../storage/test-job-support.ts";
import { reserveLocalSignature } from "./auto-sign.ts";
import { burstWarning, validSelection } from "./shared-proposal.ts";

const device = hex(1);
const client = hex(2);
const account = hex(3);
const partition = ["https://example.org", account, device] as const;

function scopedReserve(
  db: ReturnType<typeof tab>,
  scope: readonly [string, string, string],
  eventKind: number,
  job: string,
  now: number,
) {
  return runTestJob(db, scope[0], scope[1], job, (writer) =>
    reserveLocalSignature(db, scope, { client, eventKind, job }, now, writer),
  );
}

test("11 concurrent attempts across two SW connections consume exactly ten durable slots", async () => {
  const factory = freshFactory();
  const a = tab(factory);
  const b = tab(factory);
  await seedCurrentAccount(a, device, account);
  function reserve(number: number, now = 500) {
    // oxlint-disable-next-line vitest/no-conditional-in-test -- distribute attempts over two SW connections
    const db = number % 2 === 0 ? a : b;
    return scopedReserve(db, partition, 1, hex(20 + number), now);
  }
  const result = await Promise.all(Array.from({ length: 11 }, (_, index) => reserve(index)));
  expect(result.filter(Boolean)).toHaveLength(10);
  const winner = result.indexOf(true);
  const loser = result.indexOf(false);
  expect(await reserve(winner, 559)).toBe(true);
  expect(await reserve(loser, 559)).toBe(false);
  expect(await reserve(loser, 560)).toBe(true);
  expect(await reserve(winner, 559)).toBe(false);
  expect(await reserve(loser, Number.NaN)).toBe(false);
  expect(await scopedReserve(b, partition, 20, hex(80), 560)).toBe(true);
  const differentDevice = tab(freshFactory());
  await seedCurrentAccount(differentDevice, hex(4), account);
  expect(
    await scopedReserve(differentDevice, [partition[0], account, hex(4)], 1, hex(81), 500),
  ).toBe(true);
  const differentAccount = tab(freshFactory());
  await seedCurrentAccount(differentAccount, device, hex(5));
  expect(
    await scopedReserve(differentAccount, [partition[0], hex(5), device], 1, hex(82), 500),
  ).toBe(true);
});

test("an unavailable database cannot authorize an automatic signature and burst approval stays once-only", async () => {
  const db = mockConnection(() => Promise.reject(new Error("blocked")));
  expect(
    await reserveLocalSignature(db, partition, { client, eventKind: 1, job: hex(80) }, 500),
  ).toBe(false);
  const display = {
    method: "sign_event",
    appName: client,
    eventKind: 1,
    summary: `kind 1 · ${burstWarning}`,
  };
  expect(validSelection(display, { action: "once" })).toBe(true);
  expect(validSelection(display, { action: "deny" })).toBe(true);
  expect(validSelection(display, { action: "always" })).toBe(false);
});
