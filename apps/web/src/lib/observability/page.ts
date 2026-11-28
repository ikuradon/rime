// ページ（WebApp 本体）の観測。起動・未処理の例外・通知のタップ後の /confirm への移動だけを、
// 型と時間として送る。無効のビルドでは何もしない（pass-through を返し、以降のコードはバンドルから消える）。
import { CONFIRM_NAVIGATION } from "../ui/confirm-contract.ts";
import { loadSink } from "./loader.ts";
import { Observer } from "./observer.ts";
import { routeOf } from "./validate.ts";

// vite.config.ts の `define` が埋める定数。無効のビルドでは `false` に置き換わり、これを条件にした枝は
// （SDK の動的 import を含め）バンドルから消える。モジュールをまたぐ定数にすると畳み込まれないので、
// 使う場所ごとに宣言する。
declare const RIME_OBS_BUILD: boolean;

export interface PageObserver {
  /** 表示中の経路（SvelteKit の route id）が変わったとき。 */
  route(id: string | null | undefined): void;
  stop(): void;
}

const PASS_THROUGH: PageObserver = { route: () => {}, stop: () => {} };
/** 通知のタップで SW が送る遷移の合図から、この時間内の /confirm の表示を結びつける。 */
const MESSAGE_WINDOW_MS = 10_000;

export class ActivePageObserver implements PageObserver {
  private readonly observer: Observer;
  private readonly boot: number;
  private messageAt: number | undefined;

  constructor(
    private readonly now: () => number,
    load: ConstructorParameters<typeof Observer>[0]["load"],
  ) {
    this.boot = now();
    this.observer = new Observer({ context: "page", load, now });
    void this.start();
    addEventListener("error", this.onError);
    addEventListener("unhandledrejection", this.onRejection);
    document.addEventListener("visibilitychange", this.onHidden);
    navigator.serviceWorker?.addEventListener("message", this.onMessage);
  }

  route(id: string | null | undefined): void {
    if (routeOf(id) !== "/confirm") return;
    const since = this.messageAt === undefined ? undefined : this.now() - this.messageAt;
    const viaMessage = since !== undefined && since <= MESSAGE_WINDOW_MS;
    this.observer.emit("page.confirm_shown", {
      route: "/confirm",
      via_message: viaMessage,
      ...(viaMessage ? { since_message_ms: since } : {}),
    });
  }

  stop(): void {
    removeEventListener("error", this.onError);
    removeEventListener("unhandledrejection", this.onRejection);
    document.removeEventListener("visibilitychange", this.onHidden);
    navigator.serviceWorker?.removeEventListener("message", this.onMessage);
    void this.observer.flush();
  }

  private async start(): Promise<void> {
    if (!(await this.observer.ready)) return;
    const worker = navigator.serviceWorker as ServiceWorkerContainer | undefined;
    this.observer.emit("page.start", {
      display: matchMedia("(display-mode: standalone)").matches ? "standalone" : "browser",
      controlled: worker !== undefined && worker.controller !== null,
      ready_ms: this.now() - this.boot,
    });
  }

  private readonly onError = (event: ErrorEvent): void => {
    this.observer.error("window", event.error);
  };

  private readonly onRejection = (event: PromiseRejectionEvent): void => {
    this.observer.error("rejection", event.reason);
  };

  private readonly onMessage = (event: MessageEvent<unknown>): void => {
    const { data } = event;
    if (
      data !== null &&
      typeof data === "object" &&
      "type" in data &&
      data.type === CONFIRM_NAVIGATION
    )
      this.messageAt = this.now();
  };

  private readonly onHidden = (): void => {
    if (document.visibilityState === "hidden") void this.observer.flush();
  };
}

/**
 * ページの観測を始める。ビルドのフラグがなければ何もしない。
 * 有効のビルドでも、実行時の設定が有効になるまでは何も送らない。
 */
export function startPageObserver(now: () => number = () => performance.now()): PageObserver {
  if (!RIME_OBS_BUILD) return PASS_THROUGH;
  return new ActivePageObserver(now, () => loadSink("page"));
}
