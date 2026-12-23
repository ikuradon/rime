// Giving up a kit sends its two cancels and then only tidies up: a main database that stopped answering (B1) must not
// hold the button.
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type * as AccountModule from "../account/index.ts";
import type * as OfferAnchor from "../account/offer-anchor.ts";
import type * as Reshare from "../account/reshare.ts";
import type { ApiClient } from "../api/index.ts";
import type * as Storage from "../storage/index.ts";
import type { Account } from "./account-flow.ts";
import { addKit } from "./kit-offer.ts";

const mocks = vi.hoisted(() => ({
  cancel: vi.fn<(id: string) => Promise<void>>(() => Promise.resolve()),
}));

vi.mock("./client-settings.ts", () => ({ snapshotOf: () => Promise.resolve({}) }));
vi.mock("../storage/index.ts", async (original) => ({
  ...(await original<typeof Storage>()),
  acquireRegistration: () =>
    Promise.resolve({
      writer: {},
      signal: new AbortController().signal,
      end: () => new Promise<void>(() => {}),
    }),
  observeCurrentPairing: () => Promise.resolve({ identity: { accountId: "account", anchor: {} } }),
  loadEnrollment: () => Promise.resolve(),
  loadOp: () => Promise.resolve(),
  finishOfferedReshare: () => new Promise<void>(() => {}),
}));
vi.mock("../account/offer-anchor.ts", async (original) => ({
  ...(await original<typeof OfferAnchor>()),
  offerAnchor: () => ({}),
  sealGate: () => ({}),
}));
vi.mock("../account/reshare.ts", async (original) => ({
  ...(await original<typeof Reshare>()),
  pairingInvite: () => ({ device_key: "kit" }),
  storedSource: () => ({}),
  offerDevice: () =>
    Promise.resolve({
      user: { enrollmentId: "user-enrollment", pairId: "user-pair" },
      signer: { enrollmentId: "signer-enrollment", pairId: "signer-pair" },
    }),
}));
vi.mock("../account/index.ts", async (original) => ({
  ...(await original<typeof AccountModule>()),
  registrationClient: () => ({}),
  cancelEnrollment: (_api: ApiClient, id: string) => mocks.cancel(id),
}));

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

test("giving up answers in seconds when the main database holds the clean-up forever", async () => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the mocked offer reads only these fields
  const account = {
    rt: { db: {}, origin: "https://example.com", wasm: {} },
    key: { publicKey: "donor" },
    accountId: "account",
    log: {},
    api: { withRequestTimeout: () => ({ interruptOnAbort: () => ({}) }) },
  } as unknown as Account;
  const offer = await addKit(account, "rime-pair:test", "Kit");
  const closed = vi.fn<() => void>();
  const answer = offer.giveUp?.(closed);
  // The server has closed both: the attempt is over for the page, although the clean-up still waits (t542).
  await vi.advanceTimersByTimeAsync(0);
  expect(closed).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(6000);
  await expect(answer).resolves.toBe("given-up");
  expect(mocks.cancel.mock.calls).toEqual([["user-enrollment"], ["signer-enrollment"]]);
});
