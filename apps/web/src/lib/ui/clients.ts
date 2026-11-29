// oxlint-disable eslint/max-classes-per-file -- 確定の停止の理由と、まだ受理されていない失敗を、同じ流れの隣に置く
import type { ClientSession, ClientSessionList } from "@rime/api-types";
import { ApiFailure, opId } from "../api/index.ts";
import type { Permissions } from "../policy/index.ts";
import type { PermissionsV2 } from "../sync/types.ts";
import { loadLogouts } from "./client-logout.ts";
import { lastUsedOf, type LastUsed } from "./client-usage.ts";
import { unchangedSince, type ShownGrant } from "./kind-grants.ts";
import { append, snapshotOf, type ClientSettings } from "./client-settings.ts";
import { clearPending, pendingWith, savePending, type PendingApproval } from "./client-pending.ts";
import {
  ApprovalStopped,
  ApprovalUnconfirmed,
  cancelRejected,
  resolvedOutcome,
  settleProvisional,
  writeProvisional,
} from "./client-reapproval.ts";

export { logoutClient, resumeLogouts } from "./client-logout.ts";
export { loadPending, type PendingApproval } from "./client-pending.ts";
export {
  ApprovalNotRecorded,
  ApprovalUnconfirmed,
  reapprovalOutcome,
  savedNarrowings,
} from "./client-reapproval.ts";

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
  const used = lastUsedOf(snapshot.shared?.history);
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

/** 結果が分からない（サーバ側で適用済みかもしれない。2xx の本文を読めない invalid_response も）失敗の種類。 */
const UNKNOWN_OUTCOME = new Set(["network", "unavailable", "internal", "invalid_response"]);
/**
 * 送り直しても受理されないと証明できる拒否は conflict だけ（世代は単調に増える。rime-server の change_session）。ほかの
 * 拒否は記録されず、別のタブ・古いコピーの送り直しが受理され得るので終端にしない（`ApprovalPending`、t198-4）。
 */
const PROVEN_REFUSAL = new Set(["conflict"]);
/** サーバがまだ受理していない（拒否は証明されていない）。保存を残し、再開で送り直す。停止とは言わない。 */
export class ApprovalPending extends ApiFailure {}

/** 確定を書かずに止める理由。`resolved`: 別のタブ・端末が取り消し済み。そうでなければ表示から変わった（取り消す）。 */
class ConfirmStop extends Error {
  constructor(readonly resolved: boolean) {
    super("confirmation stopped");
  }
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
 * - 仮の記録の結果が分からない（provisional）: ログで照合してから進める（`settleProvisional`）。
 * - 送り直しても受理されない拒否: 仮の記録を取り消す（N3）。ほかの拒否は保存を残して `ApprovalPending`。
 * - 結果が分からない: 同じ op_id で再送し、それでも分からなければ保存した操作を残して利用者に伝える。
 * - 受理済み: ログの確定だけを再試行する。確定できなくても取り消さない（操作は保存して引き継ぐ）。
 */
async function finishApproval(
  settings: ClientSettings,
  saved: PendingApproval,
): Promise<ClientSession | undefined> {
  let op = saved;
  savePending(settings, op);
  if (op.stage === "cancel") return cancelRejected(settings, op);
  if (op.stage === "provisional") {
    op = await settleProvisional(settings, op);
    savePending(settings, op);
  }
  let row: ClientSession | undefined;
  if (op.stage === "http") {
    try {
      row = await startSession(settings, op);
    } catch (error) {
      if (!(error instanceof ApiFailure) || UNKNOWN_OUTCOME.has(error.code)) throw error;
      // 送り直しても受理されないと証明できる拒否だけが、この操作の終わり（仮の記録を取り消す）。
      if (PROVEN_REFUSAL.has(error.code)) return cancelRejected(settings, op, error);
      throw new ApprovalPending(error.code, error.status, error.retry_after_ms);
    }
    savePending(settings, { ...op, stage: "confirm" });
  }
  await confirmApproval(settings, op);
  clearPending(settings, op.operationId);
  return row;
}

/**
 * 確定（confirm_session）も条件付きで追記する（L68 の R2）。最新のログで次を照合し、どれかが崩れていれば
 * 確定せずに仮の記録を取り消して conflict を返す（版 1・2 の known→known はサーバの世代を進めないので、サーバの行は元のまま）。
 * - 画面に出した権限と接続の位置のまま（仮の記録のあとの取り消し、先に確定した別の承認し直し）。
 * - 仮の記録より後に狭める記録が無い（R2a。投影は `lastNarrowing > 仮の記録の位置` のとき付与を適用しないので、
 *   効果が同じ重複の取り消しでも、確定すると「成功したのに付与されない」になる）。
 * 保留を消すのは解決を確かめたときだけ（R2b）。head の競合が続いたら confirm の段階のまま残し、再開で照合し直す。
 * 停止を言い切る（`ApprovalStopped`）のは、取り消しを書けた・未適用を確かめたときだけ（M2a）。
 */
async function confirmApproval(settings: ClientSettings, op: PendingApproval): Promise<void> {
  const { shown } = op;
  if (shown === undefined) {
    await record(settings, { kind: "confirm_session", operationId: op.operationId });
    return;
  }
  try {
    await append(settings, { kind: "confirm_session", operationId: op.operationId }, (snapshot) => {
      const provisional = snapshot.pending.get(op.operationId);
      if (provisional === undefined) {
        const outcome = resolvedOutcome(snapshot, op);
        if (outcome === "confirmed") return Promise.resolve(false);
        return Promise.reject(
          outcome === "not_applied"
            ? new ConfirmStop(true)
            : new ApprovalUnconfirmed(op.operationId),
        );
      }
      const narrowed = (snapshot.lastNarrowing?.(op.client) ?? 0) > provisional.originSeq;
      return !narrowed && unchangedSince(snapshot, op.client, shown)
        ? Promise.resolve(true)
        : Promise.reject(new ConfirmStop(false));
    });
  } catch (error) {
    if (error instanceof ApprovalUnconfirmed) {
      clearPending(settings, op.operationId);
      throw error;
    }
    if (!(error instanceof ConfirmStop)) throw error;
    if (error.resolved) {
      clearPending(settings, op.operationId);
      throw new ApprovalStopped("conflict");
    }
    // 取り消しの追記が失敗したら、その失敗のまま返す（停止を言い切らない。保存は残る）。
    await record(settings, { kind: "cancel_session", operationId: op.operationId });
    clearPending(settings, op.operationId);
    throw new ApprovalStopped("conflict");
  }
}

/**
 * block の解除と、承認のし直し。広げる変更なので仮の記録 → StartSessionRequest → 確定の順。
 * `expectedGeneration` は利用者に見せた行の世代（409 なら取り直して再判断）。版 1 は Permissions、版 2 は PermissionsV2。
 * `shown`（画面に出した権限と接続の位置）を渡すと、仮の記録と確定の追記の直前に最新ログと照合し、変わっていれば
 * （サーバの世代に現れない別の端末・タブの取り消しなど）conflict で止める。`recorded` には仮の記録を書いた操作を
 * 渡す（M2a）。仮の記録の追記の結果が分からないときは、ログで照合する（L-a、`writeProvisional`）。
 */
export async function approveClient(
  settings: ClientSettings,
  client: string,
  kind: "unblock" | "reauthorize",
  permissions: Permissions | PermissionsV2,
  expectedGeneration: number,
  shown?: ShownGrant,
  recorded?: (op: PendingApproval) => void,
): Promise<ClientSession | undefined> {
  const op: PendingApproval = {
    operationId: opId(),
    client,
    expectedGeneration,
    kind,
    permissions,
    ...(shown === undefined ? {} : { shown }),
    stage: "http",
  };
  const provisionalSeq = await writeProvisional(settings, op, recorded);
  const written = { ...op, ...(provisionalSeq === undefined ? {} : { provisionalSeq }) };
  recorded?.(written);
  return finishApproval(settings, written);
}

/**
 * 中断した承認があれば、同じ操作を引き継いで完了させる。引き継いだ件数を返す。
 * 一件が失敗しても残りを続け、最初のエラーを最後に投げる（保存した操作は残る）。
 * `settled` には、一件ごとの結果（確定した＝error なし）を、この再開が書いた記録から伝える（画面の N2 の状態）。
 * `held` は、保存に無い手元の操作（ページが持つ。保存が書けなかったとき）。
 */
export async function resumeApprovals(
  settings: ClientSettings,
  settled?: (op: PendingApproval, error?: unknown) => void,
  held: readonly PendingApproval[] = [],
): Promise<number> {
  let first: Error | undefined;
  let done = 0;
  /* oxlint-disable eslint/no-await-in-loop */
  for (const pending of pendingWith(settings, held)) {
    try {
      await finishApproval(settings, pending);
      done += 1;
      settled?.(pending);
    } catch (error) {
      first ??= error instanceof Error ? error : new ApiFailure("unavailable");
      settled?.(pending, error);
    }
  }
  /* oxlint-enable eslint/no-await-in-loop */
  if (first !== undefined) throw first;
  return done;
}

async function record(
  settings: ClientSettings,
  decision: { kind: "confirm_session" | "cancel_session"; operationId: string },
): Promise<void> {
  await append(settings, decision);
}
