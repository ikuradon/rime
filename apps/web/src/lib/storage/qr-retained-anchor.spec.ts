// t492 (#198 gate t490 P2-1): a retained-A candidate may move its anchor to the new B box's anchor only
// when the caller names the exact stored anchor it compared against. Every other change is refused as before.
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { saveDeviceKey } from "./device-keys.ts";
import { acquireRegistration, type RegistrationLease } from "./ownership.ts";
import { loadPairingIdentity, pairingKey, type PairingIdentity } from "./pairing.ts";
import { saveQrCandidate } from "./qr-pairing.ts";
import { recordQr } from "./qr-trials.ts";
import { STORES } from "./schema.ts";
import { bytes, freshFactory, hex, rawPut, snapshotStorage, tab } from "./test-support.ts";
import type { Connection } from "./connection.ts";

const origin = "https://rime.example";
const key = hex(2);
const scope = { origin, key };
const pinned = bytes(1, 0);
const sealed = bytes(5, 0);

let db: Connection;
let lease: RegistrationLease;

/** A candidate that retained A from an earlier generation, with that pairing's anchor. */
function prior(): PairingIdentity {
  return {
    accountId: hex(3),
    senderKey: hex(4),
    anchor: pinned,
    user: { enrollmentId: hex(5), pairId: hex(6), groupKey: hex(7) },
    signer: { enrollmentId: hex(8), pairId: hex(9), groupKey: hex(10) },
    qr: { owner: "earlier", generation: 0, retained: true },
  };
}

/** The new B from this generation, with its authenticated box's anchor. */
function next(anchor: Uint8Array): PairingIdentity {
  const { qr: _, ...rest } = prior();
  return { ...rest, anchor, signer: { enrollmentId: hex(11), pairId: hex(12), groupKey: hex(10) } };
}

beforeEach(async () => {
  db = tab(freshFactory());
  lease = await acquireRegistration(db, { kind: "join", origin, expected: null });
  await saveDeviceKey(lease.writer, key, bytes(2));
  await recordQr(lease.writer, scope, {
    id: hex(11),
    purpose: "signer",
    ticket: { id: hex(11), expiresAt: 1 },
    pair: hex(12),
    group: hex(10),
  });
});

afterEach(async () => {
  await lease.end();
  db.close();
});

it("moves a retained candidate to B's anchor when the compared anchor is the stored one", async () => {
  await rawPut(db, STORES.meta, pairingKey(origin, key), prior());
  await saveQrCandidate(lease.writer, scope, next(sealed), pinned);
  const saved = await loadPairingIdentity(db, origin, key);
  expect(saved?.anchor).toEqual(sealed);
  expect(saved?.signer.pairId).toBe(hex(12));
  expect(saved?.user).toEqual(prior().user);
  expect(saved?.qr?.retained).toBe(true);
});

it("keeps a retained candidate's anchor when B's is the same", async () => {
  await rawPut(db, STORES.meta, pairingKey(origin, key), prior());
  await saveQrCandidate(lease.writer, scope, next(pinned), pinned);
  expect((await loadPairingIdentity(db, origin, key))?.anchor).toEqual(pinned);
});

it.each([
  ["no compared anchor", undefined],
  ["a compared anchor that is not the stored one", bytes(3, 0)],
])("refuses another anchor with %s", async (_name, compared) => {
  await rawPut(db, STORES.meta, pairingKey(origin, key), prior());
  const before = await snapshotStorage(db);
  await expect(saveQrCandidate(lease.writer, scope, next(sealed), compared)).rejects.toMatchObject({
    // The "QR candidate changed" throw inside the transaction aborts it.
    name: "AbortError",
  });
  expect(await snapshotStorage(db)).toEqual(before);
});
