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

/**
 * block の解除と、承認のし直し。広げる変更なので仮の記録 → StartSessionRequest → 確定の順。
 * 世代が違えば（409）サーバの行を取り直して一度だけ読み直す。
 */
export async function approveClient(
  settings: ClientSettings,
  client: string,
  kind: "unblock" | "reauthorize",
  permissions: Permissions,
): Promise<ClientSession> {
  const operationId = opId();
  const current = async (): Promise<number> => {
    const { sessions } = await settings.api.request<ClientSessionList>("GET", "/v1/sessions");
    return (
      sessions.find((row) => row.client_key === client && row.signer_key === settings.signerKey)
        ?.generation ?? 0
    );
  };
  const expectedGeneration = await current();
  await append(settings, {
    kind: "approve_session",
    client,
    operationId,
    expectedGeneration,
    effect: { kind, permissions },
  });
  try {
    const row = await settings.api.request<ClientSession>("POST", "/v1/sessions", {
      op_id: operationId,
      account_id: settings.accountId,
      client_key: client,
      expected_generation: expectedGeneration,
    });
    await record(settings, { kind: "confirm_session", operationId });
    return row;
  } catch (error) {
    // サーバが拒否した（世代の不一致など）ときだけ仮の記録を取り消す。通信の失敗では
    // サーバ側で適用済みかもしれないので、記録は残して利用者にやり直してもらう。
    if (
      error instanceof ApiFailure &&
      !["network", "unavailable", "internal"].includes(error.code)
    ) {
      await record(settings, { kind: "cancel_session", operationId }).catch(() => null);
    }
    throw error;
  }
}

function record(
  settings: ClientSettings,
  decision: { kind: "confirm_session" | "cancel_session"; operationId: string },
): Promise<void> {
  return append(settings, decision);
}
