/**
 * 今表示している端末の一覧が、いつ読めたものか。復旧の続き（`/recover`）と端末のページ（`/devices`）が同じものを使う。
 * 一覧が新しくなるのは、読めたときだけ（`app.refresh`）。部品の初期化の間に作る。
 */
import { onMount, untrack } from "svelte";
import { app } from "./app.svelte.ts";
import { LIST_READ_MS, LIST_STALE_MS } from "./recovery-steps.ts";
import { within } from "./storage-stall.ts";

export const LIST_READING = "端末の一覧を読み直しています…";
export const LIST_OLD =
  "端末の一覧をしばらく読み直せていません。下の表示は、今の状態と違うことがあります。";

export class ListReading {
  /** 開いたときにあった一覧。前のページが読んだもので、いつのものか分からないので、読めたとはみなさない。 */
  readonly inherited = app.list;
  /** 最後の読み直しで読めなかった。 */
  unread = $state(false);
  /** 一覧を読み直している。 */
  refreshing = $state(false);
  clock = $state(Date.now());
  /** このページを開いてから、一覧を最後に読めた時刻。 */
  readAt = $state<number>();
  /** 表示中の一覧を、今の状態とは言えない。 */
  readonly stale = $derived(
    this.unread || this.readAt === undefined || this.clock - this.readAt > LIST_STALE_MS,
  );

  constructor() {
    onMount(() => {
      const timer = setInterval(() => {
        this.clock = Date.now();
      }, 5000);
      return () => {
        clearInterval(timer);
      };
    });
    $effect(() => {
      if (app.list !== undefined && app.list !== this.inherited)
        untrack(() => {
          this.#markRead();
        });
    });
  }

  /** 保存が応答しないと、この読み取りも終わらない。待つのをやめても、後から読めれば上の `$effect` が受け取る。 */
  async reload(): Promise<boolean> {
    this.refreshing = true;
    const reply = app.refresh().then((fresh) => fresh !== undefined);
    const read = await within(reply, LIST_READ_MS, false);
    this.refreshing = false;
    if (read) this.#markRead();
    else this.unread = true;
    return read;
  }

  #markRead(): void {
    this.readAt = Date.now();
    this.clock = this.readAt;
    this.unread = false;
  }
}
