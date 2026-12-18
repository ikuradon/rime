// oxlint-disable eslint/max-lines-per-function -- each describe keeps its cases together
// t468: the anchor a device seals into a new device or kit after an F9 repair (docs/i6-log-repair.md,
// 「新しい端末とキットに渡すアンカー」). Luca's gate: the H+1 anchor is never sealed for a repair that is not after the
// pairing anchor, a row stored before `repairAnchor` refuses, and `repairAnchor`'s head is always `repair`.
import { describe, expect, test } from "vite-plus/test";
import type { SyncHead } from "@rime/api-types";
import { describeError } from "../ui/messages.ts";
import { markRepair } from "../sync/read.ts";
import type { LocalLog } from "../sync/store.ts";
import type { SyncWasm } from "../sync/wasm.ts";
import { InvalidLog } from "../sync/wire.ts";
import {
  REPAIR_ANCHOR_MISSING,
  REPAIR_MOVED_DURING_ADD,
  RepairAnchorMissing,
  RepairMovedDuringAdd,
  confirmOfferAnchor,
  offerAnchor,
  sealGate,
} from "./offer-anchor.ts";
import { recoveryError } from "./recovery-runtime.ts";

/** Test anchor bytes: [seq, hash byte]. The fake core reads its head from them, as `TrustAnchor.fromBytes` does. */
function head(seq: number, tag = seq): SyncHead {
  return { seq, hash: tag.toString(16).padStart(64, "0") };
}
function bytes(seq: number, tag = seq): Uint8Array {
  return Uint8Array.of(seq, tag);
}
const freed: number[] = [];
const fake = {
  TrustAnchor: {
    fromBytes(value: Uint8Array) {
      const [seq = 0, tag = 0] = value;
      return {
        head: head(seq, tag),
        free() {
          freed.push(seq);
        },
      };
    },
  },
};
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the code under test uses only fromBytes(...).head and free()
const wasm = fake as unknown as Pick<SyncWasm, "TrustAnchor">;

/** The fake core that also refuses to open empty bytes, as `TrustAnchor.fromBytes` refuses an invalid anchor. */
const opening = {
  TrustAnchor: {
    fromBytes(value: Uint8Array) {
      if (value.length === 0) throw new Error("invalid anchor");
      return fake.TrustAnchor.fromBytes(value);
    },
  },
};
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the code under test uses only fromBytes(...).head and free()
const strict = opening as unknown as Pick<SyncWasm, "TrustAnchor">;

// P (or K's creation anchor) handed to N in F9, and the published repair's H+1.
const pairing = bytes(3);
const hPlus1 = bytes(6);

describe("offerAnchor", () => {
  test("a log that crossed no repair seals the pairing anchor", () => {
    expect(offerAnchor(wasm, pairing, {})).toEqual(pairing);
  });

  test("a repair after the pairing anchor seals the H+1 anchor", () => {
    const sealed = offerAnchor(wasm, pairing, { repair: head(6), repairAnchor: hPlus1 });
    expect(sealed).toEqual(hPlus1);
    // A copy: the caller's snapshot bytes are not handed out.
    expect(sealed).not.toBe(hPlus1);
  });

  // Gate 1: the H+1 anchor is never sealed for a repair that is not after the pairing anchor.
  test.each([
    ["at the pairing anchor (a 4.7 browser whose anchor is H+1)", 6, 6],
    ["before the pairing anchor (a browser added after the repair)", 6, 9],
  ])("a repair %s seals the pairing anchor", (_, repairSeq, pairingSeq) => {
    const own = bytes(pairingSeq);
    // Same head as `repair`, other bytes (the fake core reads only the first two), so the two are told apart.
    const stored = Uint8Array.of(repairSeq, repairSeq, 0xee);
    const sealed = offerAnchor(wasm, own, { repair: head(repairSeq), repairAnchor: stored });
    expect(sealed).toEqual(own);
    expect(sealed).not.toEqual(stored);
  });

  test("a repair at the pairing anchor's position with another hash stops", () => {
    expect(() =>
      offerAnchor(wasm, bytes(6, 0xaa), { repair: head(6), repairAnchor: bytes(6) }),
    ).toThrow(InvalidLog);
  });

  // Gate 2: a row stored before `repairAnchor` refuses and never seals the dead pairing anchor.
  test("a row that crossed the repair before repairAnchor was stored refuses", () => {
    let sealed: Uint8Array | undefined;
    expect(() => {
      sealed = offerAnchor(wasm, pairing, { repair: head(6) });
    }).toThrow(RepairAnchorMissing);
    expect(sealed).toBeUndefined();
  });

  // t485 P3-1: `repairAnchor`'s head is `repair`. An anchor at another head (an older reader can keep the field while
  // advancing `repair`) or bytes the core cannot open are treated as a missing anchor: the same refusal, nothing sealed.
  test.each([
    ["another position (the field kept by an older reader)", bytes(5)],
    ["another hash", bytes(6, 0xbb)],
  ])("a repairAnchor at %s refuses as a missing one", (_, anchor) => {
    let sealed: Uint8Array | undefined;
    expect(() => {
      sealed = offerAnchor(wasm, pairing, { repair: head(6), repairAnchor: anchor });
    }).toThrow(RepairAnchorMissing);
    expect(sealed).toBeUndefined();
  });

  test("a repairAnchor the core cannot open refuses as a missing one", () => {
    expect(() =>
      offerAnchor(strict, pairing, { repair: head(6), repairAnchor: new Uint8Array() }),
    ).toThrow(RepairAnchorMissing);
  });

  test("every anchor it opens is freed", () => {
    freed.length = 0;
    offerAnchor(wasm, pairing, { repair: head(6), repairAnchor: hPlus1 });
    expect(freed.toSorted((a, b) => a - b)).toEqual([3, 6]);
  });
});

describe("markRepair", () => {
  test("sets the repair ID from the anchor's own head, with the same bytes", () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- markRepair touches only the repair fields
    const row = { head: head(6), anchor: hPlus1 } as unknown as LocalLog;
    const anchor = bytes(6, 0x16);
    markRepair(wasm, row, anchor);
    expect(row.repair).toEqual(head(6, 0x16));
    expect(row.repairAnchor).toEqual(anchor);
    expect(row.repairAnchor).not.toBe(anchor);
  });

  test("replaces an older repair and its anchor together", () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- markRepair touches only the repair fields
    const row = { repair: head(6), repairAnchor: hPlus1 } as unknown as LocalLog;
    markRepair(wasm, row, bytes(12));
    expect(row.repair).toEqual(head(12));
    expect(row.repairAnchor).toEqual(bytes(12));
  });
});

// t485 P2-1: an add that a whole repair overtakes after its log read must not seal the anchor it chose before.
describe("confirmOfferAnchor", () => {
  test("passes when the re-read selects the same anchor", async () => {
    await expect(
      confirmOfferAnchor(wasm, pairing, pairing, () => Promise.resolve({})),
    ).resolves.toBeUndefined();
    await expect(
      confirmOfferAnchor(wasm, pairing, hPlus1, () =>
        Promise.resolve({ repair: head(6), repairAnchor: hPlus1 }),
      ),
    ).resolves.toBeUndefined();
  });

  test.each([
    ["a first repair after the pairing anchor", pairing, { repair: head(6), repairAnchor: hPlus1 }],
    ["a later repair after an H+1", hPlus1, { repair: head(12), repairAnchor: bytes(12) }],
  ])("refuses when the re-read crossed %s", async (_, selected, later) => {
    await expect(
      confirmOfferAnchor(wasm, pairing, selected, () => Promise.resolve(later)),
    ).rejects.toThrow(RepairMovedDuringAdd);
  });

  test("keeps the selection rule's own refusals", async () => {
    await expect(
      confirmOfferAnchor(wasm, pairing, pairing, () => Promise.resolve({ repair: head(6) })),
    ).rejects.toThrow(RepairAnchorMissing);
  });
});

describe("sealGate", () => {
  test("checks once, after every purpose has arrived", async () => {
    let checks = 0;
    const gate = sealGate(2, () => {
      checks += 1;
      return Promise.resolve();
    });
    const first = gate.arrive();
    await Promise.resolve();
    expect(checks).toBe(0);
    await Promise.all([first, gate.arrive()]);
    expect(checks).toBe(1);
  });

  test("a failed check stops every purpose", async () => {
    const gate = sealGate(2, () => Promise.reject(new RepairMovedDuringAdd()));
    const results = await Promise.allSettled([gate.arrive(), gate.arrive()]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
  });

  test("a purpose that stops before the gate stops the one waiting there, without a check", async () => {
    let checks = 0;
    const gate = sealGate(2, () => {
      checks += 1;
      return Promise.resolve();
    });
    const waiting = gate.arrive();
    gate.leave(new Error("conflict"));
    await expect(waiting).rejects.toThrow("conflict");
    expect(checks).toBe(0);
  });

  test("leaving after a passed check changes nothing", async () => {
    const gate = sealGate(1, () => Promise.resolve());
    await gate.arrive();
    gate.leave(new Error("late"));
    await expect(gate.arrive()).resolves.toBeUndefined();
  });
});

describe("the refusal text", () => {
  test("the device page and the recovery page say only what is known", () => {
    expect(describeError(new RepairAnchorMissing())).toBe(REPAIR_ANCHOR_MISSING);
    expect(recoveryError(new RepairAnchorMissing())).toBe(REPAIR_ANCHOR_MISSING);
    expect(describeError(new RepairMovedDuringAdd())).toBe(REPAIR_MOVED_DURING_ADD);
    expect(recoveryError(new RepairMovedDuringAdd())).toBe(REPAIR_MOVED_DURING_ADD);
    // t489 P3-2: the QR retry for the signer keeps the earlier attempt's user pair at the peer, so the text speaks of
    // this attempt only. L73: no claim about the other device, a kit's safety, or that the next attempt succeeds.
    expect(REPAIR_MOVED_DURING_ADD).toContain("今回の追加では相手に何も渡さずに止めました");
    expect(REPAIR_MOVED_DURING_ADD).not.toContain("何も渡す前に追加を止めました");
    for (const word of ["安全", "成功", "必ず", "失効"])
      expect(REPAIR_MOVED_DURING_ADD).not.toContain(word);
  });
});
