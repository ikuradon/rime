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
  pairingInvite,
  revokeDevice,
  transfers,
} from "../account/index.ts";
import { ApiFailure } from "../api/index.ts";
import { addDevice } from "./device-flow.ts";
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

/** 復旧キットの登録の準備（`addDevice` の非同期）。中止の手段は無い（「閉じますか？」）。 */
export const KIT_PREPARING_GUARD: SheetGuard = {
  stage: "kit-preparing",
  reason: "キットの登録の準備中は、下に引いても外を押しても閉じません。",
  closeLabel: "閉じる…",
  title: "閉じますか？",
  body: "閉じても、この画面（端末）を開いている間は、キットの登録の準備を続けます。結果はこの画面の一覧の上に出ます。",
  stay: "シートに戻る",
  leave: "閉じる",
};

/** 復旧キットの登録と公開の待ちの、今の文（`devices/+page.svelte` の文のまま）。 */
export const KIT_WAITING_NOTICE =
  "キットのページでファイルを保存して読み戻してください。登録が済むと権限ログを公開します。このページを閉じた場合は、開き直すと公開を再開します。";

/** 復旧キットの登録と公開の待ち（`settleKit` が走っている間）。公開はページで続く（「閉じますか？」）。 */
export const KIT_PUBLISHING_GUARD: SheetGuard = {
  stage: "kit-publishing",
  reason: "キットの公開を待っている間は、下に引いても外を押しても閉じません。",
  closeLabel: "閉じる…",
  title: "閉じますか？",
  body: `閉じても、この画面を開いている間は公開を続けます。${KIT_WAITING_NOTICE}`,
  stay: "シートに戻る",
  leave: "閉じる",
};

/**
 * D1 の照合（SAS）の間（UI-S4。S5 の前の形）。今の照合の部品（`SasSession`）は外れると照合を止めるので、照合の
 * 途中はシートを閉じない。止め方は今の照合の画面のボタンのまま（4.3 の確かめの窓と段階ごとの文は S5）。
 */
export const SAS_HOLD_GUARD: SheetGuard = {
  stage: "sas",
  reason:
    "照合の途中は、このシートを閉じません。止めるときは、照合の画面の中止のボタンを押してください。",
  closeLabel: "",
  title: "",
  body: "",
  stay: "",
  leave: "",
  hold: true,
};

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

/** 失効の確かめの文（今の `window.confirm` の文のまま。1 章）。 */
export function revokeText(device: DeviceInfo, self: string | undefined): string {
  if (device.device_key === self)
    return "この端末自身を失効します。このブラウザでは署名できなくなります。よろしいですか？";
  if (device.kind === "recovery_kit")
    return "このキットを失効します。72 時間の猶予のあとに効きます。よろしいですか？";
  return `「${device.name}」を失効します。すぐ署名できなくなります。よろしいですか？`;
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
