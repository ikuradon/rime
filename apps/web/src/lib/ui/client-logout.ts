// oxlint-disable eslint/max-lines -- Logout keeps the original row, H, and saved ID together.
import type { ClientSession, ClientSessionList, SyncHead } from "@rime/api-types";
import { ApiFailure, opId } from "../api/index.ts";
import { isRecord } from "../api/error.ts";
import type { LogDecision } from "../sync/index.ts";
import { hex, u64 } from "../sync/shared-wire.ts";
import { sameMarkedDecision } from "./client-once.ts";
import {
  append,
  ClientDeferred,
  pendingStorage,
  resumeClient,
  snapshotOf,
  type ClientSettings,
} from "./client-settings.ts";
import type { ClientRow } from "./clients.ts";

export interface PendingLogout {
  operationId: string;
  client: string;
  generation: number;
  updatedAt: number;
  updatedBy: string;
  connectionSeq: number;
  fixedHead?: SyncHead;
}

// conflict はログの head 競合でも生じる。終了 API の 409 だけを一覧で調停する。
const RETRYABLE = new Set([
  "network",
  "unavailable",
  "protocol_mismatch",
  "internal",
  "invalid_response",
  "rate_limited",
  "conflict",
]);

export class LogoutStopped extends ApiFailure {
  constructor(
    readonly client: string,
    failure: ApiFailure,
  ) {
    super(failure.code, failure.status, failure.retry_after_ms);
  }
}

function logoutPrefix(settings: ClientSettings): string {
  return `rime.pending-logout:${settings.accountId}:${settings.signerKey}:`;
}

function parseLogout(text: string | null): PendingLogout | undefined {
  try {
    const value: unknown = JSON.parse(text ?? "null");
    if (!isRecord(value)) return undefined;
    const { operationId, client, generation, updatedAt, updatedBy, connectionSeq } = value;
    const fixed = value["fixedHead"];
    let fixedHead: SyncHead | undefined;
    if (fixed !== undefined) {
      if (!isRecord(fixed) || !u64(fixed["seq"]) || !hex(fixed["hash"])) return undefined;
      fixedHead = { seq: fixed["seq"], hash: fixed["hash"] };
    }
    if (
      hex(operationId) &&
      hex(client) &&
      u64(generation) &&
      u64(updatedAt) &&
      hex(updatedBy) &&
      u64(connectionSeq)
    )
      return {
        operationId,
        client,
        generation,
        updatedAt,
        updatedBy,
        connectionSeq,
        ...(fixedHead === undefined ? {} : { fixedHead }),
      };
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

function withLogoutLock<T>(
  settings: ClientSettings,
  client: string,
  work: () => Promise<T>,
): Promise<T> {
  const locks = settings.locks ?? globalThis.navigator?.locks;
  if (typeof locks?.request !== "function") return Promise.reject(new ApiFailure("unavailable"));
  return locks.request(
    `rime:client-logout:${settings.accountId}:${settings.signerKey}:${client}`,
    {
      mode: "exclusive",
    },
    work,
  );
}

async function logoutRow(settings: ClientSettings, client: string, api: ClientSettings["api"]) {
  const list = await api.request<ClientSessionList>("GET", "/v1/sessions");
  return list.sessions.find(
    (row) => row.signer_key === settings.signerKey && row.client_key === client,
  );
}

/** 元の接続を照合する。通信の結果が不明なら保存した本文で再開する。 */
type LogoutDecision = Extract<LogDecision, { kind: "restrict" }>;

async function finishLogout(
  settings: ClientSettings,
  op: PendingLogout,
  savedDecision?: LogoutDecision,
): Promise<void> {
  const storage = pendingStorage(settings);
  const key = logoutPrefix(settings) + op.operationId;
  try {
    await applyLogout(settings, op, savedDecision);
  } catch (cause) {
    if (cause instanceof LogoutStopped) storage.removeItem(key);
    else if (cause instanceof ApiFailure && !RETRYABLE.has(cause.code)) {
      storage.removeItem(key);
      throw new LogoutStopped(op.client, cause);
    }
    throw cause;
  }
  storage.removeItem(key);
}

async function applyLogout(
  settings: ClientSettings,
  op: PendingLogout,
  savedDecision?: LogoutDecision,
): Promise<void> {
  settings.section?.logout(op);
  const api = settings.api.withRequestTimeout(10_000);
  const latest = () => logoutRow(settings, op.client, api);
  const superseded = (): never => {
    throw new LogoutStopped(op.client, new ApiFailure("conflict"));
  };
  const current = await latest();
  if (ended(current, op)) return;
  if (!matchesLogout(current, op)) superseded();
  const decision: LogDecision = savedDecision ?? {
    kind: "restrict",
    client: op.client,
    operationId: op.operationId,
    effect: { kind: "logout" },
  };
  if (op.fixedHead !== undefined && settings.section?.fixedHead === undefined) {
    const observed = await snapshotOf(settings.log, true);
    const successor = observed.successorOf?.(op.fixedHead);
    if (successor?.kind !== "record") throw new ClientDeferred();
    if (!sameMarkedDecision(successor.record, decision)) superseded();
  } else
    await append(settings, decision, async (snapshot) => {
      const row = await latest();
      if (ended(row, op)) return false;
      if (!matchesLogout(row, op)) superseded();
      if ((snapshot.connectionSeq?.(op.client) ?? 0) === op.connectionSeq) return true;
      // 先の追記が確定していれば、切断済みの権限を再度変更しない。
      if (snapshot.clients.get(op.client)?.connected === false) return false;
      return superseded();
    });
  const after = await snapshotOf(settings.log, true);
  const ready = await latest();
  if (ended(ready, op)) return;
  if (!matchesLogout(ready, op) || after.clients.get(op.client)?.connected === true) superseded();
  await postEnd(settings, api, op, latest);
}

async function postEnd(
  settings: ClientSettings,
  api: ClientSettings["api"],
  op: PendingLogout,
  latest: () => Promise<ClientSession | undefined>,
): Promise<void> {
  let conflict: ApiFailure | undefined;
  try {
    const guarded = api.recordSignedSend(async () => {
      const snapshot = await snapshotOf(settings.log, true);
      if (snapshot.clients.get(op.client)?.connected === true) throw new ApiFailure("conflict");
      await settings.section?.beforeSession(op.client);
    });
    await guarded.request("POST", "/v1/sessions/end", {
      op_id: op.operationId,
      account_id: settings.accountId,
      client_key: op.client,
      end: "logout",
      expected_generation: op.generation,
    });
  } catch (cause) {
    if (!(cause instanceof ApiFailure) || cause.code !== "conflict") throw cause;
    conflict = cause;
  }
  // 別のタブが先に切断していた場合も、一覧で確定を確認できれば完了とする。
  const confirmed = await latest();
  if (ended(confirmed, op)) return;
  if (conflict !== undefined || !matchesLogout(confirmed, op))
    throw new LogoutStopped(op.client, conflict ?? new ApiFailure("conflict"));
  throw new ApiFailure("unavailable");
}

async function checkFixedLogoutRetry(
  settings: ClientSettings,
  row: ClientRow,
  pending: PendingLogout,
  fresh?: (retry?: PendingLogout) => Promise<void>,
): Promise<void> {
  if (fresh === undefined || pending.fixedHead === undefined || settings.section === undefined)
    return;
  const { head } = await snapshotOf(settings.log, true);
  if (!sameMarkedDecision(head, pending.fixedHead)) return;
  if (
    row.logoutOperation !== pending.operationId ||
    !matchesLogout(row.session, pending) ||
    row.connectionSeq !== pending.connectionSeq
  )
    throw new ClientDeferred("stale");
  await fresh(pending);
}

/**
 * `fresh`: 新しい ID を作る前に画面の門を通す。保存した切断の再開は同じ ID を使う。
 * 固定 H の追記が未確認の場合だけ、利用者が選び直した同じ切断として、もう一度この門を通す（docs/send-once.md §3.1）。
 */
export function logoutClient(
  settings: ClientSettings,
  row: ClientRow,
  fresh?: (retry?: PendingLogout) => Promise<void>,
): Promise<void> {
  return withLogoutLock(settings, row.client, async () => {
    const expectedOperation = row.logoutOperation;
    const pending = loadLogouts(settings).find(
      (op) =>
        op.client === row.client &&
        (expectedOperation === undefined || op.operationId === expectedOperation),
    );
    if (pending !== undefined) {
      if (
        settings.section !== undefined &&
        expectedOperation === undefined &&
        !matchesLogout(row.session, pending)
      )
        throw new ClientDeferred("stale");
      await checkFixedLogoutRetry(settings, row, pending, fresh);
      return finishLogout(settings, pending);
    }
    if (expectedOperation !== undefined || (settings.section !== undefined && row.logoutPending))
      throw new ClientDeferred("stale");
    const { session } = row;
    if (session?.state !== "known") throw new ApiFailure("conflict");
    await fresh?.();
    const op: PendingLogout = {
      operationId: opId(),
      client: row.client,
      generation: session.generation,
      updatedAt: session.updated_at,
      updatedBy: session.updated_by,
      connectionSeq: row.connectionSeq,
      ...(settings.section?.fixedHead === undefined
        ? {}
        : { fixedHead: settings.section.fixedHead }),
    };
    pendingStorage(settings).setItem(logoutPrefix(settings) + op.operationId, JSON.stringify(op));
    await finishLogout(settings, op);
  });
}

export type LogoutResumeResult =
  | { client: string; status: "completed" | "skipped" | "deferred" }
  | { client: string; status: "failed"; cause: unknown };

/** 設定画面に戻ったとき、保存済みの切断を再開する。 */
export function resumeLogouts(settings: ClientSettings): Promise<LogoutResumeResult[]> {
  return Promise.all(loadLogouts(settings).map((op) => resumeLogout(settings, op)));
}

export async function resumeLogout(
  settings: ClientSettings,
  op: PendingLogout,
): Promise<LogoutResumeResult> {
  const { client, operationId } = op;
  try {
    const status = await resumeClient(settings, client, (current) =>
      withLogoutLock(current, client, async () => {
        const key = logoutPrefix(settings) + operationId;
        const pending = parseLogout(pendingStorage(settings).getItem(key));
        if (pending?.operationId === operationId && pending.client === client) {
          await finishLogout(current, pending);
          return "completed";
        }
        // ロック待ちの間に別タブが保留を片付けた。以降は一覧で照合するだけ。
        const row = await logoutRow(current, client, current.api.withRequestTimeout(10_000));
        return ended(row, op) ? "completed" : "skipped";
      }),
    );
    return { client, status };
  } catch (cause) {
    if (cause instanceof ClientDeferred) return { client, status: "deferred" };
    return { client, status: "failed", cause };
  }
}

/** 保存した写しが無くても、送信前の印が持つ元の接続と H だけで再開する。 */
export function recoverLogout(
  settings: ClientSettings,
  op: PendingLogout,
  head: SyncHead,
  decision: LogoutDecision,
): Promise<void> {
  return resumeClient(settings, op.client, (current) =>
    withLogoutLock(current, op.client, () => {
      if (current.section !== undefined) current.section.fixedHead = head;
      return finishLogout(current, op, decision);
    }),
  );
}
