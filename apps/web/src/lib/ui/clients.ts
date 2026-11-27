import type { ClientSession, ClientSessionList } from "@rime/api-types";
import { ApiFailure, opId, type ApiClient } from "../api/index.ts";
import type { Permissions } from "../policy/index.ts";
import type { LogDecision, PermissionLog, PermissionSnapshot } from "../sync/index.ts";

/** 設定画面から行うクライアントの操作（設計書 4.4.5〜4.4.7）。 */
export interface ClientSettings {
  api: ApiClient;
  log: PermissionLog;
  accountId: string;
  signerKey: string;
  /** 中断した承認を残す保存先。画面では localStorage。 */
  pending?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
}

export interface ClientRow {
  client: string;
  /** 権限ログの畳み込みの結果。サーバの行しか無いとき（ログ未反映）は undefined。 */
  connected: boolean;
  blocked: boolean;
  permissions: Permissions | undefined;
  /** サーバの行。世代は block の解除と承認のし直しで使う。 */
  session: ClientSession | undefined;
}

const MAX_ATTEMPTS = 4;

/** 権限ログへの追記。head が進んでいたら（behind）読み直して数回やり直す。 */
async function append(settings: ClientSettings, decision: LogDecision): Promise<void> {
  /* oxlint-disable eslint/no-await-in-loop */
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const reply = await settings.log.appendDecision(await snapshotOf(settings.log), decision);
    if (reply.result === "appended") return;
    if (reply.result !== "behind") break;
  }
  /* oxlint-enable eslint/no-await-in-loop */
  throw new ApiFailure("conflict");
}

async function snapshotOf(log: PermissionLog): Promise<PermissionSnapshot> {
  const result = await log.catchUp();
  if (result.result !== "current") throw new ApiFailure("unavailable");
  return result.snapshot;
}

/** 一覧: 権限ログの状態（端末が判断した正）とサーバの行（世代）を合わせる。 */
export async function listClients(settings: ClientSettings): Promise<ClientRow[]> {
  const [snapshot, list] = await Promise.all([
    snapshotOf(settings.log),
    settings.api.request<ClientSessionList>("GET", "/v1/sessions"),
  ]);
  const sessions = new Map(
    list.sessions
      .filter((row) => row.signer_key === settings.signerKey)
      .map((row) => [row.client_key, row] as const),
  );
  const rows = new Map<string, ClientRow>();
  for (const [client, state] of snapshot.clients) {
    rows.set(client, {
      client,
      connected: state.connected,
      blocked: state.blocked,
      permissions: state.permissions,
      session: sessions.get(client),
    });
  }
  for (const [client, session] of sessions) {
    if (!rows.has(client)) {
      rows.set(client, {
        client,
        connected: false,
        blocked: session.state === "blocked",
        permissions: undefined,
        session,
      });
    }
  }
  return [...rows.values()].toSorted((a, b) => a.client.localeCompare(b.client));
}

/** logout・block・権限の取り消し。狭める変更は記録した時点で効くので、先にログに書く。 */
export async function restrictClient(
  settings: ClientSettings,
  client: string,
  effect: "logout" | "block" | "revoke",
  generation: number,
): Promise<void> {
  const operationId = opId();
  await append(settings, { kind: "restrict", client, effect: { kind: effect }, operationId });
  if (effect === "revoke") return;
  await settings.api.request("POST", "/v1/sessions/end", {
    op_id: operationId,
    account_id: settings.accountId,
    client_key: client,
    end: effect,
    expected_generation: generation,
  });
}

/** 結果が分からない（サーバ側で適用済みかもしれない）失敗の種類。 */
const UNKNOWN_OUTCOME = new Set(["network", "unavailable", "internal"]);

/** 中断しても引き継げるように、非秘密の操作だけを保存する。 */
export interface PendingApproval {
  operationId: string;
  client: string;
  expectedGeneration: number;
  kind: "unblock" | "reauthorize";
  permissions: Permissions;
  /** http: StartSessionRequest の結果が未確定。confirm: サーバは受理済みで、ログの確定だけが残る。 */
  stage: "http" | "confirm";
}

type PendingStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function pendingKey(settings: ClientSettings): string {
  return `rime.pending-approval:${settings.accountId}`;
}

function pendingStorage(settings: ClientSettings): PendingStorage {
  return settings.pending ?? localStorage;
}

export function loadPending(settings: ClientSettings): PendingApproval | undefined {
  try {
    const value: unknown = JSON.parse(
      pendingStorage(settings).getItem(pendingKey(settings)) ?? "null",
    );
    if (
      value !== null &&
      typeof value === "object" &&
      "operationId" in value &&
      "stage" in value &&
      "client" in value
    ) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- 自分で書いた形を検査済み
      return value as PendingApproval;
    }
  } catch {
    // 壊れた記録は無いものとして扱う
  }
  return undefined;
}

function savePending(settings: ClientSettings, pending: PendingApproval): void {
  pendingStorage(settings).setItem(pendingKey(settings), JSON.stringify(pending));
}

function clearPending(settings: ClientSettings): void {
  pendingStorage(settings).removeItem(pendingKey(settings));
}

/** StartSessionRequest。結果が分からないときは同じ op_id で数回送り直す（サーバは受理済みなら同じ応答を返す）。 */
async function startSession(settings: ClientSettings, op: PendingApproval): Promise<ClientSession> {
  let last: unknown;
  /* oxlint-disable eslint/no-await-in-loop */
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await settings.api.request<ClientSession>("POST", "/v1/sessions", {
        op_id: op.operationId,
        account_id: settings.accountId,
        client_key: op.client,
        expected_generation: op.expectedGeneration,
      });
    } catch (error) {
      if (!(error instanceof ApiFailure) || !UNKNOWN_OUTCOME.has(error.code)) throw error;
      last = error;
    }
  }
  /* oxlint-enable eslint/no-await-in-loop */
  throw last;
}

/**
 * HTTP の確定とログの追記を分けて進める。
 * - サーバが拒否した（世代の不一致など）: 仮の記録を取り消す。
 * - 結果が分からない: 同じ op_id で再送し、それでも分からなければ保存した操作を残して利用者に伝える。
 * - 受理済み: ログの確定だけを再試行する。確定できなくても取り消さない（操作は保存して引き継ぐ）。
 */
async function finishApproval(
  settings: ClientSettings,
  op: PendingApproval,
): Promise<ClientSession | undefined> {
  savePending(settings, op);
  let row: ClientSession | undefined;
  if (op.stage === "http") {
    try {
      row = await startSession(settings, op);
    } catch (error) {
      if (error instanceof ApiFailure && !UNKNOWN_OUTCOME.has(error.code)) {
        clearPending(settings);
        await record(settings, { kind: "cancel_session", operationId: op.operationId }).catch(
          () => null,
        );
      }
      throw error;
    }
    savePending(settings, { ...op, stage: "confirm" });
  }
  await record(settings, { kind: "confirm_session", operationId: op.operationId });
  clearPending(settings);
  return row;
}

/**
 * block の解除と、承認のし直し。広げる変更なので仮の記録 → StartSessionRequest → 確定の順。
 * `expectedGeneration` は利用者に見せた行の世代。サーバが 409 を返したら、取り直して再判断してもらう。
 */
export async function approveClient(
  settings: ClientSettings,
  client: string,
  kind: "unblock" | "reauthorize",
  permissions: Permissions,
  expectedGeneration: number,
): Promise<ClientSession | undefined> {
  const op: PendingApproval = {
    operationId: opId(),
    client,
    expectedGeneration,
    kind,
    permissions,
    stage: "http",
  };
  await append(settings, {
    kind: "approve_session",
    client,
    operationId: op.operationId,
    expectedGeneration,
    effect: { kind, permissions },
  });
  return finishApproval(settings, op);
}

/** 中断した承認があれば、同じ操作を引き継いで完了させる。引き継いだら true。 */
export async function resumeApproval(settings: ClientSettings): Promise<boolean> {
  const pending = loadPending(settings);
  if (pending === undefined) return false;
  await finishApproval(settings, pending);
  return true;
}

function record(
  settings: ClientSettings,
  decision: { kind: "confirm_session" | "cancel_session"; operationId: string },
): Promise<void> {
  return append(settings, decision);
}
