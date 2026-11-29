import type { ClientSession, ClientSessionList } from "@rime/api-types";
import { ApiFailure, opId } from "../api/index.ts";
import type { Permissions } from "../policy/index.ts";
import type { PermissionsV2 } from "../sync/types.ts";
import { loadLogouts } from "./client-logout.ts";
import { lastUsedOf, type LastUsed } from "./client-usage.ts";
import { isV2, unchangedSince } from "./kind-grants.ts";
import { append, pendingStorage, snapshotOf, type ClientSettings } from "./client-settings.ts";

export { logoutClient, resumeLogouts } from "./client-logout.ts";
export type { ClientSettings } from "./client-settings.ts";

export interface ClientRow {
  client: string;
  /** 権限ログで有効な接続があるか。 */
  connected: boolean;
  blocked: boolean;
  permissions: Permissions | undefined;
  /** 状態の確認と世代付きの設定操作に使うサーバの行。 */
  session: ClientSession | undefined;
  connectionSeq: number;
  logoutPending: boolean;
  /** 版 2（共有）の、端末の判断が使う権限（署名の kind・旧版の範囲・相手ごとの暗号）。版 1 では undefined。 */
  permissionsV2?: PermissionsV2;
  /** 版 2 の検証済みの履歴から: このアプリの成功した署名・暗号の最後の時刻（接続・再公開・拒否・失敗を除く）。 */
  lastUsed?: LastUsed;
}

/** 一覧: 権限ログの状態（端末が判断した正）とサーバの行（世代）を合わせる。 */
export async function listClients(settings: ClientSettings): Promise<ClientRow[]> {
  const [snapshot, list] = await Promise.all([
    snapshotOf(settings.log),
    settings.api.request<ClientSessionList>("GET", "/v1/sessions"),
  ]);
  const pending = new Set(loadLogouts(settings).map((op) => op.client));
  const sessions = new Map(
    list.sessions
      .filter((row) => row.signer_key === settings.signerKey)
      .map((row) => [row.client_key, row] as const),
  );
  const shared = settings.api.protocol === 2;
  const used = lastUsedOf(snapshot);
  const rows = new Map<string, ClientRow>();
  for (const [client, state] of snapshot.clients) {
    const session = sessions.get(client);
    const v2 = shared ? snapshot.permissionsV2?.(client) : undefined;
    const lastUsed = used.get(client);
    rows.set(client, {
      client,
      connected: state.connected,
      blocked: state.blocked || session?.state === "blocked",
      permissions: state.permissions,
      session,
      connectionSeq: snapshot.connectionSeq?.(client) ?? 0,
      logoutPending: pending.has(client),
      ...(v2 === undefined ? {} : { permissionsV2: v2 }),
      ...(lastUsed === undefined ? {} : { lastUsed }),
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
        connectionSeq: 0,
        logoutPending: pending.has(client),
      });
    }
  }
  return [...rows.values()].toSorted((a, b) => a.client.localeCompare(b.client));
}

/** block・権限の取り消し。狭める変更は記録した時点で効くので、先にログに書く。 */
export async function restrictClient(
  settings: ClientSettings,
  client: string,
  effect: "block" | "revoke",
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
// 2xx の本文を読めない invalid_response も、サーバが適用したかどうか分からない。
const UNKNOWN_OUTCOME = new Set(["network", "unavailable", "internal", "invalid_response"]);

/** 中断しても引き継げるように、非秘密の操作だけを保存する。 */
export interface PendingApproval {
  operationId: string;
  client: string;
  expectedGeneration: number;
  kind: "unblock" | "reauthorize";
  permissions: Permissions | PermissionsV2;
  /** http: StartSessionRequest の結果が未確定。confirm: サーバは受理済みで、ログの確定だけが残る。 */
  stage: "http" | "confirm";
}

// 操作 ID ごとに別のキーへ保存する。別のタブの操作を上書き・削除しない。
function pendingPrefix(settings: ClientSettings): string {
  return `rime.pending-approval:${settings.accountId}:`;
}

function parsePending(text: string | null): PendingApproval | undefined {
  try {
    const value: unknown = JSON.parse(text ?? "null");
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

/** 保存してある中断中の承認すべて。 */
export function loadPending(settings: ClientSettings): PendingApproval[] {
  const storage = pendingStorage(settings);
  const prefix = pendingPrefix(settings);
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter(
    (key): key is string => key?.startsWith(prefix) === true,
  );
  return keys
    .map((key) => parsePending(storage.getItem(key)))
    .filter((entry): entry is PendingApproval => entry !== undefined);
}

function savePending(settings: ClientSettings, pending: PendingApproval): void {
  pendingStorage(settings).setItem(
    pendingPrefix(settings) + pending.operationId,
    JSON.stringify(pending),
  );
}

/** 自分の操作だけを消す。 */
function clearPending(settings: ClientSettings, operationId: string): void {
  pendingStorage(settings).removeItem(pendingPrefix(settings) + operationId);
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
        clearPending(settings, op.operationId);
        await record(settings, { kind: "cancel_session", operationId: op.operationId }).catch(
          () => null,
        );
      }
      throw error;
    }
    savePending(settings, { ...op, stage: "confirm" });
  }
  await record(settings, { kind: "confirm_session", operationId: op.operationId });
  clearPending(settings, op.operationId);
  return row;
}

/**
 * block の解除と、承認のし直し。広げる変更なので仮の記録 → StartSessionRequest → 確定の順。
 * `expectedGeneration` は利用者に見せた行の世代。サーバが 409 を返したら、取り直して再判断してもらう。
 * 版 1 は Permissions、版 2 は PermissionsV2 を記録する（権限ログの版が受け付ける形）。
 * `shown` を渡すと、追記の直前の最新ログでこのアプリの権限が `shown` から変わっていれば（別の端末・タブの取り消し
 * など、サーバの世代には現れない変更）、何も書かずに conflict で止める。
 */
export async function approveClient(
  settings: ClientSettings,
  client: string,
  kind: "unblock" | "reauthorize",
  permissions: Permissions | PermissionsV2,
  expectedGeneration: number,
  shown?: Permissions | PermissionsV2,
): Promise<ClientSession | undefined> {
  const op: PendingApproval = {
    operationId: opId(),
    client,
    expectedGeneration,
    kind,
    permissions,
    stage: "http",
  };
  await append(
    settings,
    {
      kind: "approve_session",
      client,
      operationId: op.operationId,
      expectedGeneration,
      effect: isV2(permissions) ? { kind, permissionsV2: permissions } : { kind, permissions },
    },
    shown === undefined
      ? undefined
      : (snapshot) =>
          unchangedSince(snapshot, client, shown)
            ? Promise.resolve(true)
            : Promise.reject(new ApiFailure("conflict")),
  );
  return finishApproval(settings, op);
}

/**
 * 中断した承認があれば、同じ操作を引き継いで完了させる。引き継いだ件数を返す。
 * 一件が失敗しても残りを続け、最初のエラーを最後に投げる（保存した操作は残る）。
 */
export async function resumeApprovals(settings: ClientSettings): Promise<number> {
  let first: Error | undefined;
  let done = 0;
  /* oxlint-disable eslint/no-await-in-loop */
  for (const pending of loadPending(settings)) {
    try {
      await finishApproval(settings, pending);
      done += 1;
    } catch (error) {
      first ??= error instanceof Error ? error : new ApiFailure("unavailable");
    }
  }
  /* oxlint-enable eslint/no-await-in-loop */
  if (first !== undefined) throw first;
  return done;
}

function record(
  settings: ClientSettings,
  decision: { kind: "confirm_session" | "cancel_session"; operationId: string },
): Promise<void> {
  return append(settings, decision);
}
