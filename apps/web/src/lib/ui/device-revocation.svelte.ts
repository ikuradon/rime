/**
 * 端末の失効・失効の取り消しの、確かめと送信（docs/ui-sheets.md 1 章・4.2）。端末のページと、復旧の続き（`/recover`）が
 * 同じものを使う。結果の文の置き場所と、ほかの操作との排他はページが持つ。
 */
import type { DeviceInfo, DeviceList } from "@rime/api-types";
import type { ApiClient } from "../api/index.ts";
import { app } from "./app.svelte.ts";
import { definiteFailure, deviceEnv, revokeQuestion, revokeStage } from "./device-sheets.ts";
import { createSendGate, type SendGate } from "./send-gate.svelte.ts";
import type { SheetController } from "./sheet/controller.svelte.ts";
import { SUBMIT_WATCHDOG_MS, within } from "./storage-stall.ts";

export interface DeviceRevocationOptions {
  sheets: () => SheetController;
  /** 今の一覧にあり、詳細のシートで開いている端末。 */
  selected: () => DeviceInfo | undefined;
  /** 表示中の端末（送信中に一覧から外れても、最後に読めたもの）。 */
  detail: () => DeviceInfo | undefined;
  /** ページの寿命。BFCache から戻ると新しいものに替わる。 */
  life: () => AbortController;
  /** ページのほかの操作が動いている。 */
  busy: () => boolean;
  /** ページの操作として一つだけ動かす。始めに `message` を消し、例外の文を `message` に出す。 */
  run: (action: () => Promise<void>) => Promise<void>;
  message: { error: string; notice: string };
  /** 送信を始める（結果の文をこの端末に結び付ける）。 */
  started?: (device: DeviceInfo) => void;
}

export class DeviceRevocation {
  /** 失効・失効の取り消しの送信中（4.2）。 */
  sending = $state(false);
  /**
   * 失効・失効の取り消しの送信を、同じアカウント・同じ端末でブラウザの中で一回にする（F1）。前の送信の成否が分からない
   * ときは、一覧を読み直すまで送らない。
   */
  readonly gate: SendGate;
  readonly #options: DeviceRevocationOptions;

  constructor(options: DeviceRevocationOptions) {
    this.#options = options;
    this.gate = createSendGate({
      key: () => {
        const account = app.account;
        const target = options.detail()?.device_key;
        return options.life().signal.aborted || account === undefined || target === undefined
          ? undefined
          : `device:${account.accountId}:${target}`;
      },
      reconcile: () => app.refresh(),
      list: () => app.list,
      definite: definiteFailure,
    });
  }

  /** 失効は、シートの上の確かめの窓（今の `window.confirm` の文）で確かめてから送る（1 章）。 */
  ask(device: DeviceInfo): void {
    const { selected, sheets } = this.#options;
    const key = device.device_key;
    const revision = this.gate.revision;
    const self = app.account?.key.publicKey;
    sheets().ask(
      revokeQuestion(device, self),
      () => {
        const current = selected();
        return current?.device_key === key && this.gate.revision === revision
          ? revokeStage(current, app.account?.key.publicKey)
          : null;
      },
      () => {
        const current = selected();
        if (current !== undefined) void this.#revoke(current);
      },
    );
  }

  cancelGrace(device: DeviceInfo): Promise<void> {
    return this.#send(
      device,
      (api) => deviceEnv().cancelRevocation(api, device.device_key),
      () => "キットの失効を取り消しました。",
    );
  }

  #revoke(device: DeviceInfo): Promise<void> {
    return this.#send(
      device,
      (api) => deviceEnv().revokeDevice(api, device.device_key),
      (result) =>
        result.state === "revocation_pending"
          ? `キットを失効する手続きを始めました。${new Date(result.effective_at * 1000).toLocaleString("ja-JP")} に効きます。それまでは取り消せます。`
          : "失効しました。",
    );
  }

  /**
   * 失効・失効の取り消しを送る。同じアカウント・同じ端末の送信は、ブラウザの中で一回だけ（`gate`。別のタブ・
   * 再読み込みの後の文書を含む。レビュー t279 の F1）。結果の文はその端末に結び付ける（F4）。
   */
  async #send<T>(
    device: DeviceInfo,
    action: (api: ApiClient) => Promise<T>,
    notice: (value: T) => string,
  ): Promise<void> {
    const { life: lifetime, busy, message, run, selected, started } = this.#options;
    const account = app.account;
    const life = lifetime();
    const roster: DeviceList | undefined = app.list;
    if (busy() || this.gate.blocked || account === undefined) return;
    const api = account.api.withSignal(life.signal).withRequestTimeout(10_000).interruptOnAbort();
    this.sending = true;
    started?.(device);
    try {
      await run(async () => {
        try {
          const outcome = await this.gate.send(
            () => action(api),
            () =>
              app.account === account &&
              app.list === roster &&
              selected() === device &&
              !life.signal.aborted,
          );
          if (life.signal.aborted) return;
          if (!outcome.sent) {
            if (outcome.reason === "busy")
              message.error = "処理が重なりました。少し待ってから、操作をもう一度選んでください。";
            if (outcome.reason === "unconfirmed")
              message.error = "一覧を確かめてから、操作をもう一度選んでください。";
            return;
          }
          message.notice = notice(outcome.value);
          // 一覧の反映と公開の確認は外側の鍵を放してから行う。
          // 保存が応答しないと終わらないので、待つのは決まった時間まで（次の端末の失効を止めない。読み直しは続く）。
          await within<unknown>(app.refreshDevices(), SUBMIT_WATCHDOG_MS, null);
        } catch (cause) {
          if (life.signal.aborted) return;
          if (!(cause instanceof DOMException) || cause.name !== "TimeoutError") throw cause;
          message.error = "操作の応答が時間内に届きませんでした。一覧で結果を確かめます。";
        }
      });
    } finally {
      this.sending = false;
    }
  }
}
