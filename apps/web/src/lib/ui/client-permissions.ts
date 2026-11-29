import { opId } from "../api/index.ts";
import type { CryptoMethod } from "../sync/types.ts";
import { append, type ClientSettings } from "./client-settings.ts";
import { approveClient, type ClientRow } from "./clients.ts";
import { withKindV1, withKindV2, withoutKindV1 } from "./kind-grants.ts";

/*
 * アプリごとの権限の設定（5.1「アプリ別設定で許可を一件ずつ取り消せる」）。保存は権限ログへの追記だけ
 * （client-settings の append ＝ 型付きの書き込み口。ページは保存に直接触れない）。
 * - 版 2 の OFF・暗号の取り消し: restrict の revoke_scope（4.4.5: 同じ 1 項目を取り消し、旧範囲は分割）。狭める変更で、記録した時点で効く。
 * - ON（版 1・2）・版 1 の OFF: approve_session の reauthorize（仮の記録 → StartSessionRequest → 確定）。
 */

/**
 * kind のスイッチ。ON は広げる変更なので承認のし直し（世代と、画面に出した集合の照合つき）。
 * 版 2 の OFF は 1 項目の取り消し（revoke_scope、記録した時点で効く）。版 1 の OFF は範囲を分割して承認し直す。
 */
export async function setSignKind(
  settings: ClientSettings,
  row: Pick<ClientRow, "client" | "permissions" | "permissionsV2" | "session">,
  kind: number,
  on: boolean,
): Promise<void> {
  const generation = row.session?.generation ?? 0;
  if (row.permissionsV2 !== undefined) {
    if (on) {
      await approveClient(
        settings,
        row.client,
        "reauthorize",
        withKindV2(row.permissionsV2, kind),
        generation,
        row.permissionsV2,
      );
    } else {
      await revokeScope(settings, row.client, { signKind: kind });
    }
    return;
  }
  const shown = row.permissions ?? { methods: [], kinds: [] };
  await approveClient(
    settings,
    row.client,
    "reauthorize",
    on ? withKindV1(shown, kind) : withoutKindV1(shown, kind),
    generation,
    shown,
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
