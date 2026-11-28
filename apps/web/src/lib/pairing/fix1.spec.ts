/* oxlint-disable eslint/no-promise-executor-return, typescript/strict-void-return, vitest/require-mock-type-parameters, typescript/unbound-method, typescript/strict-boolean-expressions, vitest/no-conditional-in-test, typescript/no-unsafe-type-assertion, eslint/max-lines-per-function, import/max-dependencies -- 追加の修正（t110 の High/Medium）の回帰試験。偽の部品で一点ずつ確かめる */
import { expect, test, vi } from "vite-plus/test";
import { ApiFailure, DurableRequests } from "../api/index.ts";
import { StorageCheck } from "../account/protocol.ts";
import { freshFactory, tab, testWriter } from "../storage/test-support.ts";
import { COMPARISON_MS, Deadline } from "./deadline.ts";
import { FakeClocks, FakeLocks, locksOf, newProfile } from "./integration-support.ts";
import { lockName } from "./lock.ts";
import { SasDriver } from "./sas-driver.ts";
import { Trial, TrialClosed } from "./trial.ts";

const origin = "https://rime.example";
const key = "ab".repeat(32);

// M2: the cleanup of an old registration runs while the lock is still held.
test("closing with a cleanup keeps the lock until the cleanup has finished", async () => {
  const profile = newProfile(origin);
  const trial = await Trial.acquire(profile.env(), "d1", key);
  await trial.begin("qr");
  const seen: boolean[] = [];
  const release = Promise.withResolvers<void>();
  const closing = trial.close("switch", async () => {
    seen.push(profile.locks.isHeld(lockName(origin)));
    await release.promise;
    seen.push(profile.locks.isHeld(lockName(origin)));
  });
  // the generation is closed at once, but another tab still cannot take the lock
  await expect(trial.guard()).rejects.toBeInstanceOf(TrialClosed);
  await vi.waitFor(() => {
    expect(seen).toHaveLength(1);
  });
  await expect(Trial.acquire(profile.env(), "d1", key)).rejects.toMatchObject({ reason: "busy" });
  release.resolve();
  await closing;
  expect(seen).toEqual([true, true]);
  expect(profile.locks.isHeld(lockName(origin))).toBe(false);
  (await Trial.acquire(profile.env(), "d1", key)).close("done").catch(() => {});
});

test("a cleanup that fails still releases the lock, and runs once", async () => {
  const profile = newProfile(origin);
  const trial = await Trial.acquire(profile.env(), "d1", key);
  await trial.begin("qr");
  const cleanup = vi.fn<() => Promise<void>>(() => Promise.reject(new ApiFailure("network")));
  await expect(trial.close("x", cleanup)).rejects.toMatchObject({ code: "network" });
  await trial.close("y", cleanup).catch(() => {});
  expect(cleanup).toHaveBeenCalledTimes(1);
  expect(profile.locks.isHeld(lockName(origin))).toBe(false);
});

// H2: a reply that arrives after the generation closed is not processed.
function fakeAttempt() {
  return {
    receive: vi.fn<(...args: unknown[]) => undefined>(() => {}),
    emojiIndices: vi.fn<() => Uint8Array>(() => {
      throw new Error("not yet");
    }),
    confirmLocal: vi.fn<() => never>(),
    finish: vi.fn<() => never>(),
    finishWithPin: vi.fn<() => never>(),
    free: vi.fn<() => void>(),
  };
}

function driverWith(options: {
  read: () => Promise<{ expiresAt: number; messages: unknown[] }>;
  guard: () => Promise<void>;
  clocks?: FakeClocks;
  deadline?: Deadline;
  role?: "d1" | "d2";
}) {
  const attempt = fakeAttempt();
  const post = vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve());
  const relay = {
    sid: "ab".repeat(16),
    create: post,
    post,
    read: vi.fn(options.read),
  };
  const clocks = options.clocks ?? new FakeClocks();
  const driver = new SasDriver({
    role: options.role ?? "d1",
    sid: relay.sid,
    attempt: attempt,
    first: {
      kind: options.role === "d2" ? "commit2" : "commit1",
      value: new Uint8Array(32),
      free: () => {},
    } as never,
    relay: relay as never,
    deadline: options.deadline ?? new Deadline(COMPARISON_MS, clocks),
    guard: options.guard,
    serverNow: () => 1,
    signal: new AbortController().signal,
    clocks,
    sleep: () => new Promise<void>((done) => setTimeout(done, 5)),
  });
  return { driver, attempt, relay, post, clocks };
}

test("H2: a relay answer that comes back after the generation closed is not processed", async () => {
  let open = true;
  const gate = Promise.withResolvers<void>();
  const { driver, attempt, post } = driverWith({
    role: "d2",
    guard: () => (open ? Promise.resolve() : Promise.reject(new TrialClosed("closed"))),
    read: async () => {
      await gate.promise;
      return {
        expiresAt: 4_000_000_000,
        messages: [{ role: "d1", kind: "commit1", value: new Uint8Array(32) }],
      };
    },
  });
  driver.start();
  await vi.waitFor(() => {
    expect(post).toHaveBeenCalled();
  });
  // the generation closes while the GET is in flight; then the answer arrives
  open = false;
  post.mockClear();
  gate.resolve();
  await expect(driver.result()).resolves.toEqual({ ok: false, reason: "closed" });
  expect(attempt.receive).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

// M1: nothing is sent once this device's 10 minutes are over, even a retransmission.
test("M1: after the 10 minutes a verified device sends no more retransmissions", async () => {
  const clocks = new FakeClocks();
  const confirm = { kind: "confirm1", value: new Uint8Array(32), free: () => {} };
  const { driver, attempt, post } = driverWith({
    clocks,
    guard: () => Promise.resolve(),
    read: () =>
      Promise.resolve({
        expiresAt: 4_000_000_000,
        messages: [{ role: "d2", kind: "confirm2", value: new Uint8Array(32) }],
      }),
  });
  // already verified locally; our confirmation never reached the relay
  attempt.emojiIndices.mockReturnValue(Uint8Array.from([1, 2, 3, 4, 5, 6, 7]));
  attempt.confirmLocal.mockReturnValue(confirm as never);
  attempt.finish.mockReturnValue({ free: () => {} } as never);
  let fail = true;
  post.mockImplementation(() =>
    fail ? Promise.reject(new ApiFailure("network")) : Promise.resolve(),
  );
  driver.start();
  await vi.waitFor(() => {
    expect(attempt.receive).toHaveBeenCalled();
  });
  // fake the user's approval path through the public API
  await driver.confirm();
  const outcome = await driver.result();
  expect(outcome.ok).toBe(true);
  const before = post.mock.calls.length;
  clocks.advance(COMPARISON_MS + 1);
  fail = false;
  await new Promise<void>((done) => setTimeout(done, 80));
  // the confirmation was never delivered, and after 10 minutes it must not be sent now
  expect(post.mock.calls.length).toBe(before);
});

// H2 (b): a storage challenge that is answered after the generation closed writes nothing.
test("H2: a challenge that arrives after the generation closed writes no share and posts no check", async () => {
  const db = tab(freshFactory());
  const gate = Promise.withResolvers<void>();
  const sent: string[] = [];
  const api = {
    origin,
    signer: { publicKey: key },
    sendBytes: async (_method: string, _target: string, body: Uint8Array) => {
      const text = new TextDecoder().decode(body);
      sent.push(text);
      if (text.includes("storage_challenge")) {
        await gate.promise;
        return { step: "storage_challenge", challenge_id: "cc".repeat(32), challenge: "AAAA" };
      }
      return { step: "active", pair_id: "dd".repeat(32) };
    },
  };
  const requests = new DurableRequests(testWriter(db), api as never);
  const storeAndRespond = vi.fn<() => Promise<Uint8Array>>(() =>
    Promise.resolve(new Uint8Array(1)),
  );
  let open = true;
  const check = new StorageCheck();
  const running = check.activate(
    { storeAndRespond } as never,
    requests,
    "ee".repeat(32),
    { share: { pairId: "dd".repeat(32) } as never, binding: {} as never },
    {} as never,
    () => (open ? Promise.resolve() : Promise.reject(new TrialClosed("closed"))),
  );
  await vi.waitFor(() => {
    expect(sent).toHaveLength(1);
  });
  open = false;
  gate.resolve();
  await expect(running).rejects.toBeInstanceOf(TrialClosed);
  expect(storeAndRespond).not.toHaveBeenCalled();
  expect(sent.filter((text) => text.includes("storage_check"))).toHaveLength(0);
});

void FakeLocks;
void locksOf;
