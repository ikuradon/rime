// t468 (review t472 P3-1): the SAS pairing re-reads the log after the peer is selected and chooses the sealed anchor
// again from that snapshot. A repair this device crosses while the SAS comparison waits must change what it seals.
import { beforeEach, expect, test, vi } from "vite-plus/test";
import type { SyncHead } from "@rime/api-types";
import { RepairAnchorMissing } from "../account/offer-anchor.ts";
import type * as QrCleanup from "../account/qr-cleanup.ts";
import type * as Reshare from "../account/reshare.ts";
import type { ReshareChannel } from "../account/reshare.ts";
import type * as Storage from "../storage/index.ts";
import type { SyncWasm } from "../sync/wasm.ts";
import type { Account } from "./account-flow.ts";
import { offerBrowser } from "./qr-offer.ts";

const mocks = vi.hoisted(() => ({
  snapshots: [] as object[],
  sealed: [] as Uint8Array[],
  ended: 0,
}));

vi.mock("./client-settings.ts", () => ({
  snapshotOf: () => {
    const next = mocks.snapshots.shift();
    if (next === undefined) throw new Error("unexpected snapshot");
    return Promise.resolve(next);
  },
}));
vi.mock("../storage/index.ts", async (original) => ({
  ...(await original<typeof Storage>()),
  acquireRegistration: () =>
    Promise.resolve({
      writer: {},
      end: () => {
        mocks.ended += 1;
        return Promise.resolve();
      },
    }),
  observeCurrentPairing: () =>
    Promise.resolve({ identity: { accountId: "account", anchor: pairing } }),
  recordQr: () => Promise.resolve(),
}));
vi.mock("../account/writer-client.ts", () => ({
  registrationClient: () => ({ withSignal: () => ({}) }),
}));
vi.mock("../account/qr-cleanup.ts", async (original) => ({
  ...(await original<typeof QrCleanup>()),
  settleDonor: () => Promise.resolve(),
}));
vi.mock("../account/reshare.ts", async (original) => ({
  ...(await original<typeof Reshare>()),
  storedSource: (
    _wasm: unknown,
    _db: unknown,
    _key: unknown,
    _account: unknown,
    anchor: Uint8Array,
  ) => {
    mocks.sealed.push(anchor);
    return {};
  },
  offerReshareOn: () => Promise.resolve({ pairId: "pair" }),
}));

/** Test anchor bytes: [seq]. The fake core reads its head from them, as `TrustAnchor.fromBytes` does. */
function head(seq: number): SyncHead {
  return { seq, hash: seq.toString(16).padStart(64, "0") };
}
const fake = {
  TrustAnchor: {
    fromBytes(value: Uint8Array) {
      return { head: head(value[0] ?? 0), free() {} };
    },
  },
};
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- offerAnchor uses only fromBytes(...).head and free()
const wasm = fake as unknown as Pick<SyncWasm, "TrustAnchor">;
// N's pairing anchor (at or before P) and the H+1 it crosses while the SAS comparison waits.
const pairing = Uint8Array.of(3);
const hPlus1 = Uint8Array.of(6);

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- offerBrowser reads only these fields before the mocked offer
const account = {
  rt: { db: {}, origin: "https://example.com", wasm },
  key: { publicKey: "donor" },
  accountId: "account",
  log: {},
  api: { interruptOnAbort: () => ({}) },
} as unknown as Account;

let selected = 0;
function select(): Promise<ReshareChannel> {
  selected += 1;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the mocked offer never uses the channel
  return Promise.resolve({ recipientKey: "peer" } as unknown as ReshareChannel);
}

beforeEach(() => {
  mocks.snapshots.length = 0;
  mocks.sealed.length = 0;
  mocks.ended = 0;
  selected = 0;
});

test("a repair crossed during the SAS comparison seals its H+1 anchor, not the pairing anchor", async () => {
  mocks.snapshots.push({}, { repair: head(6), repairAnchor: hPlus1 });
  await offerBrowser(account, "Paired browser", select, undefined, "sas");
  expect(selected).toBe(1);
  expect(mocks.sealed).toEqual([hPlus1]);
});

test("a repair crossed during the SAS comparison without its anchor stops before any offer", async () => {
  mocks.snapshots.push({}, { repair: head(6) });
  await expect(offerBrowser(account, "Paired browser", select, undefined, "sas")).rejects.toThrow(
    RepairAnchorMissing,
  );
  expect(selected).toBe(1);
  expect(mocks.sealed).toEqual([]);
  expect(mocks.ended).toBe(1);
});

test("a row that cannot hand an anchor stops before waiting for the peer", async () => {
  mocks.snapshots.push({ repair: head(6) });
  await expect(offerBrowser(account, "Paired browser", select, undefined, "sas")).rejects.toThrow(
    RepairAnchorMissing,
  );
  expect(selected).toBe(0);
  expect(mocks.sealed).toEqual([]);
});
