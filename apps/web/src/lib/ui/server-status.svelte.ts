import type { Runtime } from "./runtime.ts";
import { readiness, type Readiness } from "./server-readiness.ts";

export type ServerTrouble = "failing" | "unreachable" | "offline";

const CHECK_MS = 30_000;
/** 異常のあいだと、つながらなかった直後は、早めに確かめ直す。 */
const RECHECK_MS = 5000;
/** 一度だけつながらないのは、電波の切れ目でも起きる。 */
const MISSES = 2;

interface Started {
  rt: Runtime;
  signal: AbortSignal;
  recovered: () => void;
}

/** ホームに出す、サーバーの異常。画面が見えているあいだだけ確かめる。 */
export class ServerStatus {
  trouble = $state<ServerTrouble>();
  private misses = 0;
  /** 最後に分かった状態。`unknown` では変えない。 */
  private last: Exclude<Readiness, "answered"> = "ready";
  private timer: ReturnType<typeof setTimeout> | undefined;
  private checking = false;
  private started: Started | undefined;

  /** `recovered` は、異常のあとに初めて使えると分かったときに呼ぶ。 */
  start(rt: Runtime, signal: AbortSignal, recovered: () => void): void {
    if (this.started !== undefined || signal.aborted) return;
    this.started = { rt, signal, recovered };
    const visible = (): void => {
      if (document.visibilityState === "visible") this.check();
    };
    document.addEventListener("visibilitychange", visible, { signal });
    globalThis.addEventListener("online", visible, { signal });
    signal.addEventListener("abort", () => {
      clearTimeout(this.timer);
    });
    this.check();
  }

  private check(): void {
    if (this.checking || this.started?.signal.aborted !== false) return;
    this.checking = true;
    clearTimeout(this.timer);
    void this.ask(this.started);
  }

  private async ask({ rt, signal, recovered }: Started): Promise<void> {
    const answer = await readiness(rt, signal);
    this.checking = false;
    if (signal.aborted) return;
    const result = this.known(answer);
    const back = result === "ready" && this.last !== "ready";
    if (result !== "unknown") this.last = result;
    this.misses = result === "unreachable" ? this.misses + 1 : 0;
    this.show(result);
    this.timer = setTimeout(
      () => {
        if (document.visibilityState === "visible") this.check();
      },
      this.last === "ready" ? CHECK_MS : RECHECK_MS,
    );
    if (back) recovered();
  }

  /** 答えがあれば、つながらない状態は終わっている。保存できない状態が終わったとは言えない。 */
  private known(answer: Readiness): Exclude<Readiness, "answered"> {
    if (answer !== "answered") return answer;
    return this.trouble === "failing" ? "unknown" : "ready";
  }

  private show(result: Exclude<Readiness, "answered">): void {
    if (result === "ready") this.trouble = undefined;
    else if (result === "failing") this.trouble = "failing";
    else if (result === "unreachable" && this.misses >= MISSES)
      this.trouble = navigator.onLine ? "unreachable" : "offline";
  }
}

export const SERVER_TROUBLE: Record<ServerTrouble, { title: string; body: string }> = {
  failing: {
    title: "サーバーがいま依頼を受け取れません",
    body: "サーバーがデータを保存できない状態です。アプリからの署名の依頼には、いま応えられません。直ると、この表示は自動で元に戻ります。この端末での操作は要りません。",
  },
  unreachable: {
    title: "サーバーにつながりません",
    body: "この端末の通信か、サーバーのどちらかに問題があります。つながると、この表示は自動で元に戻ります。",
  },
  offline: {
    title: "この端末がオフラインです",
    body: "いまは署名の依頼が届きません。インターネットにつながると、この表示は自動で元に戻ります。",
  },
};
