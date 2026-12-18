// t485: the new kit offered from a recovered browser (`offerReplacement`).
// P2-1: the offer is delayed after its log read and before the roster fetch, a later repair completes meanwhile, and
// on resumption neither purpose seals the anchor chosen before it.
// P3-3: a snapshot that is current but cannot be written is declined before any offer, as for the other senders.
import { beforeEach, expect, test, vi } from "vite-plus/test";
import type { SyncHead } from "@rime/api-types";
import type * as Reshare from "./reshare.ts";
import type { ReshareSource } from "./reshare.ts";
import type * as Storage from "../storage/index.ts";
import { PermissionLogStopped } from "../sync/failure.ts";
import { RepairMovedDuringAdd } from "./offer-anchor.ts";
import { RecoveryBrowser } from "./recovery.ts";

const mocks = vi.hoisted(() => ({
  reads: [] as object[],
  offers: 0,
  tickets: [] as string[],
  sealed: [] as Uint8Array[],
  saved: 0,
  reached: undefined as (() => void) | undefined,
  resume: Promise.resolve(),
  // Holds the signer purpose before its ticket (t489 P3-1: the gate waits for every purpose of the attempt).
  signerTicket: Promise.resolve(),
}));

vi.mock("../sync/log.ts", () => ({
  openPermissionLog: () => ({
    catchUp: () => {
      const snapshot = mocks.reads.shift();
      if (snapshot === undefined) throw new Error("unexpected read");
      return Promise.resolve({ result: "current", snapshot });
    },
  }),
}));
vi.mock("../storage/index.ts", async (original) => ({
  ...(await original<typeof Storage>()),
  saveRecoveryState: () => {
    mocks.saved += 1;
    return Promise.resolve();
  },
}));

async function purposeOffer(source: ReshareSource, purpose: string) {
  mocks.reached?.();
  await mocks.resume;
  if (purpose === "signer") await mocks.signerTicket;
  mocks.tickets.push(purpose);
  await source.gate?.arrive();
  mocks.sealed.push(source.anchor.slice());
  return { enrollmentId: purpose, pairId: purpose, expiresAt: 1, context: new Uint8Array() };
}
vi.mock("./reshare.ts", async (original) => ({
  ...(await original<typeof Reshare>()),
  offerDevice: async (_wasm: unknown, _db: unknown, _api: unknown, source: ReshareSource) => {
    mocks.offers += 1;
    const [user, signer] = await Promise.all([
      purposeOffer(source, "user"),
      purposeOffer(source, "signer"),
    ]);
    return { user, signer };
  },
}));

function head(seq: number): SyncHead {
  return { seq, hash: seq.toString(16).padStart(64, "0") };
}
const wasm = {
  TrustAnchor: {
    fromBytes(value: Uint8Array) {
      return { head: head(value[0] ?? 0), free() {} };
    },
  },
};
// N's pairing anchor (before X), the H+1 of the repair N published, and a later repair's H+1.
const pairing = Uint8Array.of(3);
const hPlus1 = Uint8Array.of(6);
const later = Uint8Array.of(12);
const afterRepair = { repair: head(6), repairAnchor: hPlus1 };
const afterLater = { repair: head(12), repairAnchor: later };

function pad(value: string): string {
  return value.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}
const invite = `rime-pair:${pad(
  btoa(
    JSON.stringify({
      v: 1,
      server: "https://example.com",
      device_key: "b".repeat(64),
      pairing_secret: pad(btoa(String.fromCodePoint(...new Uint8Array(32)))),
    }),
  ),
)}`;

/** `offerReplacement` reads only these members of the recovered browser. */
const browser = {
  wasm,
  db: {},
  api: { origin: "https://example.com" },
  key: { publicKey: "n" },
  log: () => Promise.resolve({ log: { accountId: "account", anchor: pairing }, kitKey: "kit" }),
  replacementSlot: () => ({}),
  publishReplacement: () => Promise.resolve(),
};
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the method reads only the members above
const recovered = browser as unknown as RecoveryBrowser;
function offerReplacement(): Promise<() => Promise<void>> {
  return RecoveryBrowser.prototype.offerReplacement.call(recovered, invite);
}

async function spanning(reread: object): Promise<unknown> {
  let release!: () => void;
  mocks.resume = new Promise((resolve) => {
    release = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    mocks.reached = resolve;
  });
  const result = offerReplacement();
  result.catch(() => {});
  await reached;
  // A later repair completes on another device while the offer waits at the roster fetch.
  expect(mocks.reads).toEqual([]);
  mocks.reads.push(reread);
  release();
  return result;
}

beforeEach(() => {
  mocks.reads.length = 0;
  mocks.tickets.length = 0;
  mocks.sealed.length = 0;
  mocks.offers = 0;
  mocks.saved = 0;
  mocks.reached = undefined;
  mocks.resume = Promise.resolve();
  mocks.signerTicket = Promise.resolve();
});

test("a later repair completed while the offer waits stops both purposes before sealing", async () => {
  mocks.reads.push(afterRepair);
  await expect(spanning(afterLater)).rejects.toThrow(RepairMovedDuringAdd);
  expect(mocks.tickets.toSorted()).toEqual(["signer", "user"]);
  expect(mocks.sealed).toEqual([]);
  expect(mocks.saved).toBe(0);
});

test("with no newer repair, both purposes seal the H+1 it chose", async () => {
  mocks.reads.push(afterRepair);
  await spanning(afterRepair);
  expect(mocks.sealed).toEqual([hPlus1, hPlus1]);
  expect(mocks.saved).toBe(1);
});

test("a current snapshot that cannot be written is declined before any offer (P3-3)", async () => {
  mocks.reads.push({ ...afterRepair, writeBlocked: "update_required" });
  const refused = offerReplacement();
  await expect(refused).rejects.toThrow(PermissionLogStopped);
  await expect(refused).rejects.toMatchObject({ reason: "update_required" });
  expect(mocks.offers).toBe(0);
});

test("a re-read that cannot be written stops both purposes before sealing", async () => {
  mocks.reads.push(afterRepair);
  await expect(spanning({ ...afterRepair, writeBlocked: "update_required" })).rejects.toThrow(
    PermissionLogStopped,
  );
  expect(mocks.sealed).toEqual([]);
});

// t489 P3-1: the gate waits for both purposes. A gate sized for one would re-read the log (and let the user purpose
// seal) as soon as the first ticket arrives.
test("re-reads the log only after both purposes have their tickets", async () => {
  mocks.reads.push(afterRepair, afterRepair);
  let releaseSigner!: () => void;
  mocks.signerTicket = new Promise((resolve) => {
    releaseSigner = resolve;
  });
  const result = offerReplacement();
  result.catch(() => {});
  await vi.waitFor(() => {
    expect(mocks.tickets).toEqual(["user"]);
  });
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  expect(mocks.reads).toHaveLength(1);
  expect(mocks.sealed).toEqual([]);
  releaseSigner();
  await result;
  expect(mocks.reads).toHaveLength(0);
  expect(mocks.sealed).toEqual([hPlus1, hPlus1]);
});
