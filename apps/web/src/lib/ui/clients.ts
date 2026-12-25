import type { ClientSession, ClientSessionList } from "@rime/api-types";
import { opId } from "../api/index.ts";
import type { Permissions } from "../policy/index.ts";
import type { PermissionsV2 } from "../sync/types.ts";
import { loadLogouts } from "./client-logout.ts";
import { lastUsedOf, type LastUsed } from "./client-usage.ts";
import { append, snapshotOf, type ClientSettings } from "./client-settings.ts";
import { startBasis } from "./client-start-deadline.ts";

export { logoutClient, resumeLogouts } from "./client-logout.ts";
export { loadPending, newerOperations, type PendingApproval } from "./client-pending.ts";
export {
  ApprovalBasisStale,
  ApprovalNewer,
  ApprovalNotRecorded,
  ApprovalRepaired,
  ApprovalStopped,
  ApprovalUnconfirmed,
  ApprovalUnverified,
  CancelPending,
  ProvisionalUnknown,
  reapprovalOutcome,
  savedNarrowings,
} from "./client-reapproval.ts";
export {
  approveClient,
  continueApproval,
  copySaved,
  discardUnverifiable,
  refuseWhileConnecting,
  requireRecordable,
  resumeApprovals,
  type ShownRow,
} from "./client-approval.ts";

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
  logoutOperation?: string;
  /** 版 2（共有）の、端末の判断が使う権限（署名の kind・旧版の範囲・相手ごとの暗号）。版 1 では undefined。 */
  permissionsV2?: PermissionsV2;
  /** 版 2 の検証済みの履歴から: このアプリの成功した署名・暗号の最後の時刻（接続・再公開・拒否・失敗を除く）。 */
  lastUsed?: LastUsed;
  /**
   * 開始の要求の期限の基準 B（R3）。この行を見せた一覧の応答から決める: `logged_out` はその行の `updated_at`、
   * `known`・`blocked`・行なしは、一覧の要求の署名の時刻 − 60 秒。フォームは開いた時点の値を持ち続ける。
   */
  startBasis: number;
}

/** サーバの行の一覧と、その要求の署名の時刻（時刻を補正して送り直したら、その ts）。R3 の B はここから決める。 */
async function signedList(
  settings: ClientSettings,
): Promise<{ list: ClientSessionList; signedAt: number }> {
  let listedAt: number | undefined;
  const api = settings.api.recordSignedSend((ts) => {
    listedAt = ts;
    return Promise.resolve();
  });
  const list = await api.request<ClientSessionList>("GET", "/v1/sessions");
  return { list, signedAt: listedAt ?? settings.api.now() };
}

/** 同時に読んだ一覧は、ログより少し古いことがある（ちょうど今つながったアプリの行がまだない）。 */
function missesConnected(
  { signerKey }: ClientSettings,
  clients: ReadonlyMap<string, { connected: boolean }>,
  { sessions }: ClientSessionList,
): boolean {
  const listed = new Set(
    sessions.filter((row) => row.signer_key === signerKey).map((row) => row.client_key),
  );
  return [...clients].some(([client, { connected }]) => connected && !listed.has(client));
}

/** 一覧: 権限ログの状態（端末が判断した正）とサーバの行（世代）を合わせる。 */
// oxlint-disable-next-line eslint/max-lines-per-function -- Both kinds of row carry the same logout ID selected from one read.
export async function listClients(settings: ClientSettings): Promise<ClientRow[]> {
  const [snapshot, early] = await Promise.all([snapshotOf(settings.log), signedList(settings)]);
  // ログが「接続」になるのは、サーバが行を確定した後だけ。ログを読んだ後の一覧にも行がなければ、行は本当にない。
  const { list, signedAt } = missesConnected(settings, snapshot.clients, early.list)
    ? await signedList(settings)
    : early;
  const pending = new Map(
    loadLogouts(settings)
      .toReversed()
      .map((op) => [op.client, op.operationId]),
  );
  const sessions = new Map(
    list.sessions
      .filter((row) => row.signer_key === settings.signerKey)
      .map((row) => [row.client_key, row] as const),
  );
  const shared = settings.api.protocol === 2;
  const used = lastUsedOf(snapshot.shared);
  const rows = new Map<string, ClientRow>();
  for (const [client, state] of snapshot.clients) {
    const logoutOperation = pending.get(client);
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
      ...(logoutOperation === undefined ? {} : { logoutOperation }),
      ...(v2 === undefined ? {} : { permissionsV2: v2 }),
      ...(lastUsed === undefined ? {} : { lastUsed }),
      startBasis: startBasis(session, signedAt),
    });
  }
  for (const [client, session] of sessions) {
    if (!rows.has(client)) {
      const logoutOperation = pending.get(client);
      rows.set(client, {
        client,
        connected: false,
        blocked: session.state === "blocked",
        permissions: undefined,
        session,
        connectionSeq: 0,
        logoutPending: pending.has(client),
        ...(logoutOperation === undefined ? {} : { logoutOperation }),
        startBasis: startBasis(session, signedAt),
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
  const api =
    settings.section === undefined
      ? settings.api
      : settings.api.recordSignedSend(
          () => settings.section?.beforeSession(client) ?? Promise.resolve(),
        );
  await api.request("POST", "/v1/sessions/end", {
    op_id: operationId,
    account_id: settings.accountId,
    client_key: client,
    end: effect,
    expected_generation: generation,
  });
}
