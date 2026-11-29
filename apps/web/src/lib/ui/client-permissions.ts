import { ApiFailure, opId } from "../api/index.ts";
import type { CryptoMethod } from "../sync/types.ts";
import { append, type ClientSettings } from "./client-settings.ts";
import { approveClient, type ClientRow } from "./clients.ts";
import { withKindV2 } from "./kind-grants.ts";

/*
 * アプリごとの権限の設定（版 2。5.1「アプリ別設定で許可を一件ずつ取り消せる」）。保存は権限ログへの追記だけ
 * （client-settings の append ＝ 型付きの書き込み口。ページは保存に直接触れない）。どれも 1 段の操作:
 * - kind の OFF・暗号の個別の取り消し: restrict の revoke_scope（4.4.5: 同じ 1 項目を取り消し、旧範囲は分割）。
 *   狭める記録なので、記録した時点で効き、L17 の「最後に狭めた位置」も進む。
 * - kind の ON: approve_session の reauthorize（仮の記録 → StartSessionRequest → 確定。画面に出した権限・接続の
 *   位置・狭める位置との照合つき、clients.ts の R2・R2a・R2b）。
 * 「いったん revoke してから残す許可を承認し直す」2 段の縮小（範囲のまとめての取り消し、版 1 の狭める編集）は、
 * この PR では扱わない（L68 の続きの判断 (b)。後の PR で設計する）。
 */

type Row = Pick<
  ClientRow,
  "client" | "permissions" | "permissionsV2" | "session" | "connectionSeq"
>;

/**
 * 版 2 の kind のスイッチ。ON は広げる変更なので承認し直し（世代と、画面に出した集合・接続の位置の照合つき）。
 * OFF は 1 項目の取り消し（revoke_scope）。版 1 の権限は「詳しく設定する」（従来の編集）で変える。
 */
export async function setSignKind(
  settings: ClientSettings,
  row: Row,
  kind: number,
  on: boolean,
): Promise<void> {
  const shown = row.permissionsV2;
  if (shown === undefined) throw new ApiFailure("invalid_request");
  if (!on) {
    await revokeScope(settings, row.client, { signKind: kind });
    return;
  }
  await approveClient(
    settings,
    row.client,
    "reauthorize",
    withKindV2(shown, kind),
    row.session?.generation ?? 0,
    { permissions: shown, connectionSeq: row.connectionSeq },
  );
}

/** 版 2: 一つの許可（署名の kind、またはメソッドと相手の組）だけを取り消す。狭める変更なので先にログに書く。 */
export async function revokeScope(
  settings: ClientSettings,
  client: string,
  scope: { signKind: number } | { method: CryptoMethod; peer: string },
): Promise<void> {
  await append(settings, {
    kind: "restrict",
    client,
    effect: { kind: "revoke_scope", scope },
    operationId: opId(),
  });
}
