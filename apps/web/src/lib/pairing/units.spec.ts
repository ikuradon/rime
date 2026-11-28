/* oxlint-disable vitest/no-conditional-in-test, typescript/no-unsafe-type-assertion, eslint/max-lines-per-function, vitest/require-to-throw-message, import/max-dependencies -- 小さな部品の試験 */
import { expect, test, vi } from "vite-plus/test";
import type { DeviceInfo, DeviceList } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import { COMPARISON_MS, Deadline } from "./deadline.ts";
import { SAS_EMOJI } from "./emoji-table.ts";
import { shownEmoji, spokenEmoji } from "./emoji.ts";
import { acquirePairingLock, PairingLockError } from "./lock.ts";
import { FakeClocks, FakeLocks, locksOf } from "./integration-support.ts";
import { OfferStopped, planOffer } from "./offer.ts";
import { relayBody, relayView } from "./relay.ts";
import { POLL_MS, SasDriver } from "./sas-driver.ts";
import type { StartRecord } from "../storage/index.ts";

test("the emoji table is the Matrix v1.13 table: 64 entries, in order, with names", () => {
  expect(SAS_EMOJI).toHaveLength(64);
  expect(SAS_EMOJI[0]).toMatchObject({ name: "Dog", ja: "犬" });
  expect(SAS_EMOJI[4]?.name).toBe("Unicorn");
  expect(SAS_EMOJI[29]?.name).toBe("Heart");
  expect(SAS_EMOJI[36]?.name).toBe("Thumbs Up");
  expect(SAS_EMOJI[63]).toMatchObject({ name: "Pin", emoji: "\u{1F4CC}" });
  expect(new Set(SAS_EMOJI.map((entry) => entry.emoji)).size).toBe(64);
  expect(new Set(SAS_EMOJI.map((entry) => entry.name)).size).toBe(64);
});

test("seven indices show in order with duplicates kept; anything else is refused", () => {
  const shown = shownEmoji(Uint8Array.from([0, 0, 63, 5, 5, 5, 1]));
  expect(shown.map((item) => item.number)).toEqual([0, 0, 63, 5, 5, 5, 1]);
  expect(shown.map((item) => item.position)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(spokenEmoji(shown)).toContain("1番目 犬（Dog）、2番目 犬（Dog）、3番目 ピン（Pin）");
  expect(() => shownEmoji(Uint8Array.from([0, 1, 2]))).toThrow();
  expect(() => shownEmoji(Uint8Array.from([0, 1, 2, 3, 4, 5, 64]))).toThrow();
});

test("a deadline passes with either clock and never comes back", () => {
  const clocks = new FakeClocks(1_000_000, 0);
  const deadline = new Deadline(COMPARISON_MS, clocks);
  expect(deadline.expired()).toBe(false);
  // the wall clock set back does not extend it
  clocks.wallMs -= 10_000;
  clocks.monoMs += COMPARISON_MS;
  expect(deadline.expired()).toBe(true);
  clocks.monoMs = 0;
  clocks.wallMs = 1_000_000;
  expect(deadline.expired()).toBe(true);
  // a suspended tab: monotonic time stood still but the wall clock moved on
  const sleeper = new Deadline(COMPARISON_MS, new FakeClocks(0, 0));
  const woke = new FakeClocks(0, 0);
  const slept = new Deadline(COMPARISON_MS, woke);
  woke.wallMs += COMPARISON_MS + 1;
  expect(slept.expired()).toBe(true);
  expect(sleeper.remainingMs()).toBe(COMPARISON_MS);
});

test("the exclusive lock is taken once, released on demand, and absent locks mean no start", async () => {
  const locks = new FakeLocks();
  const first = await acquirePairingLock("https://rime.example", locksOf(locks));
  await expect(acquirePairingLock("https://rime.example", locksOf(locks))).rejects.toMatchObject({
    reason: "busy",
  });
  // another origin is another lock
  const other = await acquirePairingLock("https://other.example", locksOf(locks));
  first.release();
  other.release();
  await vi.waitFor(() => {
    expect(locks.isHeld("rime:pairing:https://rime.example")).toBe(false);
  });
  const again = await acquirePairingLock("https://rime.example", locksOf(locks));
  again.release();
  const none = new Map<string, Pick<LockManager, "request">>().get("none");
  await expect(acquirePairingLock("https://rime.example", none)).rejects.toBeInstanceOf(
    PairingLockError,
  );
});

test("relay answers are validated before anything is processed", () => {
  const good = relayView({
    expires_at: 100,
    messages: [{ role: "d2", message: { kind: "commit2", value: "AAAA" } }],
  });
  expect(good.messages[0]).toMatchObject({ role: "d2", kind: "commit2" });
  expect(
    relayView({ expires_at: 1, messages: [{ role: "d1", message: { kind: "cancel", value: "" } }] })
      .messages[0]?.value,
  ).toHaveLength(0);
  for (const bad of [
    null,
    { expires_at: "1", messages: [] },
    { expires_at: 1, messages: [{ role: "d3", message: { kind: "commit2", value: "AA" } }] },
    { expires_at: 1, messages: [{ role: "d1", message: { kind: "mystery", value: "AA" } }] },
    { expires_at: 1, messages: [{ role: "d1", message: { kind: "cancel", value: "AA" } }] },
    { expires_at: 1, messages: [{ role: "d1", message: { kind: "commit1", value: "" } }] },
    { expires_at: 1, messages: [{ role: "d1", message: { kind: "commit1", value: "A=" } }] },
    { expires_at: 1, messages: Array.from({ length: 17 }, () => ({})) },
  ]) {
    expect(() => relayView(bad)).toThrow(ApiFailure);
  }
  expect(relayBody("commit1", Uint8Array.from([251, 255]))).toEqual({
    kind: "commit1",
    value: "-_8",
  });
  expect(relayBody("cancel", new Uint8Array())).toEqual({ kind: "cancel", value: "" });
});

const k2 = "bb".repeat(32);
const pair = (purpose: "user" | "signer", state: "pending" | "active" | "revoked", id: string) => ({
  pair_id: id.repeat(32).slice(0, 64),
  purpose,
  state,
  device_share: "02" + "cc".repeat(32),
});
function listOf(devices: Partial<DeviceInfo>[]): DeviceList {
  return {
    account_id: "aa".repeat(32),
    user_key: "dd".repeat(32),
    signer_key: "ee".repeat(32),
    devices: devices.map((device) => ({
      device_key: k2,
      name: "x",
      kind: "browser",
      state: "enrolling",
      created_at: 0,
      pairs: [],
      ...device,
    })),
  };
}
const record = (pairId: string | null): StartRecord => ({
  origin: "https://rime.example",
  k1: "11".repeat(32),
  k2,
  accountId: "aa".repeat(32),
  generation: 1,
  purpose: "user",
  startOp: "22".repeat(32),
  lastTs: 1,
  enrollmentId: null,
  expiresAt: null,
  pairId,
  resolved: true,
});

test("the 4.5.3 table: fresh, B-only, complete, and the stops", () => {
  const a = pair("user", "active", "a1");
  const b = pair("signer", "active", "b1");
  expect(planOffer(listOf([]), k2, [])).toEqual({ kind: "fresh" });
  expect(planOffer(listOf([{ pairs: [] }]), k2, [])).toEqual({ kind: "fresh" });
  expect(planOffer(listOf([{ pairs: [pair("user", "revoked", "a0")] }]), k2, [])).toEqual({
    kind: "fresh",
  });
  expect(planOffer(listOf([{ pairs: [a] }]), k2, [record(a.pair_id)])).toEqual({
    kind: "b-only",
    retainedUserPairId: a.pair_id,
  });
  expect(planOffer(listOf([{ pairs: [a, b], state: "active" }]), k2, [])).toEqual({
    kind: "complete",
    pairIds: [a.pair_id, b.pair_id],
  });
  // an A the old generation's record does not name, or no record at all
  expect(() => planOffer(listOf([{ pairs: [a] }]), k2, [record("ff".repeat(32))])).toThrow(
    OfferStopped,
  );
  expect(() => planOffer(listOf([{ pairs: [a] }]), k2, [])).toThrow(OfferStopped);
  // a B without an A, a pending pair, or a revoked device
  expect(() => planOffer(listOf([{ pairs: [b] }]), k2, [])).toThrow(OfferStopped);
  expect(() => planOffer(listOf([{ pairs: [pair("signer", "pending", "b2")] }]), k2, [])).toThrow(
    OfferStopped,
  );
  expect(() => planOffer(listOf([{ state: "revoked" }]), k2, [])).toThrow(OfferStopped);
});

test("polling stays well under the relay limit: each device reads about once per 2 s", async () => {
  vi.useFakeTimers();
  try {
    let reads = 0;
    let posts = 0;
    const relay = {
      sid: "ab".repeat(16),
      create: () => {
        posts += 1;
        return Promise.resolve();
      },
      post: () => {
        posts += 1;
        return Promise.resolve();
      },
      read: () => {
        reads += 1;
        return Promise.resolve({ expiresAt: 4_000_000_000, messages: [] });
      },
    };
    const stop = new AbortController();
    const driver = new SasDriver({
      role: "d2",
      sid: relay.sid,
      attempt: { free: () => {} } as never,
      first: { kind: "commit2", value: new Uint8Array(32), free: () => {} } as never,
      relay: relay as never,
      deadline: new Deadline(COMPARISON_MS),
      guard: () => Promise.resolve(),
      serverNow: () => 1,
      signal: stop.signal,
    });
    driver.start();
    await vi.advanceTimersByTimeAsync(60_000);
    // two devices together: at most 150 requests in a minute, and the relay allows 180 per source
    expect(reads).toBeLessThanOrEqual(Math.ceil(60_000 / POLL_MS) + 1);
    expect(reads * 2 + posts * 2).toBeLessThanOrEqual(150);
    stop.abort();
    driver.stop();
  } finally {
    vi.useRealTimers();
  }
});
