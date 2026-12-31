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

/** `check` is one check of a job, `passes` both: the one of the decision and the one right before the signature. */
async function limited(saved?: object) {
  const db = tab(freshFactory());
  await seedCurrentAccount(db, device, account);
  if (saved !== undefined) await rawPut(db, STORES.permissionLog, table, saved);
  let last = 0;
  const check = (now: number, number = (last += 1)) =>
    scopedReserve(db, partition, 1, hex(20 + number), now);
  const passes = async (now: number, later = now) => {
    const number = (last += 1);
    return (await check(now, number)) === "reserved" && (await check(later, number)) === "reserved";
  };
  /** How many of `count` new jobs pass, one after the other. */
  const signed = async (count: number, now: number) => {
    let sum = 0;
    // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
    for (let index = 0; index < count; index += 1) sum += Number(await passes(now));
    return sum;
  };
  return { db, check, passes, signed };
}

test("a job that was given back before its signature counts for a minute from the check that let it sign", async () => {
  const { check, signed } = await limited();
  expect(await check(500, 90)).toBe("reserved");
  endWrites(Infinity);
  expect(await check(501, 90)).toBe("none");
  endWebkit();
  expect(await check(515, 90)).toBe("reserved");
  expect(await signed(10, 561)).toBe(9);
  expect(await signed(1, 574)).toBe(0);
  expect(await signed(1, 575)).toBe(1);
});

test("a clock that goes back between the two checks of a job meets the ten of its own minute", async () => {
  const { passes, signed } = await limited();
  expect(await signed(10, 500)).toBe(10);
  expect(await passes(560, 558)).toBe(false);
  expect(await passes(560, 559)).toBe(false);
  expect(await passes(560, 560)).toBe(true);
});

test("a table of an older build does not hold what that build dropped", async () => {
  // It noted ten of kind 1 at 500, and dropped them when it noted another kind at 560.
  const other = { client, eventKind: 2, reservedAt: 560, job: hex(80) };
  const { signed } = await limited({ lastSeen: 560, entries: [other] });
  expect(await signed(1, 558)).toBe(0);
  // That stays known when this build has written the table.
  expect(await signed(1, 561)).toBe(1);
  expect(await signed(1, 559)).toBe(0);
  expect(await signed(10, 560)).toBe(9);
});

test.each([
  ["15 seconds", 560, 545],
  ["a minute", 560, 501],
  ["ten minutes", 1100, 514],
])(
  "a worker whose clock is ahead by %s gives nobody else a second ten",
  async (_name, ahead, now) => {
    const { check, signed } = await limited();
    expect(await signed(10, 500)).toBe(10);
    expect(await check(ahead, 90)).toBe("reserved");
    expect(await signed(9, now)).toBe(0);
    // Not even the job of the wrong clock, when a worker with the right time takes it.
    expect(await check(now, 90)).toBe("limit");
  },
);

test.each([
  [15, "reserved"],
  [16, "limit"],
])("a request %i seconds behind the newest entry: %s", async (behind, expected) => {
  const db = tab(freshFactory());
  await seedCurrentAccount(db, device, account);
  expect(await scopedReserve(db, partition, 1, hex(20), 500)).toBe("reserved");
  expect(await scopedReserve(db, partition, 1, hex(21), 500 - behind)).toBe(expected);
  // The wrong clock may be the one behind: it holds back nobody else.
  expect(await scopedReserve(db, partition, 1, hex(22), 501)).toBe("reserved");
});

test("after a clock that was far ahead the limit holds until the time has almost caught up", async () => {
  const db = tab(freshFactory());
  await seedCurrentAccount(db, device, account);
  expect(await scopedReserve(db, partition, 1, hex(20), 1100)).toBe("reserved");
  expect(await scopedReserve(db, partition, 1, hex(21), 500)).toBe("limit");
  expect(await scopedReserve(db, partition, 1, hex(21), 1084)).toBe("limit");
  expect(await scopedReserve(db, partition, 1, hex(21), 1085)).toBe("reserved");
});
