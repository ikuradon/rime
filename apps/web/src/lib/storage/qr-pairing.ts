import { sameBytes } from "./bytes.ts";
import { revokedPairKey } from "./current-device.ts";
import { commit, onSuccess } from "./db.ts";
import { compareDeleteOp, listOps } from "./ops.ts";
import { RESERVATION } from "./ownership-rows.ts";
import { isIdentity, pairingKey, samePairingIdentity, type PairingIdentity } from "./pairing.ts";
import { checkQrShare, isQrRecord, scopeFor, type QrScope } from "./qr-trials.ts";
import { isShareRecord, row } from "./records.ts";
import { STORES, type OpRecord } from "./schema.ts";
import type { Writer } from "./writer-source.ts";

/** What the stored candidate must equal. A retained A also keeps its anchor unless `compared` is that anchor. */
function storedExpectation(
  prior: PairingIdentity,
  candidate: PairingIdentity,
  compared: Uint8Array | undefined,
): PairingIdentity {
  if (prior.qr?.retained !== true) return candidate;
  const moved = compared !== undefined && sameBytes(prior.anchor, compared);
  return {
    ...candidate,
    anchor: moved ? prior.anchor : candidate.anchor,
    signer: prior.signer,
    qr: prior.qr,
  };
}

/**
 * Only authenticated boxes in this generation can supply a new candidate.
 *
 * A retained-A candidate keeps its anchor, except that the caller may move it to the new B box's
 * anchor when it passes the exact stored anchor it compared against (`compared`; the rule is
 * `account/retained-anchor.ts`). Any other anchor change is refused as before.
 */
export async function saveQrCandidate(
  writer: Writer,
  scope: QrScope,
  identity: PairingIdentity,
  compared?: Uint8Array,
): Promise<void> {
  const { state } = scopeFor(writer, scope);
  if (state.kind !== "join") throw new TypeError("QR recipient Writer required");
  const key = pairingKey(scope.origin, scope.key);
  await commit(writer, "qr-pairing", (tx, _fail, advance) => {
    const meta = tx.objectStore(STORES.meta);
    onSuccess<unknown>(meta.get(key), (raw) => {
      const prior = row(raw, isIdentity, "pairing candidate");
      const retained = prior?.qr?.retained === true;
      const candidate = {
        ...identity,
        qr: { owner: state.owner, generation: state.generation, retained },
      };
      if (prior !== undefined) {
        const expected = storedExpectation(prior, candidate, compared);
        if (
          !samePairingIdentity(prior, expected) ||
          prior.signer.groupKey !== candidate.signer.groupKey
        )
          throw new Error("QR candidate changed");
      }
      const check = (purpose: "user" | "signer", next: () => void) => {
        const { enrollmentId: id, pairId: pair, groupKey: group } = identity[purpose];
        checkQrShare(tx, writer, scope, { id, purpose, pair, group }, next);
      };
      const signer = () => {
        check("signer", () => {
          if (prior !== undefined && samePairingIdentity(prior, candidate)) return;
          meta.put(candidate, key);
          advance(scope.key);
        });
      };
      if (retained) signer();
      else check("user", signer);
    });
  });
}

/** Adopt a read-back, server-confirmed A while preserving the authenticated expectations. */
export async function retainQrCandidate(
  writer: Writer,
  scope: QrScope,
  expected: PairingIdentity,
): Promise<PairingIdentity> {
  const { prefix, state } = scopeFor(writer, scope);
  if (state.cleanup) throw new TypeError("open QR recipient Writer required");
  const candidate = {
    ...expected,
    qr: { owner: state.owner, generation: state.generation, retained: true },
  };
  await changeCandidate(writer, scope, expected, (tx, key) => {
    const meta = tx.objectStore(STORES.meta);
    onSuccess(meta.count(revokedPairKey(expected.user.pairId)), (count) => {
      if (count !== 0) throw new Error("retained A revoked");
    });
    onSuccess<unknown>(meta.get(prefix + expected.user.enrollmentId), (raw) => {
      const record = row(raw, isQrRecord, "QR record");
      if (
        record?.purpose !== "user" ||
        record.ticket?.id !== expected.user.enrollmentId ||
        record.pair !== expected.user.pairId ||
        record.group !== expected.user.groupKey ||
        record.result === "closed"
      )
        throw new Error("retained A evidence changed");
      meta.put(candidate, key);
    });
  });
  return candidate;
}

/** Clear only the candidate confirmed closed by its exact A enrollment ID. */
export function clearClosedQrCandidate(
  writer: Writer,
  scope: QrScope,
  expected: PairingIdentity,
): Promise<void> {
  const { prefix } = scopeFor(writer, scope);
  return changeCandidate(writer, scope, expected, (tx, key) => {
    const meta = tx.objectStore(STORES.meta);
    onSuccess<unknown>(meta.get(prefix + expected.user.enrollmentId), (raw) => {
      const record = row(raw, isQrRecord, "QR record");
      if (
        record?.purpose !== "user" ||
        record.result !== "closed" ||
        record.ticket?.id !== expected.user.enrollmentId ||
        record.pair !== expected.user.pairId ||
        record.group !== expected.user.groupKey
      )
        throw new Error("closed A evidence changed");
      meta.delete(key);
    });
  });
}

export async function finishQrPairing(
  writer: Writer,
  scope: QrScope,
  expected: PairingIdentity,
  shares: { user: Uint8Array; signer: Uint8Array },
): Promise<void> {
  const { prefix, state } = scopeFor(writer, scope);
  if (state.cleanup) throw new TypeError("open QR recipient Writer required");
  const observed = await listOps(writer);
  await changeCandidate(writer, scope, expected, (tx, key) => {
    const meta = tx.objectStore(STORES.meta);
    const { qr: _, ...identity } = expected;
    for (const purpose of ["user", "signer"] as const) {
      const pair = expected[purpose];
      compareActiveShare(tx, pair.pairId, shares[purpose]);
      const target = `${scope.origin} ${scope.key} POST /v1/enrollments/${pair.enrollmentId}/messages`;
      for (const op of observed) {
        if (op.kind === target) compareDeleteOp(tx.objectStore(STORES.ops), op);
      }
      const id = prefix + pair.enrollmentId;
      onSuccess<unknown>(meta.get(id), (raw) => {
        const record = row(raw, isQrRecord, "QR record");
        if (
          record?.purpose !== purpose ||
          record.pair !== pair.pairId ||
          record.group !== pair.groupKey ||
          record.ticket?.id !== pair.enrollmentId ||
          (record.result !== undefined && record.result !== "active")
        )
          throw new Error("completed QR enrollment changed");
        meta.put({ ...record, result: "active" }, id);
      });
    }
    meta.put(identity, key);
    meta.delete(RESERVATION);
  });
}

function compareActiveShare(tx: IDBTransaction, pair: string, expected: Uint8Array): void {
  onSuccess(tx.objectStore(STORES.meta).count(revokedPairKey(pair)), (count) => {
    if (count !== 0) throw new Error("QR share revoked");
  });
  onSuccess<unknown>(tx.objectStore(STORES.shares).get(pair), (raw) => {
    const share = row(raw, isShareRecord, "QR share");
    if (share?.pairId !== pair || !sameBytes(share.bytes, expected))
      throw new Error("QR share changed");
  });
}

function changeCandidate(
  writer: Writer,
  scope: QrScope,
  expected: PairingIdentity,
  change: (tx: IDBTransaction, key: string) => void,
  advanceCurrent = true,
): Promise<void> {
  const { state } = scopeFor(writer, scope);
  if (state.kind !== "join") throw new TypeError("QR recipient Writer required");
  const key = pairingKey(scope.origin, scope.key);
  const operation = advanceCurrent && !state.cleanup ? "qr-pairing" : "qr-cleanup";
  return commit(writer, operation, (tx, _fail, advance) => {
    onSuccess<unknown>(tx.objectStore(STORES.meta).get(key), (raw) => {
      const stored = row(raw, isIdentity, "pairing candidate");
      if (stored === undefined || !samePairingIdentity(stored, expected))
        throw new Error("QR candidate changed");
      change(tx, key);
      if (advanceCurrent && !state.cleanup) advance(scope.key);
    });
  });
}

/** The operation body and target are durable before the first signature. */
export async function saveQrProbe(
  writer: Writer,
  scope: QrScope,
  candidate: PairingIdentity,
  opId: string,
  detail: Uint8Array,
): Promise<OpRecord> {
  const { state } = scopeFor(writer, scope);
  if (state.cleanup) throw new TypeError("open QR recipient Writer required");
  const op = {
    opId,
    detail,
    createdAt: Date.now(),
    kind: probeKind(scope, candidate),
    qrProbe: { owner: state.owner, generation: state.generation },
  };
  await changeCandidate(
    writer,
    scope,
    candidate,
    (tx) => {
      tx.objectStore(STORES.ops).add(op, opId);
    },
    false,
  );
  return op;
}

function probeKind(scope: QrScope, candidate: PairingIdentity): string {
  return `${scope.origin} ${scope.key} POST /v1/enrollments/${candidate.user.enrollmentId}/messages`;
}

/** Discard only the observed probe, or probes of earlier generations. */
export function clearQrProbes(
  writer: Writer,
  scope: QrScope,
  candidate: PairingIdentity,
  observed: OpRecord[],
  completed?: string,
): Promise<void> {
  const { state } = scopeFor(writer, scope);
  return commit(writer, "qr-cleanup", (tx) => {
    const ops = tx.objectStore(STORES.ops);
    for (const op of observed) {
      const probe = op.qrProbe;
      if (
        probe &&
        op.kind === probeKind(scope, candidate) &&
        (probe.generation < state.generation ||
          (probe.generation === state.generation &&
            probe.owner === state.owner &&
            (state.cleanup || op.opId === completed)))
      )
        compareDeleteOp(ops, op);
    }
  });
}
