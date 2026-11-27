import {
  APPROVAL_CHANNEL,
  jobLockName,
  parseApprovalMessage,
  type Approval,
  type ApprovalMessage,
  type ApprovalRequest,
} from "./confirm-contract.ts";
import type { ConfirmDeps, ConfirmState } from "./confirm-types.ts";

export type { ConfirmDeps, ConfirmState, TakeOver } from "./confirm-types.ts";

/**
 * 確認ページの動き（契約は confirm-contract.ts）。
 * ロックが取れればページ自身が処理し、取れなければ SW が処理中なので詳細を待つ。
 * SW を待つ間も締め切りまでロックを取り直し続け、取れたら署名器でジョブを確かめ直して代行する。
 */
export class ConfirmController {
  state: ConfirmState = { phase: "looking" };
  /** ジョブの締め切り（URL の deadline。API の時刻で比べる）。代行の可否と「期限切れ」の表示はこれで決める。 */
  private deadline: number;
  /** SW が表示している間のフォームの期限（署名器の ask の期限）。過ぎたらフォームを捨てて looking に戻る。 */
  private formDeadline = Number.POSITIVE_INFINITY;
  private stopped = false;
  /** 離脱・締め切りで abort する。代行の通信（claim・renew）を打ち切る。 */
  private readonly cancel = new AbortController();
  /** ページが排他ロックを取った。以後は SW の通知で状態を変えず、署名器の結果で確定する。 */
  private owner = false;
  private resolveLocal: ((approval: Approval) => void) | undefined;
  private rejectLocal: ((reason: Error) => void) | undefined;
  private wake: (() => void) | undefined;
  private watcher: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly query: { accountId: string; jobId: string; deadline: number },
    private readonly deps: ConfirmDeps,
    private readonly onChange: (state: ConfirmState) => void,
  ) {
    this.deadline = query.deadline;
  }

  /** 画面の残り秒数に使う期限（UNIX 秒）。フォームを出している間はフォームの期限、それ以外はジョブの締め切り。 */
  get effectiveDeadline(): number {
    const showing = this.state.phase === "ready" || this.state.phase === "sending";
    return showing ? Math.min(this.deadline, this.formDeadline) : this.deadline;
  }

  private set(state: ConfirmState): void {
    this.state = state;
    if (this.finished()) clearInterval(this.watcher);
    this.onChange(state);
  }

  private finished(): boolean {
    return this.state.phase === "done" || this.state.phase === "closed";
  }

  private expire(): boolean {
    if (this.deps.now() < this.deadline || this.finished()) return false;
    this.terminate("expired");
    return true;
  }

  /**
   * 離脱・締め切りの一つの終了経路。判断待ちを reject して署名器にリースを放させ（release は上限つき）、
   * 進行中の通信を打ち切り、ロックの待ちを解く。ロックは takeOver が戻ったあとに放される。
   */
  private terminate(reason: "expired" | "left"): void {
    if (reason === "expired") this.set({ phase: "closed", reason: "expired" });
    this.rejectLocal?.(new Error(reason));
    this.rejectLocal = undefined;
    this.resolveLocal = undefined;
    this.cancel.abort();
    this.wake?.();
  }

  /** 終わる（または stop() される）まで解決しない。 */
  async start(): Promise<void> {
    if (this.expire()) return;
    this.deps.channel.addEventListener("message", (event) => {
      this.receive(event.data);
    });
    // 締め切り（URL か署名器の早いほう）に達したら、どの待ちにいても終わらせる（T11・T15・T16）。
    this.watcher = setInterval(() => {
      this.expireForm();
      this.expireWaiting();
    }, this.deps.pollMs ?? 1000);
    /* oxlint-disable eslint/no-await-in-loop */
    while (!this.stopped && !this.finished() && !this.expire()) {
      let ran = false;
      // ロックが取れたら SW は処理していない（または止められた）ので、ページが同じジョブを処理し直す。
      await this.deps.locks.request(
        jobLockName(this.query.accountId, this.query.jobId),
        { ifAvailable: true },
        async (lock) => {
          if (lock === null) {
            await this.workerWait();
          } else {
            ran = true;
            this.owner = true;
            await this.runHere();
          }
        },
      );
      if (ran) return;
    }
    /* oxlint-enable eslint/no-await-in-loop */
  }

  /** 画面を離れる。ローカルの判断待ちを解いて、リースとロックを放す。 */
  stop(): void {
    this.stopped = true;
    clearInterval(this.watcher);
    this.terminate("left");
    this.deps.channel.close();
  }

  private send(message: ApprovalMessage): void {
    // BroadcastChannel の postMessage は送り先のオリジンを取らない（同じオリジンだけに届く）。
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel
    this.deps.channel.postMessage(message);
  }

  /**
   * 締め切りに達した。判断待ちなら reject して署名器にリースを放させる（ロックは処理が戻って放される）。
   * ページが署名器に判断を渡したあと（処理中）は、署名器の結果に任せる。
   */
  private expireWaiting(): void {
    if (this.stopped || this.finished() || this.deps.now() < this.deadline) return;
    if (this.owner && this.state.phase === "sending") return;
    this.terminate("expired");
  }

  /** SW が見せているフォームの期限（ask の期限）が過ぎた。ジョブはまだ続くので、捨てて looking に戻る。 */
  private expireForm(): void {
    if (this.owner || this.stopped || this.deps.now() < this.formDeadline) return;
    if (this.state.phase === "ready" || this.state.phase === "sending") this.discardForm();
  }

  private async workerWait(): Promise<void> {
    if (this.state.phase === "looking") {
      this.send({ type: "approval.get", ...this.ids() });
    }
    await new Promise<void>((done) => {
      const timer = setTimeout(done, this.deps.pollMs ?? 1000);
      this.wake = () => {
        clearTimeout(timer);
        done();
      };
    });
    this.wake = undefined;
  }

  private ids(): { accountId: string; jobId: string } {
    return { accountId: this.query.accountId, jobId: this.query.jobId };
  }

  private receive(data: unknown): void {
    const message = parseApprovalMessage(data, this.ids());
    if (message === null || this.stopped || this.owner) return;
    if (message.type === "approval.pending") {
      if (this.state.phase !== "looking") return;
      this.formDeadline = message.request.deadline;
      this.set({ phase: "ready", request: message.request, via: "sw" });
    } else if (message.type === "approval.accepted") {
      if (this.state.phase !== "sending") return;
      this.set({ phase: "done", decision: "finished" });
      this.wake?.();
    } else if (message.type === "approval.released") {
      this.discardForm();
    } else if (!this.finished()) {
      // closed はジョブの終わりだけ（T7）。ただし締め切り前の expired は終わりとは言えないので、released と同じに扱う。
      if (message.reason === "expired" && this.deps.now() < this.deadline) this.discardForm();
      else this.set({ phase: "closed", reason: message.reason });
      this.wake?.();
    }
  }

  /** SW の待ちが終わった（ジョブは続く）。古いフォームを捨てて、ロックの取得を試し続ける（T6）。 */
  private discardForm(): void {
    if (
      this.state.phase !== "done" &&
      this.state.phase !== "closed" &&
      this.state.phase !== "looking"
    )
      this.set({ phase: "looking" });
    this.formDeadline = Number.POSITIVE_INFINITY;
    this.wake?.();
  }

  /** 署名器に渡す approve。ページのフォームを出し、判断を待つ。 */
  private approveHere(): (notice: ApprovalRequest, signal: AbortSignal) => Promise<Approval> {
    return (notice: ApprovalRequest, signal: AbortSignal): Promise<Approval> =>
      new Promise<Approval>((resolve, reject) => {
        // claim や復号の待ちの間に、画面を離れた・締め切りが過ぎたなら、待ちを作らず署名器に戻す。
        if (this.stopped) {
          reject(new Error("left"));
          return;
        }
        if (this.deps.now() >= this.deadline) {
          // 期限に達してから始まった待ちは作らず、画面には「期限切れ」を出す（reject の例外で上書きしない）。
          this.terminate("expired");
          reject(new Error("expired"));
          return;
        }
        this.resolveLocal = resolve;
        this.rejectLocal = reject;
        // ask の期限は、ページ自身が処理しているときも「フォームの期限」。ジョブの締め切りではない。
        this.formDeadline = notice.deadline;
        // 判断を待っている間の abort（ask の期限・リース切れ）は、ジョブの締め切りの前ならフォームを捨てるだけ
        // （looking に戻り、署名器の結果が released なら claim し直す）。判断を渡したあとの abort は後始末。
        signal.addEventListener("abort", () => {
          if (this.state.phase !== "ready") return;
          if (this.deps.now() >= this.deadline) this.terminate("expired");
          else this.discardForm();
        });
        this.set({ phase: "ready", request: notice, via: "page" });
      });
  }

  private async runHere(): Promise<void> {
    // SW が見せていた古い詳細は捨てて、署名器で確かめ直した内容を出す。
    if (this.state.phase !== "looking") this.set({ phase: "looking" });
    const approve = this.approveHere();
    /* oxlint-disable eslint/no-await-in-loop */
    while (!this.stopped) {
      try {
        const result = await this.deps.takeOver(approve, this.cancel.signal);
        if (this.stopped || this.finished()) return;
        if (result === "released" && this.deps.now() < this.deadline) {
          // ジョブはまだ開いている（ask の期限・リースの終わり）。ロックを持ったまま claim し直す。
          if (this.state.phase !== "looking") this.set({ phase: "looking" });
          await this.pause();
          continue;
        }
        if (result === "completed" || result === "republished") {
          this.set({ phase: "done", decision: "finished" });
        } else {
          this.set({ phase: "closed", reason: result === "released" ? "expired" : "unknown" });
        }
      } catch {
        if (!this.stopped && !this.finished()) this.set({ phase: "closed", reason: "failed" });
      }
      return;
    }
    /* oxlint-enable eslint/no-await-in-loop */
  }

  private pause(): Promise<void> {
    return new Promise<void>((done) => {
      const timer = setTimeout(done, this.deps.pollMs ?? 1000);
      this.wake = () => {
        clearTimeout(timer);
        done();
      };
    }).finally(() => {
      this.wake = undefined;
    });
  }

  /** 利用者の判断。承認の権限は呼び出し側が選んだもの。 */
  decide(approval: Approval): void {
    if (this.state.phase !== "ready") return;
    const { request, via } = this.state;
    if (this.deps.now() >= this.deadline) {
      // 監視の tick より先にクリックされても、同じ終了経路を通す。
      this.terminate("expired");
      return;
    }
    if (via === "sw" && this.deps.now() >= this.formDeadline) {
      this.discardForm();
      return;
    }
    this.set({ phase: "sending", request });
    if (via === "page") {
      this.resolveLocal?.(approval);
      this.resolveLocal = undefined;
      this.rejectLocal = undefined;
    } else {
      this.send({ type: "approval.decide", ...this.ids(), approval });
    }
  }
}

export function openApprovalChannel(): ConfirmDeps["channel"] {
  return new BroadcastChannel(APPROVAL_CHANNEL);
}
