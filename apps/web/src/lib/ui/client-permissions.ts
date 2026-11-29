// oxlint-disable eslint/max-classes-per-file -- 2 段の縮小の、1 段目と 2 段目の結果の種類を、同じ操作の隣に置く
import { ApiFailure, opId } from "../api/index.ts";
import type { Permissions } from "../policy/index.ts";
import type { CryptoMethod, PermissionsV2 } from "../sync/types.ts";
import { append, AppendUnknown, recheck, type ClientSettings } from "./client-settings.ts";
import type { PendingApproval } from "./client-pending.ts";
import { approveClient, reapprovalOutcome, type ClientRow } from "./clients.ts";
import { ApprovalNotRecorded, type ReapprovalState } from "./client-reapproval.ts";
import { isV2, nothingLeft, reduces, unchangedSince, withKindV2 } from "./kind-grants.ts";

/*
 * アプリごとの権限の設定（5.1「アプリ別設定で許可を一件ずつ取り消せる」）。保存は権限ログへの追記だけ
 * （client-settings の append ＝ 型付きの書き込み口。ページは保存に直接触れない）。
 * - 版 2 の kind の OFF・暗号の個別の取り消し: restrict の revoke_scope（4.4.5: 同じ 1 項目を取り消し、旧範囲は分割）。
 *   狭める記録なので、記録した時点で効き、L17 の「最後に狭めた位置」も進む。
 * - 広げる変更（版 2 の kind の ON、版 1 の承認し直しで減らないもの）: approve_session の reauthorize
 *   （仮の記録 → StartSessionRequest → 確定。画面に出した権限・接続の位置・狭める位置との照合つき、clients.ts の R2・R2a・R2b）。
 * - そのほかの合計の許可が減る変更（版 2 の範囲のまとめての取り消し、版 1 の「詳しく設定する」で減らす編集）は
 *   2 段の縮小（`narrowTo`、I3b-2t）: まず restrict の revoke（既存の狭める記録。L17 の位置を進め、処理中の承認や
 *   確定した応答の再利用を止める）、続けて残す許可を reauthorize で承認し直す。承認し直しの基準は自分の revoke の
 *   確定位置（N1: それより新しい狭める記録があれば止める＝後から来た取り消しが勝つ）。
 *   1 段で表す記録（範囲や残す集合を指定する狭める記録）は今の記録の形に無く、kind ごとの revoke_scope は
 *   範囲が数千の kind になり得るので使わない。
 */

type Row = Pick<
  ClientRow,
  "client" | "permissions" | "permissionsV2" | "session" | "connectionSeq"
>;

/**
 * 2 段の縮小で、狭める記録（restrict revoke）は確定したが、残す許可の承認し直しを、この操作の中では確定と確かめられなかった。
 * `state` は、この操作について検証できたこと（`reapprovalOutcome`）。`op` は手元の操作（無ければ仮の記録を書く前に止まった）。
 * `narrowedAt` は自分の revoke の確定位置。
 */
export class NarrowedOnly extends Error {
  constructor(
    readonly reason: unknown,
    readonly client: string,
    readonly narrowedAt: number,
    readonly state: Exclude<ReapprovalState, "reapproved">,
    readonly op?: PendingApproval,
  ) {
    super("narrowed but not re-approved");
  }

  /** 続ける操作（再開）で、確かめ直せるか。 */
  get pending(): boolean {
    return this.state === "paused" || this.state === "unconfirmed";
  }
}

/**
 * 2 段の縮小の 1 段目（restrict revoke）を送ったが、結果が分からなかった（L-c）。ログで照合した結果:
 * `recorded: false` は、この操作の取り消しは書かれていない（この操作は何も変えていない）と確かめた。
 * `recorded: undefined` は、確かめられない（未確定。許可の今の効力は一覧で見る）。
 * 書かれていたと確かめたときは、これを投げずに承認し直しへ進む（自分の revoke の確定位置を基準に）。
 */
export class RevokeUnsettled extends Error {
  constructor(
    readonly client: string,
    readonly recorded: false | undefined,
  ) {
    super("revoke outcome unsettled");
  }
}

/** 2 段の縮小の結果（自分の記録から）。revoked: 残す許可が無く、取り消しだけ。reapproved: 残す許可を確定した。 */
export type NarrowResult = "revoked" | "reapproved";

function shownOf(row: Row): Permissions | PermissionsV2 {
  return row.permissionsV2 ?? row.permissions ?? { methods: [], kinds: [] };
}

/**
 * 2 段の縮小の 1 段目: 画面に出した権限・接続のままなら restrict の revoke を書き、その確定位置を返す。
 * 送ったが結果が分からなければ、ログで照合する（L-c）: 書かれていればその位置、そうでなければ `RevokeUnsettled`。
 */
async function revokeFirst(settings: ClientSettings, row: Row): Promise<number> {
  const shown = { permissions: shownOf(row), connectionSeq: row.connectionSeq };
  const revoke = {
    kind: "restrict",
    client: row.client,
    effect: { kind: "revoke" },
    operationId: opId(),
  } as const;
  let narrowedAt: number | undefined;
  try {
    narrowedAt = await append(settings, revoke, (snapshot) =>
      unchangedSince(snapshot, row.client, shown)
        ? Promise.resolve(true)
        : Promise.reject(new ApiFailure("conflict")),
    );
  } catch (error) {
    if (!(error instanceof AppendUnknown)) throw error;
    const checked = await recheck(settings, error, revoke);
    if (checked?.recorded !== true) throw new RevokeUnsettled(row.client, checked?.recorded);
    narrowedAt = checked.seq;
  }
  if (narrowedAt === undefined) throw new ApiFailure("conflict");
  return narrowedAt;
}

/**
 * 合計の許可が減る変更を保存する。1) 画面に出した権限・接続のままなら restrict の revoke を書く（狭める位置が進む）。
 * 2) 残す許可があれば、取り消したあとの状態（空）と自分の revoke の確定位置を基準に、reauthorize で承認し直す。
 * 2 が終わらなければ `NarrowedOnly`（安全側: 許可は取り消したまま。保留があれば再開できる）。
 * 1 の結果が分からなければ、ログで照合する（L-c）: 書かれていれば 2 へ進み、そうでなければ `RevokeUnsettled`。
 */
export async function narrowTo(
  settings: ClientSettings,
  row: Row,
  next: Permissions | PermissionsV2,
): Promise<NarrowResult> {
  const narrowedAt = await revokeFirst(settings, row);
  if (nothingLeft(next)) return "revoked";
  const empty = isV2(next) ? { signKinds: [], crypto: [] } : { methods: [], kinds: [] };
  let op: PendingApproval | undefined;
  try {
    // 承認し直しの基準は、自分の revoke の確定位置（最新の head から推定しない）。
    // 仮の記録・確定のどちらの追記でも、これより新しい狭める記録があれば止める（N1）。
    await approveClient(
      settings,
      row.client,
      "reauthorize",
      next,
      row.session?.generation ?? 0,
      { permissions: empty, connectionSeq: row.connectionSeq, narrowedAt },
      (recorded) => {
        op = recorded;
      },
    );
  } catch (error) {
    // 仮の記録が書かれていない: この操作の operationId はどこにも渡っていないので、誰も確定できない。
    // 照合で止めた（conflict）なら stopped。送る前に止まった・送ったが無いとログで確かめた（L-a）なら not_applied。
    if (op === undefined)
      throw new NarrowedOnly(
        error,
        row.client,
        narrowedAt,
        error instanceof ApiFailure &&
          error.code === "conflict" &&
          !(error instanceof ApprovalNotRecorded)
          ? "stopped"
          : "not_applied",
      );
    // 手元の操作で、この操作の結果を確かめる（保存の有無は根拠にしない、M2a）。
    const state = await reapprovalOutcome(settings, op, error);
    if (state === "reapproved") return "reapproved";
    throw new NarrowedOnly(error, row.client, narrowedAt, state, op);
  }
  return "reapproved";
}

/**
 * 承認し直し（版 1 の「詳しく設定する」）。合計が減るなら `narrowTo`、減らないなら reauthorize だけ
 * （どちらも、フォームを開いたときの行の権限・接続の位置と照合する）。
 */
export async function saveGrant(
  settings: ClientSettings,
  row: Row,
  next: Permissions | PermissionsV2,
): Promise<NarrowResult | "widened"> {
  const shown = shownOf(row);
  if (reduces(shown, next)) return narrowTo(settings, row, next);
  await approveClient(settings, row.client, "reauthorize", next, row.session?.generation ?? 0, {
    permissions: shown,
    connectionSeq: row.connectionSeq,
  });
  return "widened";
}

/**
 * 版 2 の kind のスイッチ。ON は広げる変更なので承認し直し（世代と、画面に出した集合・接続の位置の照合つき）。
 * OFF は 1 項目の取り消し（revoke_scope）。版 1 の権限は「詳しく設定する」（`saveGrant`）で変える。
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

/**
 * 版 2: 旧版から持ち越した大きな範囲を、まとめて取り消す（一つずつには展開しない範囲のため）。
 * 同じ端点の範囲（重複して保存されたものも）を除いた集合へ `narrowTo` で狭める。暗号の許可・個別の kind・ほかの範囲は残す。
 */
export async function revokeRange(
  settings: ClientSettings,
  row: Row,
  range: { from: number; to: number },
): Promise<NarrowResult> {
  const shown = row.permissionsV2;
  if (shown === undefined) throw new ApiFailure("invalid_request");
  const { legacyKindRanges, ...rest } = shown;
  const kept = (legacyKindRanges ?? []).filter(
    ({ from, to }) => from !== range.from || to !== range.to,
  );
  if (kept.length === (legacyKindRanges ?? []).length) throw new ApiFailure("invalid_request");
  const result = await narrowTo(
    settings,
    row,
    kept.length === 0 ? rest : { ...rest, legacyKindRanges: kept },
  );
  return result;
}
