/**
 * 端末のページのシート（docs/ui-sheets.md 1 章・4.2 の端末の行、6.1 の UI-S4）の、処理の入口と、長い操作の途中で
 * 閉じるときの文。
 *
 * 処理（端末の追加・照合・失効・復旧キット）は今の端末のページと同じ関数を呼ぶ。置き場所と表示だけを変える。
 * 試験用のビルドだけ、本物の入口の試験のために、サーバと rime-wasm の代わりの処理に替えられる（S3 の
 * `useHarnessConnectEnv` と同じ形）。
 */
import type { DeviceInfo } from "@rime/api-types";
import {
  cancelRevocation,
  cancelTransfer,
  devices,
  pairingInvite,
  revokeDevice,
  transfers,
} from "../account/index.ts";
import { ApiFailure } from "../api/index.ts";
import { probeMainDatabase, type Connection } from "../storage/index.ts";
import type { Account } from "./account-flow.ts";
import { addDevice } from "./device-flow.ts";
import { deviceFacts } from "./devices.ts";
import { offerSas } from "./sas-flow.ts";
import type { SheetGuard, SheetQuestion } from "./sheet/controller.svelte.ts";

declare const RIME_UI_HARNESS: boolean;

/** 端末のページが呼ぶ処理。ふだんは今のページと同じ関数。 */
export interface DeviceEnv {
  addDevice: typeof addDevice;
  offerSas: typeof offerSas;
  revokeDevice: typeof revokeDevice;
  cancelRevocation: typeof cancelRevocation;
  cancelTransfer: typeof cancelTransfer;
  transfers: typeof transfers;
  pairingInvite: typeof pairingInvite;
  /** B1（t478）: 追加を始める前の、メインのデータベースが書き込みに答えるかの確かめ（`mainDatabaseAnswers`）。 */
  databaseAnswers: (account: Account) => Promise<boolean>;
  /** 照合済みで閉じた試行の読み直し（docs/ui-s5-plan.md 2.5。副作用の無い取得）。 */
  devices: typeof devices;
}

// 呼ぶときに読む（試験の差し替え〔vi.mock〕も、そのまま効く）。
const pageEnv: DeviceEnv = {
  addDevice: (...args) => addDevice(...args),
  offerSas: (...args) => offerSas(...args),
  revokeDevice: (...args) => revokeDevice(...args),
  cancelRevocation: (...args) => cancelRevocation(...args),
  cancelTransfer: (...args) => cancelTransfer(...args),
  transfers: (...args) => transfers(...args),
  pairingInvite: (...args) => pairingInvite(...args),
  databaseAnswers: (account) => mainDatabaseAnswers(account.rt.db),
  devices: (...args) => devices(...args),
};

let harnessEnv: DeviceEnv | undefined;

/** 試験用のビルドだけ: 本物の入口の試験で、サーバと rime-wasm の代わりの処理を使う（docs/ui-sheets.md 6.3）。 */
export function useHarnessDeviceEnv(env: DeviceEnv | undefined): void {
  if (RIME_UI_HARNESS) harnessEnv = env;
}

export function deviceEnv(): DeviceEnv {
  return (RIME_UI_HARNESS ? harnessEnv : undefined) ?? pageEnv;
}

/** 端末の詳細のシートの `d=`（端末鍵の 16 進の先頭 16 桁。3.1）。 */
export const DEVICE_PARAM = /^[0-9a-f]{16}$/u;

export function devicePrefix(device: DeviceInfo): string {
  return device.device_key.slice(0, 16);
}

/** QR・貼り付けの準備中（`qrStarting`）。閉じれば止まる（L99: 「中止しますか？」）。 */
export const ADD_STARTING_GUARD: SheetGuard = {
  stage: "add-starting",
  reason: "追加の準備中は、下に引いても外を押しても閉じません。",
  closeLabel: "中止",
  title: "追加の準備を中止しますか？",
  body: "中止すると、この端末は追加の準備をやめます。やり直すときは、新しい端末で招待コードを作ってください。",
  stay: "追加の準備を続ける",
  leave: "中止して閉じる",
};

/** QR・貼り付けの完了待ち（`qrJob`）。閉じても待機はページで続く（「閉じますか？」）。 */
export const ADD_WAITING_GUARD: SheetGuard = {
  stage: "add-waiting",
  reason: "新しい端末の完了を待っている間は、下に引いても外を押しても閉じません。",
  closeLabel: "閉じる…",
  title: "閉じますか？",
  body: "閉じても、この画面（端末）を開いている間は、新しい端末の完了を待ち続けます。結果は一覧に出ます。待つのをやめるときは「追加をやめる」を押してください。別の画面へ移ると、この端末は待つのをやめます。",
  stay: "シートに戻る",
  leave: "閉じる",
};

/**
 * B1（t478）: 追加を始める前に、この端末のメインのデータベースが書き込みに答えるかを確かめる（`probeMainDatabase`。
 * 判断の画面と同じ約 2 秒の上限）。答えなければ追加は何も始めず、`READ_STALLED_NOTICE` を出す。
 */
export async function mainDatabaseAnswers(db: Connection): Promise<boolean> {
  return (await probeMainDatabase(db)).result !== "timeout";
}

/** 追加の準備（`addDevice` の非同期）を、画面が待つ上限（t478）。越えても処理は止めない。 */
export const ADD_PREPARING_WATCHDOG_MS = 60_000;

/**
 * 準備が上限を越えても終わらないときの文。確かめられていることだけを言う: 準備が終わっていないこと、登録が始まったか
 * はまだ確認できていないこと。失敗とも、何も保存していないとも言わない（遅れて終わることがある）。
 */
export const ADD_PREPARING_UNCONFIRMED_NOTICE =
  "追加の準備が終わっていません。登録が始まったかは、まだ確認できていません。アプリを終了して開き直し、端末の一覧を確かめてください。";

/** 復旧キットの登録の準備（`addDevice` の非同期）。中止の手段は無い（「閉じますか？」）。 */
export const KIT_PREPARING_GUARD: SheetGuard = {
  stage: "kit-preparing",
  reason: "キットの登録の準備中は、下に引いても外を押しても閉じません。",
  closeLabel: "閉じる…",
  title: "閉じますか？",
  body: "閉じても、この画面（端末）を開いている間は、キットの登録の準備を続けます。結果はこの画面の一覧の上に出ます。約 1 分たっても終わらないときは、終わっていないことを一覧の上に出します。",
  stay: "シートに戻る",
  leave: "閉じる",
};

/** 復旧キットの登録と公開の待ちの文。作成中であることと、次にすること。 */
export const KIT_WAITING_NOTICE =
  "復旧キットを作成中です。数分以内に、キットのページでファイルを保存して読み戻してください。登録が済むと権限ログを公開します。このページを閉じた場合は、開き直すと公開を再開します。";

/** キットが一覧で有効になり、権限ログの公開だけを待つ間の文（利用者がキットのページですることはもう無い）。 */
export const KIT_REGISTERED_NOTICE =
  "復旧キットを登録しました。権限ログの公開を待っています。このページを閉じた場合は、開き直すと公開を再開します。";

/** キットが有効で、公開も済んだ文。次の操作は求めない。 */
export const KIT_ACTIVE_NOTICE =
  "復旧キットが有効になりました。保存したファイルは安全な場所に保管してください。";

/** 作成中の、続きとやり直し方（待ちの文の下に添える）。 */
export const KIT_LOST_NOTE =
  "ファイルを読み戻したら、この画面に戻ってください。戻ると登録を仕上げます。キットのページを閉じた・なくなったときは「このキットをやめる」を押すと、新しいコードですぐにやり直せます。";

/** この画面が待っていない（再読み込みの後や、別の端末で始めた）作成中のキットの、一覧の行の文。 */
export const KIT_ROW_NOTE =
  "作成中です。キットのページが開いていれば、そのまま続けられます。もう無いときは、新しいコードで追加し直してください。終わらないまま 15 分ほど過ぎると、時間切れになります。";

/** やめた文。途中で保存したファイルは、登録が閉じたので使えない。 */
export const KIT_GIVEN_UP_NOTICE =
  "このキットの作成をやめました。途中で保存したファイルは使えないので、削除してください。作り直すときは、キットのページで新しいコードを作って、ここに追加してください。";

/** やめる前にキットが有効になっていた。何も取り消していない。 */
export const KIT_TOO_LATE_NOTICE =
  "やめる前に、このキットの登録が済みました。このキットは有効で、取り消していません。前の復旧キットがあれば、72 時間後に失効します。今あるキットは、下の一覧で確かめてください。";

/** やめる操作の答えが無い。もう一度押しても、同じ試みだけを終える。 */
export const KIT_GIVE_UP_UNCONFIRMED =
  "このキットをやめられたか、確かめられませんでした。通信を確かめて、もう一度「このキットをやめる」を押してください。";

/** 登録が閉じた（時間切れ、サーバの再起動、別の画面でやめた）。 */
export const KIT_ENDED_NOTICE =
  "このキットの登録は、終わらないまま閉じました。途中で保存したファイルは使えません。キットのページで新しいコードを作って、追加し直してください。";

/** やめる確かめの窓。`stage` はそのキットの鍵で、別のキットや有効になったキットには実行しない。 */
export function giveUpQuestion(key: string): SheetQuestion {
  return {
    stage: `kit-give-up:${key}`,
    title: "このキットをやめますか？",
    body: "作成中のこのキットだけをやめます。今ある復旧キットと端末は変わりません。途中で保存したファイルは使えなくなります。",
    stay: "作成を続ける",
    leave: "このキットをやめる",
    changed: "このキットの状態が変わりました。今の状態を確かめてください。",
  };
}

/** 復旧キットの登録と公開の待ち（`settleKit` が走っている間）。公開はページで続く（「閉じますか？」）。 */
export const KIT_PUBLISHING_GUARD: SheetGuard = {
  stage: "kit-publishing",
  reason: "キットの公開を待っている間は、下に引いても外を押しても閉じません。",
  closeLabel: "閉じる…",
  title: "閉じますか？",
  body: "閉じても、この画面を開いている間は、登録と公開の待ちを続けます。今の状態と次にすることは、一覧の上に出ます。",
  stay: "シートに戻る",
  leave: "閉じる",
  // 待っている間も「このキットをやめる」の確かめを開ける。
  allowAsk: true,
};

/** D1 の照合の試行の段階（docs/ui-s5-plan.md 2.1）。前にしか進まない。 */
export type SasStage =
  | "preparing"
  | "waiting"
  | "comparing"
  | "waiting-mac"
  | "verified"
  | "completing"
  | "ending"
  | "ended";

/** 照合の前（閉じれば止まる）。「照合を中止しますか？」（L99）。 */
const SAS_BEFORE = {
  reason: "照合中は、下に引いても外を押しても閉じません。",
  closeLabel: "中止",
  title: "照合を中止しますか？",
  stay: "照合を続ける",
  leave: "中止して閉じる",
} as const;

/** 確かめの窓の本文（docs/ui-sheets.md 4.3 の表）。準備中だけ照合コードの一文を含む。 */
export const SAS_STOP_BODY = {
  preparing:
    "中止すると、この照合は続けられません。この端末からは追加を進めません。入力した照合コードは、もう使えないことがあります。追加し直すときは、新しい照合コードから始めます。",
  comparing:
    "中止すると、この照合は続けられません。この端末からは追加を進めません。追加し直すときは、新しい照合コードから始めます。",
} as const;

/**
 * 照合済み（`verified`・完了待ち）。進行中の操作なので、閉じる手段を出さない（`lock`。docs/ui-sheets.md 4.1）。出口は
 * 「中止する」だけで、シートは止めた後も閉じない（止めたことが確かめられるまで、または上限を越えるまで）。
 */
const SAS_VERIFIED = {
  reason: "追加を進めている間は、閉じられません。止めるときは「中止する」を押してください。",
  closeLabel: "",
  title: "追加を中止しますか？",
  body: "照合は済み、この端末で追加を進めています。中止すると、この端末は追加の手順と完了の待機をやめます。ここまでに送った分で追加が済むことがあります。追加が済んだかは、止めたあと一覧を読み直して確かめます。",
  stay: "追加を続ける",
  leave: "中止する",
  lock: true,
} as const;

/** 中止を受け付けた後（止めたことが確かめられるまで）の理由の一行。 */
const SAS_STOPPING_REASON = "追加の手順を止めています。終わるまで閉じられません。";

/**
 * D1 の照合の試行から作るガード（docs/ui-s5-plan.md 2.2・2.3）。段階の鍵は試行の id と段階なので、確かめの窓の間に
 * 段階が進む・試行が終わる・別の試行になると、制御が実行せずに選び直させる（4.3 の契約 2）。`ending`・`ended`
 * （照合前の失敗の終端の後・`run` の後）はガードなし。
 */
export function sasGuard(
  attempt:
    | {
        id: string;
        stage: SasStage;
        stop: () => void;
        /** 照合済みで中止を受け付けた（`run` はまだ返っていない）。 */
        stopping?: boolean;
        /** 中止の上限を越えても `run` が返らない（出口を出す）。 */
        stopOverdue?: boolean;
      }
    | undefined,
): SheetGuard | null {
  if (attempt === undefined) return null;
  const { id, stage } = attempt;
  const common = {
    stage: `sas:${id}:${stage}`,
    protectLeave: true,
    stop: () => {
      attempt.stop();
    },
  };
  if (stage === "ending" || stage === "ended") return null;
  if (stage === "verified" || stage === "completing") {
    // 中止の上限を越えたら閉じない決まりを外す（出口。docs/ui-sheets.md 4.1）。閉じたあとは精算の文が引き継ぐ。
    if (attempt.stopOverdue === true) return null;
    const stopping = attempt.stopping === true;
    return {
      ...common,
      ...SAS_VERIFIED,
      stage: stopping ? `${common.stage}:stopping` : common.stage,
      ...(stopping && { reason: SAS_STOPPING_REASON }),
    };
  }
  return {
    ...common,
    ...SAS_BEFORE,
    body: stage === "preparing" ? SAS_STOP_BODY.preparing : SAS_STOP_BODY.comparing,
  };
}

/** 端末の詳細の失効・失効の取り消しの送信中（4.2: 確かめの窓を出さず、五つの手段のどれでも閉じない）。 */
export const DEVICE_SENDING_GUARD: SheetGuard = {
  stage: "device-sending",
  reason: "送っています…",
  closeLabel: "",
  title: "",
  body: "",
  stay: "",
  leave: "",
  hold: true,
};

/** 失効の確かめの文。同じ名前の端末を取り違えないよう、種類・追加の日時・鍵の先頭も言う（1 章）。 */
export function revokeText(device: DeviceInfo, self: string | undefined): string {
  if (device.device_key === self)
    return `この端末自身（「${device.name}」・${deviceFacts(device)}）を失効します。このブラウザでは署名できなくなります。よろしいですか？`;
  const target = `「${device.name}」（${deviceFacts(device)}）`;
  if (device.kind === "recovery_kit")
    return `${target}を失効します。72 時間の猶予のあとに効きます。よろしいですか？`;
  return `${target}を失効します。すぐ署名できなくなります。よろしいですか？`;
}

/** 失効の確かめの窓の文が属する対象と段階。窓を出している間に変わったら、選び直してもらう。 */
export function revokeStage(device: DeviceInfo, self: string | undefined): string {
  return JSON.stringify([device.device_key, device.state, revokeText(device, self)]);
}

/** 失効の確かめの窓（シートの上。`window.confirm` の置き換え）。 */
export function revokeQuestion(device: DeviceInfo, self: string | undefined): SheetQuestion {
  return {
    stage: revokeStage(device, self),
    title: "失効しますか？",
    body: revokeText(device, self),
    stay: "やめる",
    leave: "失効する",
  };
}

/**
 * 失効・失効の取り消しの失敗のうち、成否が確定したもの（`SendGate` の `definite`。再レビュー t279-2 の F1d）。サーバが
 * 誤りの答えを返した（受け付けずに答えた）か、送る前に失敗したものだけ。通信の失敗（`network`）・応答を読めない
 * （`invalid_response`）・`unavailable`・`internal`・そのほかの例外は、応答が分からない（印を残し、一覧で照合する）。
 */
export function definiteFailure(cause: unknown): boolean {
  return (
    cause instanceof ApiFailure &&
    cause.code !== "network" &&
    cause.code !== "invalid_response" &&
    cause.code !== "unavailable" &&
    cause.code !== "internal"
  );
}
