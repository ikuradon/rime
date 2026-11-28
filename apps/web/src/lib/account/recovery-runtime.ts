import { standaloneWriter, type DbSource, type Writer } from "../storage/index.ts";
import type { KitWasm } from "./recovery-kit.ts";
import { ApiFailure } from "../api/index.ts";
import type { ClientErrorCode } from "../api/error.ts";
import { StaleRecoveryHead } from "../sync/recovery-capsule.ts";
import { permissionLogUpdateMessage, updateRequired } from "../sync/wire.ts";
import { RecoveryInProgress } from "./recovery-lock.ts";

declare const RIME_WEB_ORIGIN: string;
declare const RIME_KIT_ORIGIN: string;

/** The recovery kit page and the recovered browser are not pairing trials: they write standalone. */
export function recoveryWriter(db: DbSource): Writer {
  return standaloneWriter(db, "recovery");
}

export const webOrigin = RIME_WEB_ORIGIN;
export const kitOrigin = RIME_KIT_ORIGIN;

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
const recoveryErrors: Partial<Record<ClientErrorCode, string>> = {
  invalid_request: "ファイルの形式、接続先、または A・B の持ち分が一致しません。",
  forbidden: mismatch,
  unauthorized: mismatch,
  enrollment_closed: "端末登録の期限が切れました。キットのページからやり直してください。",
  network: offline,
  unavailable: offline,
  storage_failed: "このブラウザに復旧データを保存できませんでした。",
  conflict: "別の端末登録と競合したか、既存の端末がこのブラウザに保存されています。",
};

export function recoveryError(error: unknown, retiring = false): string {
  if (error === updateRequired) return permissionLogUpdateMessage;
  if (error instanceof StaleRecoveryHead)
    return "復旧中に権限ログが更新されました。復旧キットのページで、同じファイルを選び直して再開してください。";
  if (error instanceof RecoveryInProgress)
    return "別のウィンドウで復旧が進行中です。そのウィンドウで続けるか、閉じてから再試行してください。";
  if (error instanceof Error && error.message === "recovery_lock_unavailable")
    return "このブラウザでは復旧に必要な Web Locks を利用できません。対応ブラウザで開いてください。";
  if (retiring)
    return "復旧が中断されました。キットを選び直すか、使用したキットが失効済みなら WebApp の復旧ページで再開してください。";
  if (error instanceof Error && error.message === "recovery_channel")
    return "相手のウィンドウが閉じたか、接続が中断されました。もう一度お試しください。";
  if (!(error instanceof ApiFailure)) return "復旧データの検証を完了できませんでした。";
  return recoveryErrors[error.code] ?? "サーバーが復旧の要求を受け付けませんでした。";
}
