import type { KitWasm } from "./recovery-kit.ts";
import { ApiFailure, separateApiOrigin } from "../api/index.ts";
import type { ClientErrorCode } from "../api/error.ts";
import { StaleRecoveryHead } from "../sync/recovery-capsule.ts";
import { InvalidLog, permissionLogUpdateMessage, updateRequired } from "../sync/wire.ts";
import { RecoveryInProgress } from "./recovery-lock.ts";
import {
  REPAIR_ANCHOR_MISSING,
  REPAIR_MOVED_DURING_ADD,
  RepairAnchorMissing,
  RepairMovedDuringAdd,
} from "./offer-anchor.ts";
import { RecoveryPeerFailed } from "./recovery-peer-failed.ts";
import { MembershipPublishInterrupted } from "./membership-interrupted.ts";
import { unverifiedLogBasis, unverifiedLogBasisMessage } from "../sync/log-basis.ts";

declare const RIME_WEB_ORIGIN: string;
declare const RIME_KIT_ORIGIN: string;

/** アプリのページの origin。画面を開く・窓の相手を確かめるときに使う。 */
export const webOrigin = RIME_WEB_ORIGIN;
/** キットのページの origin。 */
export const kitOrigin = RIME_KIT_ORIGIN;
/** API の origin。署名・保存の見出し・キットのファイルに使う。分けないビルドではアプリの origin と同じ。 */
export const apiOrigin = separateApiOrigin ?? webOrigin;
export const storageBlockedMessage = "更新を続けるため、このサイトの古いタブを閉じてください。";

const bindings = import.meta.glob("../../../../../crates/rime-wasm/pkg/rime_wasm.js");
let initializing: Promise<KitWasm> | undefined;

export function loadKitWasm(): Promise<KitWasm> {
  initializing ??= initialize().catch((error: unknown) => {
    initializing = undefined;
    throw error;
  });
  return initializing;
}

async function initialize(): Promise<KitWasm> {
  const load = Object.values(bindings)[0];
  if (!load) throw new Error("missing_wasm");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- wasm-pack generated exports
  const wasm = (await load()) as KitWasm & { default(): Promise<unknown> };
  await wasm.default();
  return wasm;
}

const mismatch = "キットと端末一覧が一致しないか、キットが失効しています。";
const offline = "サーバーに接続できません。接続を確認して再試行してください。";
const versionMismatch =
  "アプリとサーバの版が合いません。アプリを更新して、もう一度お試しください。";
const unconfirmedHandoff =
  "復旧の引き継ぎをまだ確認できていません。キットを保管して、もう一度お試しください。";
const recoveryErrors: Partial<Record<ClientErrorCode, string>> = {
  invalid_request: "ファイルの形式、接続先、または A・B の持ち分が一致しません。",
  forbidden: mismatch,
  unauthorized: mismatch,
  enrollment_closed: "端末登録の期限が切れました。キットのページからやり直してください。",
  network: offline,
  storage_failed: "このブラウザに復旧データを保存できませんでした。",
  conflict: "別の端末登録と競合したか、既存の端末がこのブラウザに保存されています。",
};

/**
 * 新しいキットの有効化（サーバの登録）が済んだ後の失敗に、キットのページが続けて出す文。
 * 有効化の前は、保存したファイルを使わず作成をやり直す文のまま（キットのページ）。
 * 前のキットが有効だったかは、ページには分からないので言わない。
 */
export const replacementRegisteredMessage =
  "新しいキットは登録済みです。保存したファイルの確認は終わっていません。このページを開いたまま「復旧済みのブラウザで新しいキットを作成」をもう一度押すと、同じファイルのまま続けられます。確認が終わるまでは、保存したファイルを削除しないでください。";

/**
 * 有効化の後で、相手が権限ログの公開をやり直しの上限まで続けても終えられなかったとき。競合の負けか、新しいキットが
 * 失効した後の確認の失敗かは分からないので、キットの状態については何も言わない。
 */
export const replacementUnconfirmedMessage =
  "新しいキットの権限ログの確認は終わっていません。このページを開いたまま「復旧済みのブラウザで新しいキットを作成」をもう一度押すと、同じファイルのまま続けられます。確認が終わるまでは、保存したファイルを削除しないでください。";

/** 失効の段の後は、キットが既に失効していても受取側の WebApp で再開できる（L118 の N1）。 */
const resumeAfterRetire = "使用したキットが失効済みなら WebApp の復旧ページで再開してください。";

export function recoveryError(error: unknown, retiring = false): string {
  const message = recoveryMessage(error, retiring);
  return retiring && (message === unconfirmedHandoff || message === versionMismatch)
    ? `${message}${resumeAfterRetire}`
    : message;
}

function recoveryMessage(error: unknown, retiring: boolean): string {
  if (error === unverifiedLogBasis) return unverifiedLogBasisMessage;
  if (error === updateRequired) return permissionLogUpdateMessage;
  if (error instanceof RepairAnchorMissing) return REPAIR_ANCHOR_MISSING;
  if (error instanceof RepairMovedDuringAdd) return REPAIR_MOVED_DURING_ADD;
  if (error instanceof StaleRecoveryHead)
    return "復旧中に権限ログが更新されました。復旧キットのページで、同じファイルを選び直して再開してください。";
  if (error instanceof ApiFailure && error.code === "protocol_mismatch") return versionMismatch;
  if (error instanceof InvalidLog || (error instanceof ApiFailure && error.code === "unavailable"))
    return unconfirmedHandoff;
  if (error instanceof RecoveryInProgress)
    return "別のウィンドウで復旧が進行中です。そのウィンドウで続けるか、閉じてから再試行してください。";
  if (error instanceof Error && error.message === "recovery_lock_unavailable")
    return "このブラウザでは復旧に必要な Web Locks を利用できません。対応ブラウザで開いてください。";
  if (retiring) return `復旧が中断されました。キットを選び直すか、${resumeAfterRetire}`;
  if (error instanceof MembershipPublishInterrupted)
    return error.step === "receipt"
      ? `権限ログの公開が中断されました。${resumeAfterRetire}`
      : "権限ログの公開が中断されました。復旧キットのページから、もう一度お試しください。";
  if (error instanceof RecoveryPeerFailed)
    return "相手のウィンドウで処理を完了できませんでした。そちらの表示を確認してください。";
  if (error instanceof Error && error.message === "recovery_channel")
    return "相手のウィンドウが閉じたか、接続が中断されました。もう一度お試しください。";
  if (!(error instanceof ApiFailure)) return "復旧データの検証を完了できませんでした。";
  return recoveryErrors[error.code] ?? "サーバーが復旧の要求を受け付けませんでした。";
}
