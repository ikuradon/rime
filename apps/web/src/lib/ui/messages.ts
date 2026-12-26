// oxlint-disable import/max-dependencies -- one text for each typed failure of the modules below
import { ApiFailure, type ClientErrorCode } from "../api/index.ts";
import { protocolMismatchMessage, SyncRulesMismatch } from "../api/error.ts";
import { permissionLogUpdateMessage, updateRequired } from "../sync/wire.ts";
import { RegistrationUnverified } from "./registration-unverified.ts";
import { QrChecking } from "../account/qr-cleanup.ts";
import {
  REPAIR_ANCHOR_MISSING,
  REPAIR_MOVED_DURING_ADD,
  RepairAnchorMissing,
  RepairMovedDuringAdd,
} from "../account/offer-anchor.ts";
import { PermissionLogStopped, PermissionsTooLarge } from "../sync/failure.ts";
import { BunkerClockMismatch } from "../signer/bunker-clock.ts";
import { unverifiedLogBasis, unverifiedLogBasisMessage } from "../sync/log-basis.ts";
import { REPAIR_REREGISTER } from "./repair-text.ts";
import { openedAgainInVain } from "./opened-again.ts";
import { isStorageStalled } from "../storage/index.ts";
import { NOT_STARTED_TEXT, NotStarted } from "./not-started.ts";
import { KIT_STORAGE_LOST, storageLost } from "./storage-lost.ts";
import { READ_STALLED_NOTICE } from "./storage-stall.ts";

const registrationStopped = "保存した登録を確認できないため、処理を停止しました。";

const texts: Partial<Record<ClientErrorCode, string>> = {
  bad_request: "サーバーが要求を受け付けませんでした。内容を確かめてやり直してください。",
  unauthorized: "この端末の認証に失敗しました。時計のずれか、端末が失効している可能性があります。",
  forbidden: "この操作は許されていません。端末が失効しているか、権限がありません。",
  not_found: "対象が見つかりません。期限が切れたか、すでに片付いています。",
  conflict: "ほかの操作と重なりました。一覧を更新して、もう一度試してください。",
  registration_closed: "このサーバーは新しいアカウントの登録を受け付けていません。",
  invite_invalid: "招待コードが正しくないか、すでに使われたか、期限が切れています。",
  enrollment_closed: "登録の期限が切れたか、取り消されました。最初からやり直してください。",
  key_in_use: "この鍵はすでに別のアカウントで使われています。",
  check_failed: "保存の確認に失敗しました。このブラウザに保存できているか確かめてください。",
  lease_lost: "処理の権利を失いました。もう一度開いてください。",
  job_closed: "この要求はすでに終了しています。",
  rate_limited: "短い間に操作が多すぎます。しばらくしてからやり直してください。",
  unavailable: "サーバーに接続できません。接続を確認して、もう一度試してください。",
  network: "サーバーに接続できません。接続を確認して、もう一度試してください。",
  internal: "サーバーで問題が起きました。しばらくしてからやり直してください。",
  invalid_response: "サーバーの応答を確認できませんでした。時間をおいてやり直してください。",
  protocol_mismatch: protocolMismatchMessage,
  invalid_request: "入力の形式が正しくありません。",
  body_too_large: "送る内容が大きすぎます。",
  signing_failed: "要求の署名に失敗しました。",
  storage_failed: "このブラウザにデータを保存、または読み出せませんでした。",
};

/**
 * 開いたままの古い画面で、サーバの同期の規則が違うと確かめたとき（t533）。API の版の不一致（`protocol_mismatch`）は、
 * サーバだけを古い版へ戻したときにも起きるので、この文にしない。
 */
export const newVersionMessage =
  "Rime が新しくなりました。この画面を読み込み直すか、Rime を終了して開き直すと、更新が終わります。";

/** 開き直した画面でも、規則の違いが残っているとき（t542）。サーバの言う規則は確かめられないので、原因は言い切らない。 */
export const updateUnfinishedMessage =
  "画面を開き直しても、Rime の更新が終わりませんでした。署名と設定の変更は止めたままです。時間をおいてから、もう一度お試しください。続くときは、「診断」の内容をサーバーの管理者に伝えてください。";

/** 利用者に見せる文。秘密や内部の詳細は含めない。 */
export function describeError(error: unknown): string {
  if (error instanceof NotStarted) return NOT_STARTED_TEXT;
  if (error === unverifiedLogBasis) return unverifiedLogBasisMessage;
  if (error instanceof RepairAnchorMissing) return REPAIR_ANCHOR_MISSING;
  if (error instanceof RepairMovedDuringAdd) return REPAIR_MOVED_DURING_ADD;
  if (error instanceof PermissionLogStopped && error.reason === "reregister")
    return REPAIR_REREGISTER;
  if (error instanceof SyncRulesMismatch)
    return openedAgainInVain() ? updateUnfinishedMessage : newVersionMessage;
  if (error instanceof PermissionLogStopped && error.reason !== "protocol_mismatch") {
    const stopped = "アプリの許可を確認できなかったため、署名と設定の変更を止めています。";
    return (
      stopped +
      (error.reason === "update_required"
        ? "アプリを更新して、もう一度お試しください。"
        : "接続を確認して、もう一度お試しください。")
    );
  }
  if (error instanceof QrChecking) {
    return error.reason === "saved"
      ? "前の追加で保存した情報が残っている可能性があります。追加を止めました。時間をおいて、もう一度状態を確認してください。"
      : "前の追加がまだ終わっていません。時間をおいて、もう一度状態を確認してください。";
  }
  if (error === updateRequired) return permissionLogUpdateMessage;
  if (error instanceof PermissionsTooLarge)
    return "このアプリへの許可が多すぎて、一つの記録に収まらないため、保存しませんでした。今の許可は変わっていません。「今後自動」にした個別の許可のうち、いらないものをいくつか取り消してから、もう一度お試しください。";
  if (error instanceof BunkerClockMismatch)
    return "この端末の時計とサーバーの時刻が合わないため、使える bunker URI を作れません。端末の時計を自動設定にして、もう一度お試しください。";
  if (error instanceof RegistrationUnverified) return registrationStopped;
  if (error instanceof ApiFailure) {
    return texts[error.code] ?? "予期しない問題が起きました。";
  }
  // 型の名前だけを添える（内容には秘密が混ざりうるので出さない）。
  const kind = error instanceof Error ? `（${error.name}）` : "";
  return `予期しない問題が起きました${kind}。もう一度試してください。`;
}

/** キットの権限ログの公開の待ちが失敗したときの文。保存領域の喪失は、公開できたかを言い切らない別の文にする。 */
export function describeKitFailure(error: unknown): string {
  if (storageLost(error) !== undefined) return KIT_STORAGE_LOST;
  if (isStorageStalled(error)) return READ_STALLED_NOTICE;
  return `キットの権限ログを公開できませんでした。${describeError(error)}`;
}

export function failureCode(error: unknown): ClientErrorCode | undefined {
  return error instanceof ApiFailure ? error.code : undefined;
}
