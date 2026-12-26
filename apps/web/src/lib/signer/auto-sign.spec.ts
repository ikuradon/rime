import { afterEach, expect, test } from "vite-plus/test";
import { mockConnection, freshFactory, hex, rawGet, rawPut, tab } from "../storage/test-support.ts";
import { endWebkit, webkit } from "../storage/browser-abort-support.ts";
import { revokedKey } from "../storage/current-device.ts";
import { STORES } from "../storage/schema.ts";
import { runTestJob, seedCurrentAccount } from "../storage/test-job-support.ts";
import { reserveLocalSignature } from "./auto-sign.ts";
import { burstWarning, validSelection } from "./shared-proposal.ts";

afterEach(endWebkit);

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
  expect(result.filter((kind) => kind === "reserved")).toHaveLength(10);
  const winner = result.indexOf("reserved");
  const loser = result.indexOf("limit");
  expect(await reserve(winner, 559)).toBe("reserved");
  expect(await reserve(loser, 559)).toBe("limit");
  expect(await reserve(loser, 560)).toBe("reserved");
  expect(await reserve(loser, Number.NaN)).toBe("none");
  expect(await scopedReserve(b, partition, 20, hex(80), 560)).toBe("reserved");
  const differentDevice = tab(freshFactory());
  await seedCurrentAccount(differentDevice, hex(4), account);
  expect(
    await scopedReserve(differentDevice, [partition[0], account, hex(4)], 1, hex(81), 500),
  ).toBe("reserved");
  const differentAccount = tab(freshFactory());
  await seedCurrentAccount(differentAccount, device, hex(5));
  expect(
    await scopedReserve(differentAccount, [partition[0], hex(5), device], 1, hex(82), 500),
  ).toBe("reserved");
});

test("an unavailable database cannot authorize an automatic signature and burst approval stays once-only", async () => {
  const db = mockConnection(() => Promise.reject(new Error("blocked")));
  expect(
    await reserveLocalSignature(db, partition, { client, eventKind: 1, job: hex(80) }, 500),
  ).toBe("none");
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

const table = [...partition, "auto-sign"];
const isTable = (key: IDBValidKey | undefined) => Array.isArray(key) && key.at(-1) === "auto-sign";

/** The browser ends the first `count` writes to the table. Returns how many were tried. */
function endWrites(count: number) {
  let writes = 0;
  webkit(() => "commit", {
    alone: true,
    cuts: (key) => {
      if (!isTable(key)) return false;
      writes += 1;
      return writes <= count;
    },
  });
  return () => writes;
}

test("workers side by side with clocks two seconds apart and ended writes: exactly ten, and the rest meets the limit", async () => {
  const factory = freshFactory();
  await seedCurrentAccount(tab(factory), device, account);
  // About two tries of each.
  const writes = endWrites(26);
  const results = await Promise.all(
    Array.from({ length: 13 }, (_, number) =>
      scopedReserve(tab(factory), partition, 1, hex(20 + number), 500 + (number % 3)),
    ),
  );
  expect(results.toSorted()).toEqual([
    ...Array.from({ length: 3 }, () => "limit"),
    ...Array.from({ length: 10 }, () => "reserved"),
  ]);
  expect(writes()).toBe(26 + 13);
});

test("a write that never succeeds reserves nothing, and is not the limit", async () => {
  const db = tab(freshFactory());
  await seedCurrentAccount(db, device, account);
  endWrites(Infinity);
  expect(await scopedReserve(db, partition, 1, hex(20), 500)).toBe("none");
  endWebkit();
  expect(await rawGet(db, STORES.permissionLog, table)).toBeUndefined();
  expect(await scopedReserve(db, partition, 1, hex(20), 500)).toBe("reserved");
});

test("a device revoked during the job reserves nothing", async () => {
  const db = tab(freshFactory());
  await seedCurrentAccount(db, device, account);
  const request = { client, eventKind: 1, job: hex(20) };
  const reserved = await runTestJob(db, partition[0], account, request.job, async (writer) => {
    await rawPut(db, STORES.meta, revokedKey(partition[0], device), { account });
    return reserveLocalSignature(db, partition, request, 500, writer);
  });
  expect(reserved).toBe("none");
  expect(await rawGet(db, STORES.permissionLog, table)).toBeUndefined();
});

test.each([
  ["far behind", 500, 10],
  ["far ahead, and is right again", 90_000, 100],
])(
  "a clock that was %s opens no second ten, and the limit ends a minute after the newest entry",
  async (_name, now, later) => {
    const db = tab(freshFactory());
    await seedCurrentAccount(db, device, account);
    let number = 20;
    const ask = (at: number) => scopedReserve(db, partition, 1, hex((number += 1)), at);
    /* oxlint-disable eslint/no-await-in-loop -- one after the other */
    expect(await ask(now)).toBe("reserved");
    for (let count = 1; count < 10; count += 1) expect(await ask(later + count)).toBe("reserved");
    /* oxlint-enable eslint/no-await-in-loop */
    expect(await ask(later + 10)).toBe("limit");
    expect(await ask(now)).toBe("limit");
    expect(await ask(now + 59)).toBe("limit");
    expect(await ask(now + 60)).toBe("reserved");
  },
);
