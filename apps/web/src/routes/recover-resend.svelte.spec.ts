// oxlint-disable vitest/require-mock-type-parameters, max-classes-per-file, import/max-dependencies -- The fake channel and browser keep only the calls the recovery page uses.
// F9 R-b 追補 3（t386）: N の公開の結果が不明（503）の後の「確認し直す」は、同じ公開の要求を送り直す
// （docs/i6-log-repair.md:663,694–709,724、L129 の N の行）。最初の 503 の後にキットの窓との通信を閉じても、
// 保持した登録のリースは終わらない。保留の間の再送は、そのリースの書き手と API で送る。
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { locks } from "node:worker_threads";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { SyncHead } from "@rime/api-types";
import { ApiFailure } from "../lib/api/index.ts";
import type * as recoveryFlow from "../lib/account/recovery-flow.ts";
import type * as repairFlow from "../lib/account/repair-flow.ts";
import {
  acquireRegistration,
  registrationSignal,
  type RegistrationLease,
} from "../lib/storage/index.ts";
import { freshFactory, tab } from "../lib/storage/test-support.ts";
import { RepairUnconfirmed } from "../lib/sync/repair-publish.ts";
import { REPAIR_DONE, REPAIR_UNCONFIRMED } from "../lib/ui/repair-text.ts";

const NONCE = "ab".repeat(32);
const HEAD: SyncHead = { seq: 7, hash: "07".repeat(32) };

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  receive: vi.fn(),
  channels: [] as { signal: AbortSignal; closed: boolean; close(): void }[],
}));

vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));
vi.mock("$app/navigation", () => ({ beforeNavigate: () => {}, replaceState: () => {} }));
vi.mock("../lib/account/recovery-runtime.ts", () => ({
  get webOrigin() {
    return location.origin;
  },
  kitOrigin: "https://kit.example",
  storageBlockedMessage: "blocked",
  loadKitWasm: () => Promise.resolve({}),
  recoveryError: (cause: unknown) => (cause instanceof ApiFailure ? cause.code : "error"),
}));
vi.mock("../lib/account/recovery-channel.ts", () => ({
  recoveryNonce: (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value),
  RecoveryChannel: class {
    private readonly abort = new AbortController();
    closed = false;
    constructor() {
      mocks.channels.push(this);
    }
    get signal() {
      return this.abort.signal;
    }
    send() {}
    reportFailure() {}
    close() {
      this.closed = true;
      this.abort.abort();
    }
  },
}));
vi.mock("../lib/account/recovery-flow.ts", async (original) => ({
  ...(await original<typeof recoveryFlow>()),
  acceptPopup: () => Promise.resolve(),
}));
vi.mock("../lib/account/repair-flow.ts", async (original) => ({
  ...(await original<typeof repairFlow>()),
  receiveRepair: mocks.receive,
}));
vi.mock("../lib/account/recovery.ts", () => ({ RecoveryBrowser: { open: mocks.open } }));
vi.mock("../lib/storage/index.ts", async (original) => ({
  ...(await original<object>()),
  Connection: class Connection {
    close() {}
  },
}));

const { default: Page } = await import("./recover/+page.svelte");

/** RecoveryBrowser.open と同じく、渡された signal で登録のリースを取る N。 */
function browserWithLease() {
  const db = tab(freshFactory());
  const leased = Promise.withResolvers<RegistrationLease>();
  const browser = {
    lease: undefined as RegistrationLease | undefined,
    free: vi.fn(() => {
      void browser.lease?.end();
    }),
  };
  mocks.open.mockImplementation(
    async (
      _wasm: unknown,
      _db: unknown,
      origin: string,
      _start: boolean,
      _fetch: unknown,
      signal: AbortSignal,
    ) => {
      browser.lease = await acquireRegistration(db, { kind: "recover", origin, signal });
      leased.resolve(browser.lease);
      return browser;
    },
  );
  return { db, browser, leased: leased.promise };
}

/**
 * 同じ公開の本文の再送（repair-publish.ts の `finish`）。登録の書き手が有効なときだけ送れる
 * （registrationClient の API は、送る前にリースの signal を照合する）。
 */
function sameRequest(lease: () => RegistrationLease | undefined) {
  const sent: string[] = [];
  const body = JSON.stringify({ candidate: "cd".repeat(32), epoch: 3 });
  const send = vi.fn(() => {
    const held = lease();
    if (held === undefined) throw new Error("no lease");
    registrationSignal(held.writer)?.throwIfAborted();
    sent.push(body);
  });
  /** 同じ本文を送り直し、`reply` の応答を返す（送れなければ拒否）。 */
  const resend = (reply: () => Promise<SyncHead> = () => Promise.resolve(HEAD)) =>
    new Promise<void>((resolve) => {
      send();
      resolve();
    }).then(reply);
  return { sent, body, send, resend };
}

beforeEach(() => {
  vi.stubGlobal("navigator", { locks });
  Object.defineProperty(window, "opener", {
    value: {},
    writable: true,
    configurable: true,
  });
  history.replaceState(null, "", `#repair-${NONCE}`);
});

afterEach(() => {
  cleanup();
  mocks.channels.length = 0;
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, "", "#");
});

test("after a 503 and the kit channel closing, 確認し直す resends the same publication and saves H+1", async () => {
  const { db, browser, leased } = browserWithLease();
  const request = sameRequest(() => browser.lease);
  const release = vi.fn<() => void>();
  mocks.receive.mockImplementation(() => {
    // 最初の公開の要求は 503（結果が不明）。
    request.send();
    throw new RepairUnconfirmed(() => request.resend(), release);
  });
  render(Page);
  const lease = await leased;
  const again = await screen.findByRole("button", { name: "確認し直す" });
  expect(screen.getByText(REPAIR_UNCONFIRMED)).toBeTruthy();
  // 外側の run はキットの窓との通信を閉じた。保持したブラウザの登録のリースは続く。
  expect(mocks.channels[0]?.closed).toBe(true);
  expect(lease.signal.aborted).toBe(false);
  expect(browser.free).not.toHaveBeenCalled();

  await fireEvent.click(again);
  expect(await screen.findByText(REPAIR_DONE)).toBeTruthy();
  // 同じ本文を二度送り、新しい候補は作らない（受け取りは一度だけ）。
  expect(request.sent).toEqual([request.body, request.body]);
  expect(mocks.receive).toHaveBeenCalledOnce();
  expect(mocks.open).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
  expect(browser.free).toHaveBeenCalledOnce();
  expect(screen.queryByRole("alert")).toBeNull();
  db.close();
});

test("a resend that is still 503 keeps the same unconfirmed screen and the lease for the next resend", async () => {
  const { db, browser, leased } = browserWithLease();
  const request = sameRequest(() => browser.lease);
  const reply = vi
    .fn<() => Promise<SyncHead>>()
    .mockRejectedValueOnce(new ApiFailure("unavailable", 503))
    .mockResolvedValueOnce(HEAD);
  mocks.receive.mockImplementation(() => {
    request.send();
    throw new RepairUnconfirmed(() => request.resend(reply), vi.fn<() => void>());
  });
  render(Page);
  const lease = await leased;
  await fireEvent.click(await screen.findByRole("button", { name: "確認し直す" }));
  await vi.waitFor(() => {
    expect(reply).toHaveBeenCalledOnce();
  });
  const again = await screen.findByRole("button", { name: "確認し直す" });
  expect(screen.getByText(REPAIR_UNCONFIRMED)).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(lease.signal.aborted).toBe(false);
  await fireEvent.click(again);
  expect(await screen.findByText(REPAIR_DONE)).toBeTruthy();
  expect(request.sent).toEqual([request.body, request.body, request.body]);
  db.close();
});

test("the kit closing before the publication result still ends N's lease", async () => {
  const { db, browser, leased } = browserWithLease();
  mocks.receive.mockImplementation(async () => {
    const lease = await leased;
    // キットの窓が閉じた（通信の signal が止まった）。受け取りの途中の N は、登録のリースも止める。
    mocks.channels[0]?.close();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(lease.signal.aborted).toBe(true);
    throw new Error("recovery_channel");
  });
  render(Page);
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(browser.free).toHaveBeenCalledOnce();
  expect(screen.queryByRole("button", { name: "確認し直す" })).toBeNull();
  db.close();
});

test("leaving the page ends the held lease and releases the unconfirmed publication", async () => {
  const { db, browser, leased } = browserWithLease();
  const release = vi.fn<() => void>();
  mocks.receive.mockImplementation(() => {
    throw new RepairUnconfirmed(() => Promise.reject(new Error("unused")), release);
  });
  const { unmount } = render(Page);
  const lease = await leased;
  await screen.findByRole("button", { name: "確認し直す" });
  expect(lease.signal.aborted).toBe(false);
  unmount();
  expect(lease.signal.aborted).toBe(true);
  expect(release).toHaveBeenCalledOnce();
  expect(browser.free).toHaveBeenCalledOnce();
  db.close();
});

test("the kit closing after the publication started does not stop N's publication or its resend", async () => {
  const { db, browser, leased } = browserWithLease();
  const request = sameRequest(() => browser.lease);
  mocks.receive.mockImplementation(
    async (_peer: unknown, _browser: unknown, progress: (step: string) => void) => {
      const lease = await leased;
      progress("publishing");
      // 公開の要求の間にキットの窓が閉じた。送っている公開と、その後の同じ再送は止まらない。
      mocks.channels[0]?.close();
      expect(lease.signal.aborted).toBe(false);
      request.send();
      throw new RepairUnconfirmed(() => request.resend(), vi.fn<() => void>());
    },
  );
  render(Page);
  await fireEvent.click(await screen.findByRole("button", { name: "確認し直す" }));
  expect(await screen.findByText(REPAIR_DONE)).toBeTruthy();
  expect(request.sent).toEqual([request.body, request.body]);
  expect(browser.free).toHaveBeenCalledOnce();
  db.close();
});
