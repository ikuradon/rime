/**
 * SendGate の保存口。呼び出し元は、対象の外側の Web Lock を保持してから呼ぶ。
 * IndexedDB では発行と片付けを一つの取引にできる。
 */
type Saved<T> = T | Promise<T>;

export type SendMarker = {
  v: 1;
  id: string;
  at: number;
  state: "sending" | "unknown" | "confirmed";
  generation: string;
};

type LegacyMarker = { state: SendMarker["state"] };

export type SendSnapshot = {
  kind: "ready";
  generation: string | null;
  legacyCompletion: string | null;
  marker: SendMarker | LegacyMarker | null;
  /** Equality token for the stored marker, including unversioned or damaged records. */
  markerRevision: string | null;
};

type Reading = SendSnapshot | { kind: "unreadable" } | { kind: "unsupported" };

export interface SendGateStore {
  snapshot(key: string): Saved<Reading>;
  saveMarker(key: string, marker: SendMarker): Saved<boolean>;
  /** 発行の確認ができるまで印を保つ。印があるときは、その次の世代だけを発行する。 */
  publish(
    key: string,
    generation: string,
    marker: SendMarker | null,
    confirmed: boolean,
  ): Saved<boolean>;
}

export const SEND_PREFIX = "rime-send:";
export const COMPLETION_PREFIX = "rime-send-done:";

function record(raw: string | null): Record<string, unknown> {
  try {
    const value: unknown = raw === null ? null : JSON.parse(raw);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- record fields are validated by the reader
    if (typeof value === "object" && value !== null) return value as Record<string, unknown>;
  } catch {
    // Damaged records require reconciliation too.
  }
  return {};
}

function decodeMarker(value: Record<string, unknown>): SendMarker | LegacyMarker {
  const { id, at, state, v, generation } = value;
  if (
    typeof id !== "string" ||
    typeof at !== "number" ||
    (state !== "sending" && state !== "unknown" && state !== "confirmed")
  )
    return { state: "unknown" };
  if (v === 1 && typeof generation === "string" && generation.length > 0)
    return { v, id, at, state, generation };
  return { state: v === 1 ? "unknown" : state };
}

function isNewer(value: Record<string, unknown>): boolean {
  return typeof value["v"] === "number" && value["v"] > 1;
}

function readSnapshot(storage: Storage, key: string): Reading {
  try {
    const markerRevision = storage.getItem(SEND_PREFIX + key);
    const raw = storage.getItem(COMPLETION_PREFIX + key);
    const done = record(raw);
    const marker = record(markerRevision);
    if (isNewer(done) || isNewer(marker)) return { kind: "unsupported" };
    const generation =
      done["v"] === 1 && typeof done["id"] === "string" && done["id"].length > 0
        ? done["id"]
        : null;
    return {
      kind: "ready",
      generation,
      legacyCompletion: generation === null ? raw : null,
      marker: markerRevision === null ? null : decodeMarker(marker),
      markerRevision,
    };
  } catch {
    return { kind: "unreadable" };
  }
}

export function localSendGateStore(storage: Storage): SendGateStore {
  const saveMarker = (key: string, marker: SendMarker): boolean => {
    try {
      storage.setItem(SEND_PREFIX + key, JSON.stringify(marker));
      return true;
    } catch {
      return false;
    }
  };
  return {
    snapshot: (key) => readSnapshot(storage, key),
    saveMarker,
    publish(key, generation, marker, confirmed) {
      try {
        const name = COMPLETION_PREFIX + key;
        const saved = record(storage.getItem(name));
        if (saved["v"] !== 1 || saved["id"] !== generation) {
          storage.setItem(name, JSON.stringify({ v: 1, id: generation, at: Date.now() }));
        }
        if (marker === null) return true;
        if (confirmed) {
          try {
            storage.removeItem(SEND_PREFIX + key);
            return true;
          } catch {
            // 同じ世代・区間の印を確認済みにする。
          }
        }
        return saveMarker(key, { ...marker, state: confirmed ? "confirmed" : "unknown" });
      } catch {
        return false;
      }
    },
  };
}
