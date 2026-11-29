import { commit, onSuccess } from "./db.ts";
import {
  isQrRecord,
  qrPrefix,
  qrStartWindow,
  scopeFor,
  second,
  type QrRecord,
  type QrScope,
} from "./qr-trials.ts";
import { row } from "./records.ts";
import { STORES } from "./schema.ts";
import type { Writer } from "./writer-source.ts";

function range(start: string): IDBKeyRange {
  return IDBKeyRange.bound(start, start + "\uFFFF");
}

/** Expiry for a settled row is checked against fresh server time and its scope's clock. */
export function pruneQrHistory(
  writer: Writer,
  scope: QrScope,
  now: number,
  protect: { peers?: string[]; enrollments?: string[] } = {},
): Promise<void> {
  const { prefix } = scopeFor(writer, scope);
  if (!second(now)) throw new TypeError("invalid QR clock");
  const prefixRange =
    scope.account === undefined
      ? prefix
      : `qr:${JSON.stringify([scope.origin, scope.key, scope.account]).slice(0, -1)},`;
  const activeUsers = new Set(protect.peers?.map((peer) => qrPrefix({ ...scope, peer })));
  const retained = new Set(protect.enrollments);
  return commit(writer, "qr-cleanup", (tx) => {
    const meta = tx.objectStore(STORES.meta);
    const groups = new Map<string, string[]>();
    onSuccess(meta.getAllKeys(range("time:" + prefixRange)), (clocks) => {
      for (const key of clocks) {
        if (typeof key === "string") groups.set(key.slice(5), []);
      }
      onSuccess(meta.getAllKeys(range(prefixRange)), (rows) => {
        for (const key of rows) {
          if (typeof key !== "string") continue;
          const group = key.slice(0, -64);
          const prior = groups.get(group) ?? [];
          prior.push(key);
          groups.set(group, prior);
        }
        for (const [group, keys] of groups) {
          pruneScope(meta, group, keys, now, activeUsers.has(group), retained);
        }
      });
    });
  });
}

function pruneScope(
  meta: IDBObjectStore,
  group: string,
  keys: string[],
  now: number,
  protectUser: boolean,
  retained: ReadonlySet<string>,
): void {
  const timeKey = "time:" + group;
  onSuccess<unknown>(meta.get(timeKey), (clock) => {
    if (clock !== undefined && (!second(clock) || now < clock)) return;
    const keep = (record: QrRecord) =>
      record.result === undefined ||
      (protectUser && record.purpose === "user" && record.result === "active") ||
      (record.ticket !== undefined && retained.has(record.ticket.id)) ||
      now <=
        (record.ticket?.expiresAt ?? (record.ts === undefined ? -1 : record.ts + qrStartWindow));
    onSuccess<unknown[]>(meta.getAll(range(group)), (rows) => {
      let protectedRow = keys.length !== rows.length;
      for (const [index, raw] of rows.entries()) {
        const observed = row(raw, isQrRecord, "QR record");
        const key = keys[index];
        if (observed === undefined || key !== group + observed.id || keep(observed)) {
          protectedRow = true;
        } else {
          meta.delete(key);
        }
      }
      if (!protectedRow && clock !== undefined) meta.delete(timeKey);
    });
  });
}
