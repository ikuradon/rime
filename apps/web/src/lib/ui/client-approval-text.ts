import type { CancelReason } from "./client-pending.ts";
import { RevokeUnsettled } from "./client-permissions.ts";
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
} from "./client-reapproval.ts";

/*
 * 設定からの承認の、この操作について画面が言えること（設計 5.1.1 の表、L73）。許可の今の効力は言わず、一覧
 * （検証済みのスナップショット）の値で示す。「止まった」は R1 の証拠があるときだけ。
 */

/** 版 1 の添え書き（block・取り消しの確定と「止まった」に添える。版 2 では出さない）。起きうることだけを言う。 */
export const LEGACY_IN_FLIGHT = "取り消しの前に許可した処理が、すぐ後に終わることがあります。";

export const STOPPED = "この操作は止まりました（この操作で許可は付与されません）。";

export const UNKNOWN_OUTCOME =
  "この操作の結果を確かめられません。今の許可は一覧で確かめてください。";

/** この読み手の知らない新しい版の写し（新しい版のページが保存した。始めたのは、この版のページかもしれない）。 */
export const NEWER_COPY =
  "これは、新しい版のページが保存した操作です。新しい版のページで続けてください。";

export const RESIDUE =
  "この端末に古い操作が残っているかもしれません。閉じると取り消しを引き継げません。";

export const STORAGE_UNREADABLE =
  "この端末の保存を読めないため、中断していた承認を確かめられません。取り消しの途中の操作だけを続けます。";

export const BASIS_STALE =
  "表示している一覧が古いため、操作を始めませんでした。一覧を更新してから、もう一度操作してください。";

const UNSETTLED = "取り消しが確定したか、まだ確認できていません。";

/** 仮記録の追記の結果が分からなかったが、sentHead の厳密な後続が別の記録だった（R1 の「P が分からない段階」）。 */
export const NOT_RECORDED = "承認し直しの記録は書かれていません。";

/**
 * 写しが、この端末が確かめた最新のアカウントの復旧に束縛されていない（復旧の前に準備した操作など。L73、
 * docs/i6-log-repair.md の「権限と一回性」）。確かめた事実（続きを送らず・書かずに片付けた）だけを言い、
 * 今の許可は一覧で確かめて、操作をやり直す道を示す。
 */
export const REPAIRED =
  "この操作は、アカウントの復旧の前に準備したか、この端末で確かめた最新の復旧と結び付いていないため、続けずに片付けました（続きの送信や記録はしていません）。今の許可を一覧で確かめ、必要なら、もう一度承認してください。";

/** 2 段の縮小の 1 段目（restrict revoke）の追記の結果が分からない（L-c）。 */
export const REVOKE_UNKNOWN =
  "取り消しが記録されたか、まだ確認できていません。今の許可は一覧で確かめてください。";

/** 1 段目の revoke は、sentHead の厳密な後続に無かった（記録されておらず、もう記録されない）。 */
export const REVOKE_NOT_RECORDED =
  "取り消しは記録されていません（この操作では許可を変えていません）。一覧を確かめてから、もう一度操作してください。";

/** 保存に写しが無いと確かめた操作（このページのメモリの写しだけ）。 */
export const UNSAVED = "この端末に保存できなかったため、ページを閉じると続けられません。";

/** 保存を読めず、写しがあるか分からない操作。 */
export const SAVE_UNKNOWN =
  "この端末の保存を確かめられないため、ページを閉じると続けられないことがあります。";

/** 保存に写しがあると確かめた単段の操作（保存からの再開＝「一覧を更新する」で続く。PR-3）。 */
export const SAVED = "この端末に保存したので、ページを閉じても「一覧を更新する」で続けられます。";

/**
 * 後続を、この端末のログで確かめられないまま残った provisional の写し（PR-3）。片付けは写しを消すだけで、ログに書かない。
 */
export const STUCK =
  "この端末のログでは、この操作の記録をこれ以上確かめられないかもしれません。片付けても、許可は変わりません。";

/**
 * 片付けを見送った（Web Lock の下の読み直しで、片付けてよいと確かめられなかった）。写しはそのまま。片付けの操作は、
 * 承認・取り消しを進めない（続けるのは、その通知の続ける操作。差し戻し 1）。
 */
export const DISCARD_KEPT =
  "この操作の記録は片付けませんでした（片付けてよいと、この端末で確かめられませんでした）。許可は変えていません。";

/**
 * 保存の状況の文（保存したと確かめたときは無し）。保存の状況だけを言い、続けるボタンの名前は言わない（ボタンは
 * 操作ごとの通知に、その通知の名前で出す）。
 */
export function savedNote(saved: boolean | undefined): string {
  if (saved === true) return "";
  return saved === false ? UNSAVED : SAVE_UNKNOWN;
}

/**
 * 仮記録の追記の結果が、まだ分からない（provisional）。保存したと確かめたときだけ、一覧の更新で続けると言う。
 * 保存していない・分からないときは、そう言い、閉じると続けられない（ことがある）ことを言う（今続ける手段は、操作ごとの
 * 通知のボタン）。
 */
function provisionalText(saved: boolean | undefined): string {
  const head = "この操作は、まだ確定していません（承認の記録を確かめられません）。";
  return saved === true ? `${head}「一覧を更新する」で続けます。` : `${head}${savedNote(saved)}`;
}

const CANCEL_TEXT: Record<CancelReason, string> = {
  conflict: `この開始の要求は受け付けられませんでした。${UNSETTLED}`,
  expired: `期限を過ぎたので、この承認し直しは続けません。${UNSETTLED}`,
  changed: `画面に出したときから許可や接続が変わったので、この承認し直しは続けません。${UNSETTLED}`,
  device: `別の端末の鍵で始めた操作なので、この承認し直しは続けません。${UNSETTLED}`,
};

/** cancel の段階の文（取り消しの確定は未確認）。 */
export function cancelText(reason: CancelReason): string {
  return CANCEL_TEXT[reason];
}

/**
 * 単段の操作（kind の ON・block の解除・広げる編集）の失敗のうち、この流れが決める文。ほかの失敗は undefined
 * （呼び出し元が従来どおり出す）。cancel の段階で、一覧の更新（保存からの再開）で取り消しを続けると言うのは、保存に
 * cancel の写しがあると確かめたときだけ（PR-3。画面は、続けられる単段の操作を操作ごとの通知で出す）。
 */
export function approvalFailureText(cause: unknown, legacy: boolean): string | undefined {
  if (cause instanceof CancelPending)
    return `${cancelText(cause.reason)}${
      cause.residue
        ? RESIDUE
        : cause.saved === true
          ? "「一覧を更新する」で取り消しを続けます。"
          : savedNote(cause.saved)
    }`;
  if (cause instanceof ApprovalStopped) return legacy ? `${STOPPED}${LEGACY_IN_FLIGHT}` : STOPPED;
  if (cause instanceof ApprovalUnconfirmed) return UNKNOWN_OUTCOME;
  if (cause instanceof ProvisionalUnknown) return provisionalText(cause.saved);
  if (cause instanceof ApprovalNotRecorded) return NOT_RECORDED;
  if (cause instanceof RevokeUnsettled)
    return cause.recorded === false ? REVOKE_NOT_RECORDED : REVOKE_UNKNOWN;
  if (cause instanceof ApprovalNewer) return NEWER_COPY;
  if (cause instanceof ApprovalRepaired) return REPAIRED;
  if (cause instanceof ApprovalBasisStale) return BASIS_STALE;
  if (cause instanceof ApprovalUnverified)
    return "前の版のページで始めた承認を、この端末の記録で確かめられませんでした。まだ確定していません。";
  return undefined;
}
