import type { DeviceList, ServerInfo } from "@rime/api-types";
import { devices } from "../account/index.ts";
import { ACCOUNT_CHANNEL, parseAccountMessage } from "./confirm-contract.ts";
import { boot, type Account, type Boot } from "./account-flow.ts";
import { describeError } from "./messages.ts";
import { syncMembership } from "./membership.ts";
import { enablePush, startPush, type PushStatus } from "./push.ts";
import { apiFor, runtime, type Runtime } from "./runtime.ts";

export type Phase = "loading" | "failed" | Exclude<Boot["kind"], "ready"> | "ready";

/** 画面が共有する状態。重い部品は lib/ の呼び出しだけで、画面はここを読む。 */
class AppState {
  phase = $state<Phase>("loading");
  failure = $state("");
  info = $state.raw<ServerInfo>();
  account = $state.raw<Account>();
  list = $state.raw<DeviceList>();
  boot = $state.raw<Boot>();
  /** persist() の結果。まだ分からなければ null。 */
  persistent = $state<boolean | null>(null);
  push = $state<PushStatus>();
  rt: Runtime | undefined;
  private channel: BroadcastChannel | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;

  private started = false;

  /** 最初の一度だけ起動する（画面の移動で何度呼ばれてもよい）。 */
  async init(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      const rt = await runtime(() => {
        this.failure = "ほかの Rime のタブを閉じてから、もう一度開いてください。";
      });
      this.rt = rt;
      const info = await apiFor(rt)
        .server()
        .catch(() => null);
      this.info = info ?? undefined;
      const result = await boot(rt);
      this.boot = result;
      if (result.kind === "ready") {
        this.account = result.account;
        this.list = result.list;
        this.phase = "ready";
        this.persistent = await persisted();
        this.watch();
        if (info !== null) this.push = await startPush(result.account, info);
      } else {
        this.phase = result.kind;
      }
    } catch (error) {
      this.failure =
        error instanceof Error && error.message === "missing_wasm"
          ? "このビルドには rime-wasm が含まれていません。`just build-wasm` の後に作り直してください。"
          : describeError(error);
      this.phase = "failed";
    }
  }

  /** 端末一覧を取り直す。 */
  async refresh(): Promise<void> {
    const account = this.account;
    if (account === undefined) return;
    try {
      this.list = await devices(account.api);
    } catch (error) {
      this.failure = describeError(error);
    }
  }

  /** 登録・追加が終わった端末を ready にする。 */
  async adopt(account: Account, persistent: boolean, publish = false): Promise<void> {
    // 新しいアカウントの最初の鍵世代。失敗しても画面は使え、後で端末の追加などのときにやり直す。
    await account.api.server().catch(() => null);
    if (publish) await syncMembership(account).catch(() => null);
    this.account = account;
    this.persistent = persistent;
    this.list = await devices(account.api);
    this.phase = "ready";
    this.watch();
    if (this.info !== undefined) this.push = await startPush(account, this.info);
  }

  async turnOnPush(): Promise<void> {
    if (this.account === undefined || this.info === undefined) return;
    try {
      this.push = await enablePush(this.account, this.info);
    } catch (error) {
      this.failure = describeError(error);
    }
  }

  /** SW の知らせ・前面に戻ったとき・30 秒おきに取り直す。 */
  private watch(): void {
    if (this.channel !== undefined) return;
    this.channel = new BroadcastChannel(ACCOUNT_CHANNEL);
    this.channel.addEventListener("message", (event: MessageEvent<unknown>) => {
      if (parseAccountMessage(event.data) !== null) void this.refresh();
    });
    this.timer = setInterval(() => {
      if (document.visibilityState === "visible") void this.refresh();
    }, 30_000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void this.refresh();
    });
  }

  close(): void {
    this.channel?.close();
    clearInterval(this.timer);
  }
}

/** 保存データの保護が有効か。分からなければ null。 */
async function persisted(): Promise<boolean | null> {
  try {
    return await navigator.storage.persisted();
  } catch {
    return null;
  }
}

export const app = new AppState();
