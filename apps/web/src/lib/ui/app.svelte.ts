// oxlint-disable eslint/max-lines -- page-level account, membership and diagnostics state
// oxlint-disable import/max-dependencies -- Shared page state coordinates device refresh and revocation.
import { SyncRulesMismatch } from "../api/error.ts";
import type { DeviceList, ServerInfo } from "@rime/api-types";
import {
  checkOwnRevocation,
  confirmRevokedPairs,
  devices,
  unavailableRevocation,
} from "../account/index.ts";
import { storageBlockedMessage } from "../account/recovery-runtime.ts";
import { observeCurrentDevice, probeMainDatabase } from "../storage/index.ts";
import { ACCOUNT_CHANNEL, parseAccountMessage } from "./confirm-contract.ts";
import { boot, type Account, type Boot } from "./account-flow.ts";
import { kitProgress, type KitScope } from "./devices.ts";
import { dropKitNote } from "./kit-note.ts";
import type { KitGiveUp } from "./qr-offer.ts";
import { describeError } from "./messages.ts";
import { syncMembership } from "./membership.ts";
import { forgetRulesMismatch, markRulesMismatch } from "./opened-again.ts";
import { recordStorageLost } from "./storage-lost.ts";
import { READ_STALLED_NOTICE, tellStall, whileAnswering } from "./storage-stall.ts";
import { enablePush, startPush, type PushStatus } from "./push.ts";
import { apiFor, runtime, type Runtime } from "./runtime.ts";
import { ServerStatus } from "./server-status.svelte.ts";
import { ApiFailure } from "../api/error.ts";
import { PermissionLogStopped } from "../sync/failure.ts";
import type { PermissionLogDiagnostic } from "../sync/types.ts";
import { ignore, sleep } from "./time.ts";
import { checkSavedDeviceRevocation } from "./self-revocation.ts";

export type Phase = "loading" | "failed" | Exclude<Boot["kind"], "ready"> | "ready";
export interface KitJob extends KitScope {
  finish: () => Promise<void>;
  /** この試みだけを終える（`addKit`）。`closed` は、試みが終わったとき（端末の片付けの前）に呼ばれる。 */
  giveUp?: (closed?: (outcome: KitGiveUp) => void) => Promise<KitGiveUp>;
}
const DEVICE_REFRESH_TIMEOUT_MS = 12_000;

/** The log's own diagnostic, or a confirmed difference of the sync rules (t533), which the log does not tell apart. */
type PermissionStop = Omit<PermissionLogDiagnostic, "reason"> & {
  readonly reason: PermissionLogDiagnostic["reason"] | "rules_mismatch";
};

async function permissionStop(
  { api, accountId, log }: Account,
  error: unknown,
): Promise<PermissionStop | undefined> {
  try {
    if (error instanceof SyncRulesMismatch) throw error;
    await log.catchUp();
    return log.diagnostic?.();
  } catch (cause) {
    if (!(cause instanceof SyncRulesMismatch)) throw cause;
    const { origin, protocol } = api;
    // サーバの言う規則は確かめられない。ログの異常を示す照合情報は、理由が替わっても画面から消さない（t542）。
    const verifiedHead = log.diagnostic?.()?.verifiedHead;
    return {
      origin,
      accountId,
      protocol,
      reason: "rules_mismatch",
      at: Date.now(),
      ...(verifiedHead !== undefined && { verifiedHead }),
    };
  }
}

/** 画面が共有する状態。重い部品は lib/ の呼び出しだけで、画面はここを読む。 */
export class AppState {
  phase = $state<Phase>("loading");
  private blocked = $state(false);
  private stalled = $state(false);
  /** 起動を待つ間の文。どの画面も、`loading` の間はこれを出す。 */
  readonly loadingMessage = $derived.by(() => {
    if (this.blocked) return storageBlockedMessage;
    return this.stalled ? READ_STALLED_NOTICE : "読み込んでいます…";
  });
  failure = $state("");
  permissionDiagnostic = $state.raw<PermissionStop>();
  permissionFailure = $derived.by(() => {
    const reason = this.permissionDiagnostic?.reason;
    if (reason === undefined) return "";
    return describeError(
      reason === "rules_mismatch" ? new SyncRulesMismatch() : new PermissionLogStopped(reason),
    );
  });
  info = $state.raw<ServerInfo>();
  account = $state.raw<Account>();
  list = $state.raw<DeviceList>();
  publishedMembers = $state.raw<ReadonlySet<string>>();
  /** ほかの端末に追加された端末か（`PermissionNotice.svelte` が保存から確かめる）。確かめるまでは `undefined`。 */
  addedHere = $state<boolean>();
  /** 追加された端末に、まだ許可（最新の鍵世代の封）が届いていない。帯が言うので、ほかの画面は失敗と言わない。 */
  readonly awaitingPermissions = $derived(
    this.addedHere === true && this.permissionDiagnostic?.reason === "no_epoch_keys",
  );
  boot = $state.raw<Boot>();
  /** persist() の結果。まだ分からなければ null。 */
  persistent = $state<boolean | null>(null);
  push = $state<PushStatus>();
  /** 作成中の復旧キット。端末のページを離れても、開き直したときに続きとやめる手段を出せるよう、ここに置く。 */
  kitWait = $state.raw<KitJob>();
  readonly server = new ServerStatus();
  rt: Runtime | undefined;
  private channel: BroadcastChannel | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly page = new AbortController();
  private foregroundCheck: Promise<void> | undefined;
  private watchingForeground = false;

  private started = false;

  /** 最初の一度だけ起動する（画面の移動で何度呼ばれてもよい）。 */
  async init(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      const rt = await runtime(() => {
        this.blocked = true;
      });
      this.rt = rt;
      this.server.start(rt, this.page.signal, () => {
        this.serverRecovered();
      });
      const info = await apiFor(rt)
        .server()
        .catch((error: unknown) => {
          if (error instanceof ApiFailure && error.code === "protocol_mismatch") throw error;
          return null;
        });
      this.info = info ?? undefined;
      const result = await tellStall(boot(rt), (stalled) => {
        this.stalled = stalled;
      });
      this.boot = result;
      this.watchForeground();
      if (result.kind === "ready") {
        this.account = result.account;
        this.list = result.list;
        this.phase = "ready";
        void this.refreshMembership().catch(ignore);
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

  /** サーバーの異常のために起動できなかった画面は、直ったら起動し直す。 */
  private serverRecovered(): void {
    if (this.phase !== "failed") return;
    this.started = false;
    this.phase = "loading";
    this.failure = "";
    void this.init();
  }

  /**
   * 端末一覧を取り直す。`expected`（アカウントの id）を渡すと、応答の `account_id` が違うときは代入せず `undefined`
   * （照合済みで閉じた試行の表示のための取り直し。docs/ui-s5-plan.md 11.2 の S5b）。`live` を渡すと、それが偽に
   * なった（頼んだ試行が失効した）ときは代入しない（UI-S5b 直し 1 の F2。代入の直前に確かめる）。渡さなければ今のまま。
   */
  async refresh(expected?: string, live?: () => boolean): Promise<DeviceList | undefined> {
    const account = this.account;
    if (account === undefined) return undefined;
    const { rt, key, accountId } = account;
    const ref = await observeCurrentDevice(rt.db, rt.origin, {
      key: key.publicKey,
      account: accountId,
    });
    if (ref === undefined || this.account !== account) return undefined;
    try {
      const list = await devices(
        account.api.withSignal(AbortSignal.timeout(DEVICE_REFRESH_TIMEOUT_MS)),
      );
      if (expected !== undefined && list.account_id !== expected) return undefined;
      if (live?.() === false) return undefined;
      await confirmRevokedPairs(rt.wasm, rt.db, ref, list).catch(() => {
        console.warn("Could not save revoked device pairs");
      });
      if (this.account !== account || live?.() === false) return undefined;
      this.list = list;
      return list;
    } catch (error) {
      if (
        unavailableRevocation(error) &&
        (await checkOwnRevocation(
          rt.wasm,
          rt.db,
          account.api.withSignal(AbortSignal.timeout(3000)),
          ref,
        ).catch(() => false)) &&
        this.account === account
      ) {
        this.markRevoked();
        return undefined;
      }
      this.failure = describeError(error);
      return undefined;
    }
  }

  markRevoked(): void {
    this.account = undefined;
    this.list = undefined;
    this.kitWait = undefined;
    dropKitNote();
    this.boot = { kind: "revoked" };
    this.phase = "revoked";
  }

  async refreshMembership(roster?: DeviceList): Promise<ReadonlySet<string> | undefined> {
    const account = this.account;
    if (
      account === undefined ||
      this.list?.devices.some(
        (entry) => entry.device_key === account.key.publicKey && entry.state === "active",
      ) !== true
    )
      return undefined;
    try {
      const members = await syncMembership(account, roster);
      if (this.account !== account) return undefined;
      this.publishedMembers = members;
      this.permissionDiagnostic = undefined;
      forgetRulesMismatch();
      return members;
    } catch (error) {
      const stop = await permissionStop(account, error);
      if (stop?.reason === "rules_mismatch") markRulesMismatch();
      if (this.account === account) this.permissionDiagnostic = stop;
      throw error;
    }
  }

  /** Visiting the roster also resumes publication from the server's live membership. */
  async refreshDevices(periodic = false): Promise<void> {
    const roster = await this.refresh();
    if (!periodic || roster !== undefined)
      await this.refreshMembership(periodic ? roster : undefined);
  }

  /**
   * この画面で始めたキットの登録と公開を待つ。`other` は、同じキットが別の試みの組で登録されている（この試みは
   * 有効にならなかった）。メインのデータベースが答えなくなったら `StorageStalledError` を投げる（job はそのまま）。
   */
  async settleKit(
    job: KitJob,
    signal: AbortSignal,
  ): Promise<"published" | "closed" | "expired" | "ended" | "other"> {
    const account = this.account;
    if (account === undefined) return "closed";
    const deadline = performance.now() + 15 * 60_000;
    const answers = async () => (await probeMainDatabase(account.rt.db)).result !== "timeout";
    try {
      /* oxlint-disable eslint/no-await-in-loop */
      while (performance.now() < deadline) {
        if (signal.aborted || this.account !== account) return "closed";
        const list = await whileAnswering(this.refresh(), answers);
        if (signal.aborted || this.account !== account) return "closed";
        const progress = kitProgress(list, job, account.api.now());
        if (progress === "revoked") break;
        if (progress === "ended" || progress === "other") {
          // 登録のロックを放し、新しいコードを追加できるようにする。
          await job.finish().catch(ignore);
          return progress;
        }
        if (
          progress === "member" &&
          (await whileAnswering(this.refreshMembership(), answers))?.has(job.key) === true
        ) {
          await job.finish().catch(ignore);
          return "published";
        }
        await sleep(1500, signal);
      }
    } catch (error) {
      // 保存領域との接続を失ったときは、公開できたか分からない。結果にはせず、記録だけ残して投げ直す（job はそのまま）。
      recordStorageLost(account.rt.db, error);
      throw error;
    }
    /* oxlint-enable eslint/no-await-in-loop */
    if (signal.aborted) return "closed";
    await job.finish().catch(ignore);
    return "expired";
  }

  /** 登録・追加が終わった端末を ready にする。 */
  async adopt(account: Account, persistent: boolean, publish = false): Promise<void> {
    // 新しいアカウントの最初の鍵世代。失敗しても画面は使え、後で端末の追加などのときにやり直す。
    await account.api.server().catch(() => null);
    this.publishedMembers = publish
      ? ((await syncMembership(account).catch(() => null)) ?? undefined)
      : undefined;
    this.account = account;
    this.kitWait = undefined;
    dropKitNote();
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
    this.watchForeground();
    if (this.channel !== undefined) return;
    this.channel = new BroadcastChannel(ACCOUNT_CHANNEL);
    this.channel.addEventListener("message", (event: MessageEvent<unknown>) => {
      const message = parseAccountMessage(event.data);
      if (message?.type === "devices_changed") void this.refreshDevices().catch(ignore);
      else if (message !== null) void this.refresh();
    });
    this.timer = setInterval(() => {
      if (document.visibilityState === "visible") void this.refreshDevices(true).catch(ignore);
    }, 30_000);
  }

  private watchForeground(): void {
    if (this.watchingForeground || this.page.signal.aborted) return;
    this.watchingForeground = true;
    document.addEventListener("visibilitychange", this.onVisibility);
    globalThis.addEventListener?.("pageshow", this.onPageShow);
  }

  /**
   * BFCache から戻ったら、どのルートでも、再読み込みと同じく作成中のキットの待ちを捨てる（登録のロックはもう無い）。
   * 「端末」のページは、控え（`kit-note.ts`）から待ちを作り直す。
   */
  private readonly onPageShow = (event: PageTransitionEvent): void => {
    if (event.persisted) this.kitWait = undefined;
    this.onVisibility();
  };

  private readonly onVisibility = (): void => {
    if (document.visibilityState !== "visible" || this.foregroundCheck !== undefined) return;
    const work = this.account === undefined ? this.refreshReservation() : this.refreshDevices(true);
    this.foregroundCheck = work.catch(ignore).finally(() => {
      this.foregroundCheck = undefined;
    });
  };

  private async refreshReservation(): Promise<void> {
    const { rt, boot: startingState, page } = this;
    if (rt === undefined || page.signal.aborted) return;
    if (
      (await checkSavedDeviceRevocation(rt, undefined, page.signal)) &&
      !page.signal.aborted &&
      this.boot === startingState &&
      this.account === undefined
    )
      this.markRevoked();
  }

  close(): void {
    this.page.abort();
    if (this.watchingForeground) {
      document.removeEventListener("visibilitychange", this.onVisibility);
      globalThis.removeEventListener?.("pageshow", this.onPageShow);
    }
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
