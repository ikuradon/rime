import { ApiFailure, opId } from "../api/index.ts";
import type { Permissions } from "../policy/index.ts";
import type { CryptoMethod, PermissionsV2 } from "../sync/types.ts";
import { append, type ClientSettings } from "./client-settings.ts";
import { approveClient, type ClientRow } from "./clients.ts";
import {
  isV2,
  reduces,
  unchangedSince,
  withKindV1,
  withKindV2,
  withoutKindV1,
} from "./kind-grants.ts";

/*
 * アプリごとの権限の設定（5.1「アプリ別設定で許可を一件ずつ取り消せる」）。保存は権限ログへの追記だけ
 * （client-settings の append ＝ 型付きの書き込み口。ページは保存に直接触れない）。
 * - 版 2 の OFF・暗号の取り消し: restrict の revoke_scope（4.4.5: 同じ 1 項目を取り消し、旧範囲は分割）。狭める変更で、記録した時点で効く。
 * - ON（版 1・2）: approve_session の reauthorize（仮の記録 → StartSessionRequest → 確定）。
 * - そのほかの合計の許可が減る変更（版 2 の範囲の一括の取り消し、版 1 の OFF・範囲の取り消し・狭める編集）:
 *   まず restrict の revoke（既存の狭める記録。L17 の「最後に狭めた位置」を進め、処理中の承認や確定した応答の
 *   再利用を止める）、続けて残す許可を reauthorize で承認し直す（`narrowTo`、L68 の R4a）。
 */

type Row = Pick<
  ClientRow,
  "client" | "permissions" | "permissionsV2" | "session" | "connectionSeq"
>;

/**
 * 狭める記録は書けたが、残す許可の承認し直しがこの操作の中では終わらなかった。
 * 承認し直しが保存されて再開を待っているか（`pending`）、取り消したままか（画面が一覧で確かめて伝える）。
 */
export class NarrowedOnly extends Error {
  constructor(
    readonly reason: unknown,
    readonly client: string,
  ) {
    super("narrowed but not re-approved");
  }
}

function shownOf(row: Row): Permissions | PermissionsV2 {
  return row.permissionsV2 ?? row.permissions ?? { methods: [], kinds: [] };
}

function nothingLeft(next: Permissions | PermissionsV2): boolean {
  return isV2(next)
    ? next.signKinds.length === 0 &&
        next.crypto.length === 0 &&
        (next.legacyKindRanges ?? []).length === 0
    : next.methods.length === 0;
}

/**
 * 合計の許可が減る変更を保存する。1) 画面に出した権限・接続のままなら restrict の revoke を書く（狭める位置が進む）。
 * 2) 残す許可があれば、取り消したあとの状態（空）を表示の時点として reauthorize で承認し直す。
 * 2 が終わらなければ `NarrowedOnly`（安全側: 許可は取り消したまま）。
 */
export async function narrowTo(
  settings: ClientSettings,
  row: Row,
  next: Permissions | PermissionsV2,
): Promise<void> {
  const shown = { permissions: shownOf(row), connectionSeq: row.connectionSeq };
  const narrowedAt = await append(
    settings,
    { kind: "restrict", client: row.client, effect: { kind: "revoke" }, operationId: opId() },
    (snapshot) =>
      unchangedSince(snapshot, row.client, shown)
        ? Promise.resolve(true)
        : Promise.reject(new ApiFailure("conflict")),
  );
  if (nothingLeft(next) || narrowedAt === undefined) return;
  const empty = isV2(next) ? { signKinds: [], crypto: [] } : { methods: [], kinds: [] };
  try {
    // 承認し直しの基準は、自分の revoke の確定位置（最新の head から推定しない）。
    // 仮の記録・確定のどちらの追記でも、これより新しい狭める記録があれば止める（N1）。
    await approveClient(settings, row.client, "reauthorize", next, row.session?.generation ?? 0, {
      permissions: empty,
      connectionSeq: row.connectionSeq,
      narrowedAt,
    });
  } catch (error) {
    throw new NarrowedOnly(error, row.client);
  }
}

/** 承認し直し（設定の「詳しく設定する」など）。合計が減るなら `narrowTo`、減らないなら reauthorize だけ。 */
export async function saveGrant(
  settings: ClientSettings,
  row: Row,
  next: Permissions | PermissionsV2,
): Promise<void> {
  const shown = shownOf(row);
  if (reduces(shown, next)) {
    await narrowTo(settings, row, next);
    return;
  }
  await approveClient(settings, row.client, "reauthorize", next, row.session?.generation ?? 0, {
    permissions: shown,
    connectionSeq: row.connectionSeq,
  });
}

/**
 * kind のスイッチ。ON は広げる変更なので承認のし直し（世代と、画面に出した集合の照合つき）。
 * 版 2 の OFF は 1 項目の取り消し（revoke_scope、記録した時点で効く）。版 1 の OFF は範囲を分割して承認し直す。
 */
export async function setSignKind(
  settings: ClientSettings,
  row: Row,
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
        { permissions: row.permissionsV2, connectionSeq: row.connectionSeq },
      );
    } else {
      await revokeScope(settings, row.client, { signKind: kind });
    }
    return;
  }
  const shown = row.permissions ?? { methods: [], kinds: [] };
  await saveGrant(settings, row, on ? withKindV1(shown, kind) : withoutKindV1(shown, kind));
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

/**
 * 旧版から持ち越した大きな範囲を、まとめて取り消す（R4。一つずつには展開しない範囲のため）。
 * 同じ端点の範囲（重複して保存されたものも）を除いた集合へ `narrowTo` で狭める。暗号の許可・個別の kind・ほかの範囲は残す。
 */
export async function revokeRange(
  settings: ClientSettings,
  row: Row,
  range: { from: number; to: number },
): Promise<void> {
  const other = ({ from, to }: { from: number; to: number }) =>
    from !== range.from || to !== range.to;
  if (row.permissionsV2 !== undefined) {
    const { legacyKindRanges, ...rest } = row.permissionsV2;
    const kept = (legacyKindRanges ?? []).filter((item) => other(item));
    await narrowTo(settings, row, kept.length === 0 ? rest : { ...rest, legacyKindRanges: kept });
    return;
  }
  const shown = row.permissions ?? { methods: [], kinds: [] };
  const kinds = shown.kinds.filter((item) => other(item));
  await narrowTo(
    settings,
    row,
    kinds.length === 0
      ? { methods: shown.methods.filter((method) => method !== "sign_event"), kinds: [] }
      : { methods: shown.methods, kinds },
  );
}
