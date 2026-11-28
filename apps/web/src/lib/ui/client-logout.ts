import type { ClientSession, ClientSessionList } from "@rime/api-types";
import { ApiFailure, opId } from "../api/index.ts";
import { isRecord } from "../api/error.ts";
import type { LogDecision } from "../sync/index.ts";
import { hex, u64 } from "../sync/shared-wire.ts";
import { append, pendingStorage, snapshotOf, type ClientSettings } from "./client-settings.ts";
import type { ClientRow } from "./clients.ts";

interface PendingLogout {
  operationId: string;
  client: string;
  generation: number;
  updatedAt: number;
  updatedBy: string;
  connectionSeq: number;
}

function logoutPrefix(settings: ClientSettings): string {
  return `rime.pending-logout:${settings.accountId}:${settings.signerKey}:`;
}

function parseLogout(text: string | null): PendingLogout | undefined {
  try {
    const value: unknown = JSON.parse(text ?? "null");
    if (!isRecord(value)) return undefined;
    const { operationId, client, generation, updatedAt, updatedBy, connectionSeq } = value;
    if (
      hex(operationId) &&
      hex(client) &&
      u64(generation) &&
      u64(updatedAt) &&
      hex(updatedBy) &&
      u64(connectionSeq)
    )
      return { operationId, client, generation, updatedAt, updatedBy, connectionSeq };
  } catch {
    // 壊れた記録は再送しない。
  }
  return undefined;
}

export function loadLogouts(settings: ClientSettings): PendingLogout[] {
  const storage = pendingStorage(settings);
  const prefix = logoutPrefix(settings);
  return Array.from({ length: storage.length }, (_, index) => storage.key(index))
    .filter((key): key is string => key?.startsWith(prefix) === true)
    .flatMap((key) => {
      const entry = parseLogout(storage.getItem(key));
      return entry !== undefined && key === prefix + entry.operationId ? [entry] : [];
    });
}

function matchesLogout(row: ClientSession | undefined, op: PendingLogout): boolean {
  return (
    row?.state === "known" &&
    row.generation === op.generation &&
    row.updated_at === op.updatedAt &&
    row.updated_by === op.updatedBy
  );
}

function ended(row: ClientSession | undefined, op: PendingLogout): boolean {
  return row?.state === "logged_out" && row.generation === op.generation + 1;
}

/** 元の接続を照合する。通信の結果が不明なら保存した本文で再開する。 */
async function finishLogout(settings: ClientSettings, op: PendingLogout): Promise<void> {
  const storage = pendingStorage(settings);
  const key = logoutPrefix(settings) + op.operationId;
  const api = settings.api.withRequestTimeout(10_000);
  const latest = async () =>
    (await api.request<ClientSessionList>("GET", "/v1/sessions")).sessions.find(
      (row) => row.signer_key === settings.signerKey && row.client_key === op.client,
    );
  const superseded = (): never => {
    storage.removeItem(key);
    throw new ApiFailure("conflict");
  };
  const decision: LogDecision = {
    kind: "restrict",
    client: op.client,
    operationId: op.operationId,
    effect: { kind: "logout" },
  };
  await append(settings, decision, async (snapshot) => {
    const row = await latest();
    if (ended(row, op)) return false;
    if (!matchesLogout(row, op)) superseded();
    if ((snapshot.connectionSeq?.(op.client) ?? 0) === op.connectionSeq) return true;
    // 先の追記が確定していれば、切断済みの権限を再度変更しない。
    if (snapshot.clients.get(op.client)?.connected === false) return false;
    return superseded();
  });
  const after = await snapshotOf(settings.log);
  const ready = await latest();
  if (!ended(ready, op)) {
    if (!matchesLogout(ready, op) || after.clients.get(op.client)?.connected === true) superseded();
    await api.request("POST", "/v1/sessions/end", {
      op_id: op.operationId,
      account_id: settings.accountId,
      client_key: op.client,
      end: "logout",
      expected_generation: op.generation,
    });
    const confirmed = await latest();
    if (!ended(confirmed, op)) {
      if (matchesLogout(confirmed, op)) throw new ApiFailure("unavailable");
      superseded();
    }
  }
  storage.removeItem(key);
}

export async function logoutClient(settings: ClientSettings, row: ClientRow): Promise<void> {
  const pending = loadLogouts(settings).find((op) => op.client === row.client);
  if (pending !== undefined) return finishLogout(settings, pending);
  const { session } = row;
  if (session?.state !== "known") throw new ApiFailure("conflict");
  const op: PendingLogout = {
    operationId: opId(),
    client: row.client,
    generation: session.generation,
    updatedAt: session.updated_at,
    updatedBy: session.updated_by,
    connectionSeq: row.connectionSeq,
  };
  pendingStorage(settings).setItem(logoutPrefix(settings) + op.operationId, JSON.stringify(op));
  await finishLogout(settings, op);
}

/** 設定画面に戻ったとき、保存済みの切断を再開する。 */
export async function resumeLogouts(settings: ClientSettings): Promise<number> {
  const pending = loadLogouts(settings);
  const results = await Promise.allSettled(pending.map((op) => finishLogout(settings, op)));
  const failed = results.find((result) => result.status === "rejected");
  if (failed !== undefined) throw failed.reason;
  return results.length;
}
