// oxlint-disable eslint/max-lines-per-function -- each sender's case keeps its pause, repair and resume together
// t485 P2-1: an add is delayed after its log read and before the roster fetch. A whole repair completes meanwhile
// (another device publishes H+1, and this device's next read crosses it). On resumption the add must not seal the
// anchor it chose before. Each sender (kit, QR with and without SAS, the retained-user retry) refuses before
// anything is sealed or sent. The offers are mocked at the roster fetch: they take a ticket, pass the source's gate
// and only then record the anchor they would seal.
import { beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { SyncHead } from "@rime/api-types";
import { RepairMovedDuringAdd } from "../account/offer-anchor.ts";
import type * as QrCleanup from "../account/qr-cleanup.ts";
import type * as Reshare from "../account/reshare.ts";
import type { ReshareChannel, ReshareSource } from "../account/reshare.ts";
import type * as Storage from "../storage/index.ts";
import type { SyncWasm } from "../sync/wasm.ts";
import type { Account } from "./account-flow.ts";
import { addKit } from "./kit-offer.ts";
import { offerBrowser } from "./qr-offer.ts";

const mocks = vi.hoisted(() => ({
  snapshots: [] as object[],
  reads: 0,
  tickets: [] as string[],
  sealed: [] as Uint8Array[],
  ended: 0,
  retained: false,
  reached: undefined as (() => void) | undefined,
  resume: Promise.resolve(),
  // Holds the signer purpose before its ticket (t489 P3-1: the gate waits for every purpose of the attempt).
  signerTicket: Promise.resolve(),
}));

vi.mock("./client-settings.ts", () => ({
  snapshotOf: () => {
    mocks.reads += 1;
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
      signal: new AbortController().signal,
      end: () => {
        mocks.ended += 1;
        return Promise.resolve();
      },
    }),
  observeCurrentPairing: () =>
    Promise.resolve({ identity: { accountId: "account", anchor: pairing } }),
  recordQr: () => Promise.resolve(),
  loadEnrollment: () => Promise.resolve(),
  loadOp: () => Promise.resolve(),
}));
vi.mock("../account/writer-client.ts", () => ({
  registrationClient: () => ({ withSignal: () => ({}) }),
}));
vi.mock("../account/qr-cleanup.ts", async (original) => ({
  ...(await original<typeof QrCleanup>()),
  settleDonor: () =>
    Promise.resolve(
      mocks.retained
        ? {
            state: "enrolling",
            kind: "browser",
            pairs: [{ state: "active", purpose: "user", pair_id: "kept" }],
          }
        : undefined,
    ),
  hasRetainedDonorEvidence: () => Promise.resolve(true),
}));

/** The offer for one purpose, from the roster fetch on: wait while paused, take a ticket, pass the gate, seal. */
async function purposeOffer(source: ReshareSource, purpose: string) {
  mocks.reached?.();
  await mocks.resume;
  if (purpose === "signer") await mocks.signerTicket;
  mocks.tickets.push(purpose);
  await source.gate?.arrive();
  mocks.sealed.push(source.anchor.slice());
  return { enrollmentId: purpose, pairId: purpose, expiresAt: 1, context: new Uint8Array() };
}
vi.mock("../account/reshare.ts", async (original) => ({
  ...(await original<typeof Reshare>()),
  offerReshareOn: (
    _wasm: unknown,
    _db: unknown,
    _api: unknown,
    source: ReshareSource,
    _channel: unknown,
    _name: unknown,
    _kind: unknown,
    purpose: string,
  ) => purposeOffer(source, purpose),
  offerDevice: async (_wasm: unknown, _db: unknown, _api: unknown, source: ReshareSource) => {
    const [user, signer] = await Promise.all([
      purposeOffer(source, "user"),
      purposeOffer(source, "signer"),
    ]);
    return { user, signer };
  },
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
// The sender's pairing anchor (before X), a first repair's H+1 and a later repair's H+1.
const pairing = Uint8Array.of(3);
const hPlus1 = Uint8Array.of(6);
const later = Uint8Array.of(12);
const beforeRepair = {};
const afterRepair = { repair: head(6), repairAnchor: hPlus1 };
const afterLater = { repair: head(12), repairAnchor: later };

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the senders read only these fields before the mocked offers
const account = {
  rt: { db: {}, origin: "https://example.com", wasm },
  key: { publicKey: "donor" },
  accountId: "account",
  log: {},
  api: { interruptOnAbort: () => ({}) },
} as unknown as Account;

const invite = `rime-pair:${btoa(
  JSON.stringify({
    v: 1,
    server: "https://example.com",
    device_key: "a".repeat(64),
    pairing_secret: btoa(String.fromCodePoint(...new Uint8Array(32)))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/u, ""),
  }),
)
  .replaceAll("+", "-")
  .replaceAll("/", "_")
  .replace(/=+$/u, "")}`;

function select(): Promise<ReshareChannel> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the mocked offers never use the channel
  return Promise.resolve({ recipientKey: "peer" } as unknown as ReshareChannel);
}

/**
 * Starts an add, waits until it reaches the roster fetch (after its log reads), and resumes it. `reread` is what this
 * device reads after the repair completed.
 */
async function spanning<T>(start: () => Promise<T>, reread: object): Promise<T> {
  let release!: () => void;
  mocks.resume = new Promise((resolve) => {
    release = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    mocks.reached = resolve;
  });
  const result = start();
  result.catch(() => {});
  await reached;
  // Another device completes the repair here. The paused add holds a snapshot from before it.
  expect(mocks.snapshots).toEqual([]);
  mocks.snapshots.push(reread);
  release();
  return result;
}

const senders = [
  {
    name: "the kit page",
    reads: [beforeRepair],
    start: () => addKit(account, invite, "Recovery kit"),
  },
  {
    name: "a QR add without SAS",
    reads: [beforeRepair],
    start: () => offerBrowser(account, "Browser", select),
  },
  {
    name: "a QR add after the final SAS read",
    reads: [beforeRepair, beforeRepair],
    start: () => offerBrowser(account, "Browser", select, undefined, "sas"),
  },
  {
    name: "a QR retry for the signer after a retained user pair",
    reads: [beforeRepair],
    retained: true,
    start: () => offerBrowser(account, "Browser", select),
  },
];

beforeEach(() => {
  mocks.snapshots.length = 0;
  mocks.tickets.length = 0;
  mocks.sealed.length = 0;
  mocks.reads = 0;
  mocks.ended = 0;
  mocks.retained = false;
  mocks.reached = undefined;
  mocks.resume = Promise.resolve();
  mocks.signerTicket = Promise.resolve();
});

describe.each(senders)("$name", ({ reads, retained, start }) => {
  const purposes = retained === true ? ["signer"] : ["user", "signer"];

  test("refuses before sealing when a repair completes while it waits", async () => {
    mocks.retained = retained === true;
    mocks.snapshots.push(...reads);
    await expect(spanning(start, afterRepair)).rejects.toThrow(RepairMovedDuringAdd);
    // The tickets were taken after the repair, then the re-read stopped every purpose before its seal.
    expect(mocks.tickets.toSorted()).toEqual(purposes.toSorted());
    expect(mocks.sealed).toEqual([]);
    expect(mocks.reads).toBe(reads.length + 1);
    expect(mocks.ended).toBe(1);
  });

  test("refuses before sealing when a later repair completes after an H+1 it chose", async () => {
    mocks.retained = retained === true;
    mocks.snapshots.push(...reads.map(() => afterRepair));
    await expect(spanning(start, afterLater)).rejects.toThrow(RepairMovedDuringAdd);
    expect(mocks.sealed).toEqual([]);
  });

  test("seals its chosen anchor when the re-read crossed nothing new", async () => {
    mocks.retained = retained === true;
    mocks.snapshots.push(...reads.map(() => afterRepair));
    await spanning(start, afterRepair);
    expect(mocks.sealed).toEqual(purposes.map(() => hPlus1));
  });
});

/** Lets pending promise chains and timers run, so a gate that checked too early would have read the log by now. */
function settle(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
}

// t489 P3-1: the gate's party count. With both purposes, the re-read waits for the second purpose's ticket; a gate
// sized for one would check (and let the first purpose seal) as soon as the first ticket arrives.
describe.each(senders.filter((sender) => sender.retained !== true))(
  "$name with a late second ticket",
  ({ reads, start }) => {
    test("re-reads the log only after both purposes have their tickets", async () => {
      mocks.snapshots.push(...reads.map(() => afterRepair), afterRepair);
      let releaseSigner!: () => void;
      mocks.signerTicket = new Promise((resolve) => {
        releaseSigner = resolve;
      });
      const result = start();
      result.catch(() => {});
      await vi.waitFor(() => {
        expect(mocks.tickets).toEqual(["user"]);
      });
      await settle();
      expect(mocks.reads).toBe(reads.length);
      expect(mocks.sealed).toEqual([]);
      releaseSigner();
      await result;
      expect(mocks.reads).toBe(reads.length + 1);
      expect(mocks.sealed).toEqual([hPlus1, hPlus1]);
    });
  },
);

test("the QR retry for the signer re-reads the log as soon as its one ticket arrives", async () => {
  mocks.retained = true;
  mocks.snapshots.push(afterRepair, afterRepair);
  const result = offerBrowser(account, "Browser", select);
  result.catch(() => {});
  // A gate sized for two would wait for a purpose this attempt never offers.
  await vi.waitFor(() => {
    expect(mocks.reads).toBe(2);
  });
  await result;
  expect(mocks.tickets).toEqual(["signer"]);
  expect(mocks.sealed).toEqual([hPlus1]);
});
