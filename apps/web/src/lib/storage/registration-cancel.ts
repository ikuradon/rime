import { sameBytes } from "./bytes.ts";
import { onSuccess, transact, write } from "./db.ts";
import { parseReservation, readCurrent, RESERVATION } from "./ownership-rows.ts";
import { isIdentity, pairingKey, type PairingIdentity } from "./pairing.ts";
import { isDeviceAccountRecord, isDeviceKeyRecord, isOpRecord, row } from "./records.ts";
import { PROGRESS, progressRow, type RegistrationProgress } from "./registration-progress.ts";
import { META_KEYS, STORES, type OpRecord } from "./schema.ts";
import { writerState, type Writer } from "./writer-source.ts";
import {
  readRecoveryReservation,
  recoveryBrowserKey,
  type RecipientReservation,
} from "./recipient-reservation.ts";

const scope = [STORES.meta, STORES.deviceKeys, STORES.deviceAccounts, STORES.ops] as const;

export interface RegistrationCancellation {
  key: string;
  origin: string;
  kind: "account" | RecipientReservation["kind"];
  migratedRecovery?: true;
  progress?: RegistrationProgress;
  account?: string;
  identity?: PairingIdentity;
  operations: OpRecord[];
}

// oxlint-disable-next-line eslint/max-lines-per-function -- Compare the reservation, progress and recovery proof in one transaction.
function readCancellation(
  tx: IDBTransaction,
  source: Writer,
  visit: (snapshot: RegistrationCancellation | null) => void,
): void {
  const writer = writerState(source);
  const key = writer?.current.key;
  if (
    !writer ||
    key === null ||
    key === undefined ||
    (writer.kind !== "account" && writer.kind !== "join" && writer.kind !== "recover")
  ) {
    visit(null);
    return;
  }
  const { origin, kind } = writer;
  const meta = tx.objectStore(STORES.meta);
  onSuccess<unknown>(meta.get(RESERVATION), (saved) => {
    const reservation = parseReservation(saved);
    if (
      (reservation !== undefined || kind !== "recover") &&
      (reservation?.key !== key || reservation.origin !== origin || reservation.kind !== kind)
    ) {
      visit(null);
      return;
    }
    onSuccess<unknown>(meta.get(PROGRESS), (stored) => {
      const progress = progressRow(stored);
      if (
        kind === "account"
          ? !progress ||
            progress.key !== key ||
            progress.origin !== origin ||
            progress.progress.ops.account !== reservation?.accountOp
          : progress !== undefined
      ) {
        visit(null);
        return;
      }
      const target = { origin, key, kind, progress: progress?.progress };
      if (kind === "recover") {
        readRecoveryReservation(tx, origin, writer.current, reservation, (proof) => {
          if (proof === null) visit(null);
          else
            readReferences(
              tx,
              { ...target, ...(proof === "migrated" && { migratedRecovery: true }) },
              visit,
            );
        });
      } else {
        readReferences(tx, target, visit);
      }
    });
  });
}

type RegistrationTarget = Pick<
  RegistrationCancellation,
  "origin" | "key" | "kind" | "migratedRecovery"
> & {
  progress: RegistrationProgress | undefined;
};

function readReferences(
  tx: IDBTransaction,
  { origin, key, kind, progress, migratedRecovery }: RegistrationTarget,
  visit: (snapshot: RegistrationCancellation | null) => void,
): void {
  const meta = tx.objectStore(STORES.meta);
  onSuccess<unknown>(meta.get(pairingKey(origin, key)), (rawIdentity) => {
    const identity = row(rawIdentity, isIdentity, "pairing identity");
    onSuccess<unknown>(tx.objectStore(STORES.deviceAccounts).get(key), (rawAccount) => {
      const account = row(rawAccount, isDeviceAccountRecord, "device account");
      if (
        (account !== undefined && account.publicKey !== key) ||
        (identity !== undefined && identity.accountId !== account?.accountId)
      ) {
        visit(null);
        return;
      }
      registrationOperations(
        tx.objectStore(STORES.ops),
        { origin, key, kind, progress },
        (operations) => {
          visit({
            origin,
            key,
            kind,
            operations,
            ...(migratedRecovery && { migratedRecovery }),
            ...(progress && { progress }),
            ...(account && { account: account.accountId }),
            ...(identity && { identity }),
          });
        },
      );
    });
  });
}

function registrationOperations(
  ops: IDBObjectStore,
  { origin, key, progress }: RegistrationTarget,
  visit: (found: OpRecord[]) => void,
): void {
  const prefix = operationPrefix(origin, key);
  const ids = new Set(progress === undefined ? [] : Object.values(progress.ops));
  onSuccess(ops.getAllKeys(), (keys) => {
    onSuccess<unknown[]>(ops.getAll(), (rows) => {
      const related = rows.flatMap((raw, index) => {
        const op = row(raw, isOpRecord, "op");
        const id = keys[index];
        if (op === undefined || id !== op.opId) throw new TypeError("invalid operation key");
        return op.kind.startsWith(prefix) || ids.has(op.opId) ? [op] : [];
      });
      visit(related);
    });
  });
}

function operationPrefix(origin: string, key: string): string {
  return `${origin} ${key} POST `;
}

export function inspectRegistrationCancellation(
  source: Writer,
): Promise<RegistrationCancellation | null> {
  return transact<RegistrationCancellation | null>(source, scope, "readonly", null, (tx, done) => {
    const expected = writerState(source)?.current;
    readCurrent(tx.objectStore(STORES.meta), (current) => {
      if (expected?.key === current.key && expected.revision === current.revision)
        readCancellation(tx, source, done);
    });
  });
}

export function cancellationEnrollmentIds(state: RegistrationCancellation): string[] {
  const { progress, identity } = state;
  return [
    ...new Set(
      [
        progress?.enrollments?.user,
        progress?.enrollments?.signer,
        progress?.transfer?.enrollmentId,
        identity?.user.enrollmentId,
        identity?.signer.enrollmentId,
      ].filter((id) => id !== undefined),
    ),
  ];
}

function confirmedOps(state: RegistrationCancellation, closed: ReadonlySet<string>): boolean {
  const { origin, key, account, progress, operations } = state;
  const prefix = operationPrefix(origin, key);
  return operations.every((op) => {
    if (op.kind === prefix + "/v1/accounts")
      return account !== undefined && op.opId === progress?.ops.account;
    if (op.kind === prefix + "/v1/enrollments") {
      const id =
        op.opId === progress?.ops.user
          ? progress.enrollments?.user
          : op.opId === progress?.ops.signer
            ? progress.enrollments?.signer
            : undefined;
      return id !== undefined && closed.has(id);
    }
    return [...closed].some(
      (id) =>
        op.kind === prefix + `/v1/enrollments/${id}/messages` ||
        op.kind === prefix + `/v1/enrollments/${id}/takeover`,
    );
  });
}

export function canCancelRegistration(
  state: RegistrationCancellation,
  ids: readonly string[],
): boolean {
  const closed = new Set(ids);
  return (
    cancellationEnrollmentIds(state).every((id) => closed.has(id)) && confirmedOps(state, closed)
  );
}

function sameOperations(left: OpRecord[], right: OpRecord[]): boolean {
  return (
    left.length === right.length &&
    left.every((op, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        op.opId === other.opId &&
        op.kind === other.kind &&
        op.createdAt === other.createdAt &&
        op.qrProbe?.owner === other.qrProbe?.owner &&
        op.qrProbe?.generation === other.qrProbe?.generation &&
        (op.detail === null || other.detail === null
          ? op.detail === other.detail
          : sameBytes(op.detail, other.detail))
      );
    })
  );
}

function sameCancellation(
  before: RegistrationCancellation,
  now: RegistrationCancellation,
): boolean {
  const { operations: first, ...target } = before;
  const { operations: second, ...observed } = now;
  return JSON.stringify(target) === JSON.stringify(observed) && sameOperations(first, second);
}

/** Release only this reservation, with every related tracked operation settled. */
export function completeRegistrationCancellation(
  source: Writer,
  expected: RegistrationCancellation,
  closed: readonly string[],
): Promise<boolean> {
  return write(source, "registration-cancel", false, (tx, done, _fail, advance) => {
    readCancellation(tx, source, (state) => {
      if (!state || !sameCancellation(expected, state) || !canCancelRegistration(state, closed))
        return;
      const meta = tx.objectStore(STORES.meta);
      const keys = tx.objectStore(STORES.deviceKeys);
      onSuccess<unknown>(keys.get(state.key), (raw) => {
        const stored = row(raw, isDeviceKeyRecord, "device key");
        if (stored?.publicKey !== state.key) return;
        const ops = tx.objectStore(STORES.ops);
        for (const op of state.operations) ops.delete(op.opId);
        // A former bound key and its data are kept for reconciliation.
        if (state.account === undefined) keys.delete(state.key);
        if (state.kind === "account") meta.delete(PROGRESS);
        if (state.kind === "recover") meta.delete(recoveryBrowserKey(state.origin));
        meta.delete(RESERVATION);
        meta.delete(META_KEYS.currentDeviceKey);
        advance(null);
        done(true);
      });
    });
  });
}

/** The authenticated create request was explicitly rejected as invite_invalid. */
export function discardRejectedAccountOp(source: Writer, operation: string): Promise<boolean> {
  return write(source, "registration-cancel", false, (tx, done) => {
    readCancellation(tx, source, (state) => {
      if (!state || state.account !== undefined || state.progress?.ops.account !== operation)
        return;
      const kind = operationPrefix(state.origin, state.key) + "/v1/accounts";
      if (
        state.operations.length !== 1 ||
        state.operations[0]?.kind !== kind ||
        state.operations[0].opId !== operation
      )
        return;
      tx.objectStore(STORES.ops).delete(operation);
      done(true);
    });
  });
}
