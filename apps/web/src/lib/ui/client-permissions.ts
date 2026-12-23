// oxlint-disable eslint/max-classes-per-file, eslint/max-lines -- 2 段の縮小の結果の種類（1 段目・2 段目）と、その確かめ方を、同じ流れの隣に置く
import { ApiFailure, opId } from "../api/index.ts";
import type { Permissions } from "../policy/index.ts";
import type { LogDecision } from "../sync/index.ts";
import type { CryptoMethod, PermissionsV2 } from "../sync/types.ts";
import {
  append,
  AppendUnknown,
  sameDecision,
  snapshotOf,
  type ClientSettings,
} from "./client-settings.ts";
import type { PendingApproval } from "./client-pending.ts";
import {
  approveClient,
  copySaved,
  reapprovalOutcome,
  refuseWhileConnecting,
  requireRecordable,
  type ClientRow,
  type ShownRow,
} from "./clients.ts";
import {
  ApprovalBasisStale,
  ApprovalNewer,
  ApprovalNotRecorded,
  ApprovalRepaired,
  ApprovalStopped,
  ApprovalUnconfirmed,
  ApprovalUnverified,
  CancelPending,
  ProvisionalUnknown,
  RESUMABLE,
  type ReapprovalState,
} from "./client-reapproval.ts";
import { basisFresh } from "./client-start-deadline.ts";
import {
  isV2,
  nothingLeft,
  reduces,
  unchangedSince,
  withDecryptAll,
  withKindV2,
} from "./kind-grants.ts";

/*
 * アプリごとの権限の設定（5.1「アプリ別設定で許可を一件ずつ取り消せる」）。保存は権限ログへの追記だけ
 * （client-settings の append ＝ 型付きの書き込み口。ページは保存に直接触れない）。
 * - 版 2 の kind の OFF・暗号の個別の取り消し・DM の読み取りの OFF: restrict の revoke_scope（4.4.5: 同じ 1 項目を取り消し、旧範囲は分割）。
 *   狭める記録なので、記録した時点で効き、L17 の「最後に狭めた位置」も進む。
 * - 広げる変更（版 2 の kind と DM の読み取りの ON、版 1 の承認し直しで減らないもの）: approve_session の reauthorize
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
  "client" | "permissions" | "permissionsV2" | "session" | "connectionSeq" | "startBasis"
>;

/** 見せた行の世代と、開始の要求の期限の基準（R3）。 */
const shownAt = (row: Row) => ({ generation: row.session?.generation ?? 0, basis: row.startBasis });

/**
 * 2 段の縮小で、狭める記録（restrict revoke）は確定したが、残す許可の承認し直しを、この操作の中では確定と確かめられなかった。
 * `state` は、この操作について検証できたこと（`reapprovalOutcome`）。`op` は手元の操作（無ければ仮の記録を書く前に止まった
 * ＝ not_written。cancel の段階へ進んだなら、cancel の段階のメモリの写し）。`narrowedAt` は自分の revoke の確定位置。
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

  /** 続ける操作（再開・取り消しを続ける）で、確かめ直せるか。 */
  get pending(): boolean {
    return RESUMABLE.has(this.state);
  }
}

/**
 * 単段の操作（kind の ON・block の解除・広げる編集）で、仮記録を書いたあと（手元の操作がある）、この操作の中では確定と
 * 確かめられなかった（PR-3）。結果の種類（取り消しの途中・未確定の provisional・停止・確かめられない、など）の失敗は
 * 包まず、そのまま投げる（`CancelPending`・`ProvisionalUnknown` は自分のメモリの写しと保存の状況を持つ）。これは、
 * それ以外の失敗（開始の要求・確定の結果が分からない、など）のときだけ。
 * `state` は、この操作について検証できたこと（`reapprovalOutcome`）。`op` は手元の操作（画面は、保存が書けなくても、
 * この写しで続ける）。`saved` は、保存にこの写しがあると確かめたか（`copySaved`。true のときだけ、一覧の更新で続くと言う）。
 */
export class SingleUnsettled extends Error {
  constructor(
    readonly reason: unknown,
    readonly client: string,
    readonly state: Exclude<ReapprovalState, "reapproved">,
    readonly op: PendingApproval,
    readonly saved: boolean | undefined,
  ) {
    super("single-step approval not settled");
  }
}

/** 承認の流れが結果として決めた失敗（画面は、その文をそのまま出す）。手元の写しを画面に渡し直さない。 */
export function settledFailure(error: unknown): boolean {
  return (
    error instanceof CancelPending ||
    error instanceof ProvisionalUnknown ||
    error instanceof ApprovalStopped ||
    error instanceof ApprovalUnconfirmed ||
    error instanceof ApprovalNotRecorded ||
    error instanceof ApprovalNewer ||
    error instanceof ApprovalRepaired ||
    error instanceof ApprovalUnverified ||
    error instanceof ApprovalBasisStale
  );
}

/**
 * 単段の操作の承認（PR-3）。仮記録を書いた手元の操作を受け取り、承認の流れが結果を決めずに失敗したら、手元の操作で
 * この操作の結果を確かめて（保存の有無は根拠にしない、M2a）、`SingleUnsettled` にする。確定を確かめたら成功。
 * 規則（R1〜R5）は承認の共通の流れのままで、ここでは手元の写しを画面に渡すだけ。
 */
async function approveSingle(
  settings: ClientSettings,
  client: string,
  start: (recorded: (op: PendingApproval) => void) => Promise<unknown>,
): Promise<void> {
  let op: PendingApproval | undefined;
  try {
    await start((recorded) => {
      op = recorded;
    });
  } catch (error) {
    if (op === undefined || settledFailure(error)) throw error;
    const state = await reapprovalOutcome(settings, op, error);
    if (state === "reapproved") return;
    throw new SingleUnsettled(error, client, state, op, copySaved(settings, op));
  }
}

/** block の解除（単段の操作）。広げる変更なので、仮の記録 → StartSessionRequest → 確定（`approveClient`）。 */
export function unblockClient(
  settings: ClientSettings,
  client: string,
  permissions: Permissions | PermissionsV2,
  at: ShownRow,
): Promise<void> {
  return approveSingle(settings, client, (recorded) =>
    approveClient(settings, client, "unblock", permissions, at, undefined, recorded),
  );
}

/** 2 段の縮小の結果（自分の記録から）。revoked: 残す許可が無く、取り消しだけ。reapproved: 残す許可を確定した。 */
export type NarrowResult = "revoked" | "reapproved";

/**
 * 2 段の縮小の 1 段目（restrict revoke）の追記の結果が分からなかった（L-c）。`recorded`:
 * - false: 送った時点の検証済みの head（sentHead）の厳密な後続が別の記録だった。この取り消しは記録されておらず、
 *   もう記録されない（条件つきの追記は sentHead.seq + 1 にしか着かない）。承認し直しも始めない。
 * - undefined: 確かめられない（取り消しが記録されたか、まだ確認できていない）。今の許可は一覧で確かめる。
 */
export class RevokeUnsettled extends Error {
  constructor(
    readonly client: string,
    readonly recorded: false | undefined,
    readonly failure?: unknown,
  ) {
    super("first-step revoke outcome unsettled");
  }
}

/** 仮の記録を送る前に止めたと分かるときだけ not_written。送ったか分からなければ、確かめられない（L73）。 */
function unwritten(error: unknown): "unknown" | "not_written" {
  return error instanceof ProvisionalUnknown || error instanceof AppendUnknown
    ? "unknown"
    : "not_written";
}

/**
 * 1 段目の revoke の追記の結果が分からなかったとき、sentHead の厳密な後続で確かめる（L-c）。head が sentHead のまま
 * なら、同じ条件つきの追記を同じ head に送り直す。確定した位置（narrowedAt）を返す。
 */
async function settleRevoke(
  settings: ClientSettings,
  decision: Extract<LogDecision, { kind: "restrict" }>,
  unknown: AppendUnknown,
): Promise<number> {
  const sent = unknown.sentHead;
  let failure: unknown = unknown;
  /* oxlint-disable eslint/no-await-in-loop */
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const snapshot = await snapshotOf(settings.log).catch(() => null);
    if (snapshot === null) break;
    if (snapshot.head.seq === sent.seq) {
      if (snapshot.head.hash !== sent.hash) break;
      const reply = await settings.log.appendDecision(snapshot, decision);
      if (
        reply.result === "appended" ||
        (reply.result === "tag_taken" && sameDecision(reply.collision, decision))
      )
        return reply.seq;
      failure = reply;
      if (reply.result === "behind" || reply.result === "tag_taken") continue;
      break;
    }
    const next = snapshot.head.seq > sent.seq ? snapshot.successorOf?.(sent) : undefined;
    if (next === undefined) break;
    if (
      next.kind === "record" &&
      sameDecision({ kind: "record", record: next.record, matchedTags: [] }, decision)
    )
      return next.seq;
    throw new RevokeUnsettled(decision.client, false);
  }
  /* oxlint-enable eslint/no-await-in-loop */
  throw new RevokeUnsettled(decision.client, undefined, failure);
}

function shownOf(row: Row): Permissions | PermissionsV2 {
  return row.permissionsV2 ?? row.permissions ?? { methods: [], kinds: [] };
}

/**
 * 1 段目: 画面に出した権限・接続のままなら restrict の revoke を書き、その確定位置を返す。送ったが確定したか分からなければ、
 * 送った時点の head の厳密な後続で確かめる（L-c）。残す許可があるのに（`keeps`）2 段目が拒否される、つなぎ直しの途中なら、
 * 取り消しも書かない（許可が一つも無いアプリを残さない）。
 */
async function revokeFirst(settings: ClientSettings, row: Row, keeps: boolean): Promise<number> {
  const shown = { permissions: shownOf(row), connectionSeq: row.connectionSeq };
  const revoke = {
    kind: "restrict",
    client: row.client,
    effect: { kind: "revoke" },
    operationId: opId(),
  } as const;
  const narrowedAt = await append(settings, revoke, async (snapshot) => {
    if (!unchangedSince(snapshot, row.client, shown)) throw new ApiFailure("conflict");
    if (keeps) await refuseWhileConnecting(settings, snapshot, row.client);
    return true;
  }).catch((error: unknown) => {
    if (error instanceof AppendUnknown) return settleRevoke(settings, revoke, error);
    throw error;
  });
  if (narrowedAt === undefined) throw new ApiFailure("conflict");
  return narrowedAt;
}

/**
 * 合計の許可が減る変更を保存する。1) 画面に出した権限・接続のままなら restrict の revoke を書く（狭める位置が進む）。
 * 2) 残す許可があれば、取り消したあとの状態（空）と自分の revoke の確定位置を基準に、reauthorize で承認し直す。
 * 2 が終わらなければ `NarrowedOnly`（安全側: 許可は取り消したまま。保留があれば再開できる）。
 */
export async function narrowTo(
  settings: ClientSettings,
  row: Row,
  next: Permissions | PermissionsV2,
): Promise<NarrowResult> {
  // 期限の見通し（R3）は、1 段目の revoke の前に確かめる（承認し直しが始められないなら、取り消しも書かない）。
  if (!nothingLeft(next) && !basisFresh(settings.api.now(), row.startBasis))
    throw new ApprovalBasisStale();
  // 残す許可が一つの記録に収まらないときも、同じ（取り消しだけが残らないように、先に止める）。
  if (!nothingLeft(next))
    requireRecordable({
      client: row.client,
      kind: "reauthorize",
      permissions: next,
      expectedGeneration: shownAt(row).generation,
    });
  const narrowedAt = await revokeFirst(settings, row, !nothingLeft(next));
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
      shownAt(row),
      { permissions: empty, connectionSeq: row.connectionSeq, narrowedAt },
      (recorded) => {
        op = recorded;
      },
    );
  } catch (error) {
    // 仮の記録を書く前に止まった: この操作の operationId はどこにも渡っていないので、誰も確定できない。
    if (op === undefined) throw new NarrowedOnly(error, row.client, narrowedAt, unwritten(error));
    // 手元の操作で、この操作の結果を確かめる（保存の有無は根拠にしない、M2a）。cancel へ進んだら、その写しを持つ。
    // 仮記録の結果がまだ分からない（provisional）なら、そのメモリの写しを持つ（保存が書けなくても続ける）。
    const held =
      error instanceof CancelPending || error instanceof ProvisionalUnknown ? error.op : op;
    const state = await reapprovalOutcome(settings, held, error);
    if (state === "reapproved") return "reapproved";
    throw new NarrowedOnly(error, row.client, narrowedAt, state, held);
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
  await approveSingle(settings, row.client, (recorded) =>
    approveClient(
      settings,
      row.client,
      "reauthorize",
      next,
      shownAt(row),
      { permissions: shown, connectionSeq: row.connectionSeq },
      recorded,
    ),
  );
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
  if (on) await widenV2(settings, row, shown, withKindV2(shown, kind));
  else await revokeScope(settings, row.client, { signKind: kind });
}

/**
 * 版 2 の DM の読み取り（どの相手とのやりとりも復号できる。暗号化と署名は含まない）。kind のスイッチと同じく、ON は
 * 承認し直し、OFF は 1 項目の取り消し。ON の前の警告と確かめは、ページが出す。
 */
export async function setDecryptAll(
  settings: ClientSettings,
  row: Row,
  on: boolean,
): Promise<void> {
  const shown = row.permissionsV2;
  if (shown === undefined) throw new ApiFailure("invalid_request");
  if (on) await widenV2(settings, row, shown, withDecryptAll(shown));
  else await revokeScope(settings, row.client, { decryptAll: true });
}

function widenV2(
  settings: ClientSettings,
  row: Row,
  shown: PermissionsV2,
  next: PermissionsV2,
): Promise<void> {
  return approveSingle(settings, row.client, (recorded) =>
    approveClient(
      settings,
      row.client,
      "reauthorize",
      next,
      shownAt(row),
      { permissions: shown, connectionSeq: row.connectionSeq },
      recorded,
    ),
  );
}

/** 版 2: 一つの許可（署名の kind、メソッドと相手の組、または DM の読み取り）だけを取り消す。狭める変更なので先にログに書く。 */
export async function revokeScope(
  settings: ClientSettings,
  client: string,
  scope: { signKind: number } | { method: CryptoMethod; peer: string } | { decryptAll: true },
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
 * 同じ端点の範囲（重複して保存されたものも）を除いた集合へ `narrowTo` で狭める。暗号・DM の読み取りの許可、個別の kind、ほかの範囲は残す。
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
