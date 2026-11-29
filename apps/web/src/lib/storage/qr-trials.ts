import type { KeyPurpose } from "@rime/api-types";
import { isRecord } from "../api/error.ts";
import { sameBytes } from "./bytes.ts";
import { commit, onSuccess, transact, write } from "./db.ts";
import { compareDeleteEnrollment } from "./enrollments.ts";
import { compareDeleteOp } from "./ops.ts";
import { isShareRecord, row } from "./records.ts";
import { STORES, type EnrollmentRecord, type OpRecord } from "./schema.ts";
import { writerState, type Writer } from "./writer-source.ts";

export interface QrScope {
  origin: string;
  key: string;
  peer?: string;
  account?: string;
}

// A start can be accepted 60 seconds after signing, then live for another 900.
export const qrStartWindow = 60 + 900;

export function qrPrefix(scope: QrScope): string {
  return `qr:${JSON.stringify([scope.origin, scope.key, scope.account, scope.peer])}:`;
}

export interface QrTicket {
  id: string;
  expiresAt: number;
}

export interface QrRecord {
  v: 5;
  owner: string;
  generation: number;
  id: string;
  purpose: KeyPurpose;
  ts?: number;
  contribution?: string;
  ticket?: QrTicket;
  pair?: string;
  group?: string;
  result?: "closed" | "active" | "expired" | "unsent";
}

function hex(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

export function second(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isQrRecord(value: unknown): value is QrRecord {
  return (
    isRecord(value) &&
    value["v"] === 5 &&
    typeof value["owner"] === "string" &&
    second(value["generation"]) &&
    hex(value["id"]) &&
    (value["purpose"] === "user" || value["purpose"] === "signer") &&
    (value["ts"] === undefined || second(value["ts"])) &&
    (value["contribution"] === undefined || hex(value["contribution"])) &&
    (value["ticket"] === undefined ||
      (isRecord(value["ticket"]) &&
        hex(value["ticket"]["id"]) &&
        second(value["ticket"]["expiresAt"]))) &&
    (value["pair"] === undefined || hex(value["pair"])) &&
    (value["group"] === undefined || hex(value["group"])) &&
    (value["result"] === undefined ||
      ["closed", "active", "expired", "unsent"].some((result) => result === value["result"]))
  );
}

export function scopeFor(writer: Writer, scope: QrScope) {
  const state = writerState(writer);
  if (
    !state ||
    state.origin !== scope.origin ||
    state.current.key !== scope.key ||
    (state.kind === "join"
      ? scope.peer !== undefined || scope.account !== undefined
      : state.kind !== "offer" || !hex(scope.peer) || !hex(scope.account))
  )
    throw new TypeError("QR trial scope mismatch");
  return {
    state,
    prefix: qrPrefix(scope),
  };
}

export function readQrRecords(writer: Writer, scope: QrScope): Promise<QrRecord[]> {
  const { prefix } = scopeFor(writer, scope);
  return transact<QrRecord[]>(writer, [STORES.meta], "readonly", [], (tx, done) => {
    const range = IDBKeyRange.bound(prefix, prefix + "\uFFFF");
    onSuccess<unknown[]>(tx.objectStore(STORES.meta).getAll(range), (rows) => {
      done(
        rows.map((raw) => {
          if (!isQrRecord(raw)) throw new TypeError("invalid QR record");
          return raw;
        }),
      );
    });
  });
}

/** A server clock that went backwards cannot settle an old start. */
export function acceptQrTime(writer: Writer, scope: QrScope, now: number): Promise<boolean> {
  const { prefix, state } = scopeFor(writer, scope);
  if (state.kind !== "offer" || !second(now)) throw new TypeError("invalid QR clock");
  const key = "time:" + prefix;
  return write(writer, "qr-cleanup", false, (tx, done) => {
    const meta = tx.objectStore(STORES.meta);
    onSuccess<unknown>(meta.get(key), (saved) => {
      if (saved !== undefined && !second(saved)) throw new TypeError("invalid QR clock");
      if (saved !== undefined && now < saved) return;
      if (saved !== now) meta.put(now, key);
      done(true);
    });
  });
}

/** The WASM callback can write only the pair authenticated in this generation. */
export function checkQrShare(
  tx: IDBTransaction,
  writer: Writer,
  scope: QrScope,
  expected: { id: string; purpose: KeyPurpose; pair: string; group?: string },
  accept: () => void,
): void {
  const { state, prefix } = scopeFor(writer, scope);
  if (state.kind !== "join") throw new TypeError("QR recipient Writer required");
  onSuccess<unknown>(tx.objectStore(STORES.meta).get(prefix + expected.id), (raw) => {
    const record = row(raw, isQrRecord, "QR record");
    if (
      record?.owner !== state.owner ||
      record.generation !== state.generation ||
      record.ticket?.id !== expected.id ||
      record.purpose !== expected.purpose ||
      record.pair !== expected.pair ||
      (expected.group !== undefined && record.group !== expected.group) ||
      record.result !== undefined
    )
      throw new Error("QR share evidence changed");
    accept();
  });
}

/** Only the open generation can add evidence. Fields already fixed may only be repeated. */
export function recordQr(
  writer: Writer,
  scope: QrScope,
  evidence: Omit<QrRecord, "v" | "generation" | "owner" | "result">,
): Promise<void> {
  const { prefix, state } = scopeFor(writer, scope);
  const fresh: QrRecord = { v: 5, owner: state.owner, generation: state.generation, ...evidence };
  if (!isQrRecord(fresh)) throw new TypeError("invalid QR evidence");
  const key = prefix + fresh.id;
  return commit(writer, "qr-record", (tx) => {
    const meta = tx.objectStore(STORES.meta);
    onSuccess<unknown>(meta.get(key), (raw) => {
      const prior = row(raw, isQrRecord, "QR record");
      if (prior === undefined) {
        meta.add(fresh, key);
        return;
      }
      if (
        prior.owner !== fresh.owner ||
        prior.generation !== fresh.generation ||
        prior.purpose !== fresh.purpose ||
        prior.result !== undefined ||
        (fresh.contribution !== undefined && fresh.contribution !== prior.contribution) ||
        !compatible(prior.ticket?.id, fresh.ticket?.id) ||
        !compatible(prior.ticket?.expiresAt, fresh.ticket?.expiresAt) ||
        !compatible(prior.pair, fresh.pair) ||
        !compatible(prior.group, fresh.group)
      )
        throw new Error("QR evidence changed");
      const ts = fresh.ts === undefined ? prior.ts : Math.max(prior.ts ?? 0, fresh.ts);
      meta.put({ ...prior, ...fresh, ...(ts !== undefined && { ts }) }, key);
    });
  });
}

function compatible<T>(earlier: T | undefined, later: T | undefined): boolean {
  return earlier === undefined || later === undefined || earlier === later;
}

interface QrRemnants {
  enrollment: EnrollmentRecord | null;
  operations: OpRecord[];
  share: Uint8Array | null;
}

/** The server result belongs to exactly this observed record and these local rows. */
// oxlint-disable-next-line eslint/max-lines-per-function -- Compare the journal, ops, envelope, and share in one transaction.
export function settleQrRecord(
  writer: Writer,
  scope: QrScope,
  record: QrRecord,
  result: NonNullable<QrRecord["result"]>,
  remnants: QrRemnants,
  activePair?: string,
): Promise<void> {
  const { prefix, state } = scopeFor(writer, scope);
  if (
    record.result ||
    (state.cleanup ? record.generation > state.generation : record.generation >= state.generation)
  )
    throw new Error("expected a closed QR generation");
  if (
    activePair !== undefined &&
    (scope.peer === undefined ||
      !hex(activePair) ||
      result !== "active" ||
      !compatible(record.pair, activePair))
  )
    throw new TypeError("invalid active QR pair");
  const key = prefix + record.id;
  return commit(writer, "qr-cleanup", (tx) => {
    const meta = tx.objectStore(STORES.meta);
    onSuccess<unknown>(meta.get(key), (raw) => {
      const current = row(raw, isQrRecord, "QR record");
      if (JSON.stringify(current) !== JSON.stringify(record)) throw new Error("QR record changed");
      const id = record.ticket?.id;
      if (
        remnants.enrollment !== null &&
        id === remnants.enrollment.enrollmentId &&
        scope.peer !== undefined
      )
        compareDeleteEnrollment(tx.objectStore(STORES.enrollments), remnants.enrollment);
      const ops = tx.objectStore(STORES.ops);
      for (const op of remnants.operations) {
        const opPrefix = `${scope.origin} ${scope.key} POST `;
        if (
          !(
            (scope.peer !== undefined &&
              op.opId === record.id &&
              op.kind === opPrefix + "/v1/enrollments") ||
            (id !== undefined &&
              op.kind === opPrefix + `/v1/enrollments/${id}/messages` &&
              (scope.peer === undefined || record.contribution === op.opId))
          )
        )
          throw new TypeError("QR operation scope mismatch");
        compareDeleteOp(ops, op);
      }
      if (
        result === "closed" &&
        remnants.share !== null &&
        record.pair !== undefined &&
        scope.peer === undefined
      )
        compareShare(tx, record.pair, remnants.share);
      meta.put({ ...record, ...(activePair !== undefined && { pair: activePair }), result }, key);
    });
  });
}

function compareShare(tx: IDBTransaction, pair: string, expected: Uint8Array): void {
  const store = tx.objectStore(STORES.shares);
  onSuccess<unknown>(store.get(pair), (raw) => {
    const saved = row(raw, isShareRecord, "share");
    if (saved?.pairId === pair && sameBytes(saved.bytes, expected)) store.delete(pair);
  });
}
