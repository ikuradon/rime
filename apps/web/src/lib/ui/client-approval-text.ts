import type { CancelReason } from "./client-pending.ts";
import {
  ApprovalBasisStale,
  ApprovalNewer,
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

export const NEWER_COPY =
  "この操作は新しい版のページで始めたものです。新しい版のページで続けてください。";

export const RESIDUE =
  "この端末に古い操作が残っているかもしれません。閉じると取り消しを引き継げません。";

export const STORAGE_UNREADABLE =
  "この端末の保存を読めないため、中断していた承認を確かめられません。取り消しの途中の操作だけを続けます。";

export const BASIS_STALE =
  "表示している一覧が古いため、操作を始めませんでした。一覧を更新してから、もう一度操作してください。";

const UNSETTLED = "取り消しが確定したか、まだ確認できていません。";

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
 * （呼び出し元が従来どおり出す）。cancel の段階では、続ける手段（一覧の更新で取り消しを続ける）を添える。
 */
export function approvalFailureText(cause: unknown, legacy: boolean): string | undefined {
  if (cause instanceof CancelPending)
    return `${cancelText(cause.reason)}「一覧を更新する」で取り消しを続けます。${cause.residue ? RESIDUE : ""}`;
  if (cause instanceof ApprovalStopped) return legacy ? `${STOPPED}${LEGACY_IN_FLIGHT}` : STOPPED;
  if (cause instanceof ApprovalUnconfirmed || cause instanceof ProvisionalUnknown)
    return UNKNOWN_OUTCOME;
  if (cause instanceof ApprovalNewer) return NEWER_COPY;
  if (cause instanceof ApprovalBasisStale) return BASIS_STALE;
  if (cause instanceof ApprovalUnverified)
    return "前の版のページで始めた承認を、この端末の記録で確かめられませんでした。まだ確定していません。";
  return undefined;
}
