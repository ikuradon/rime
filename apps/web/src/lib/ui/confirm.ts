import { parseApprovalMessage, type Approval, type ApprovalMessage } from "./confirm-contract.ts";
import type { ConfirmDeps, ConfirmState, SavedApproval } from "./confirm-types.ts";

export type { ConfirmDeps, ConfirmState, OutcomeState } from "./confirm-types.ts";

/**
 * 確認ページの動き（契約は confirm-contract.ts、状態表は docs/architecture.md 5 章）。
 * ジョブを処理するのは常に SW だけ。ページは詳細を受け取り、判断を SW に渡し、完了まで見続ける。
 * サーバに送るのは `outcome` の照会だけで、Web Lock もジョブの手順も持たない。
 */
export class ConfirmController {
  state: ConfirmState = { phase: "waiting" };
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private submittedAt = 0;
  private submittedAttempt: string | undefined;
  private expiry: "outcome" | "mail" | undefined;
  private lastOutcome = Number.NEGATIVE_INFINITY;
  private checking = false;
  private shownBefore = false;

  constructor(
    private readonly query: { accountId: string; jobId: string; deadline: number },
    private readonly deps: ConfirmDeps,
    private readonly onChange: (state: ConfirmState) => void,
  ) {}

  /** 画面の残り秒数に使う、ジョブの締め切り（UNIX 秒）。 */
  get effectiveDeadline(): number {
    return this.query.deadline;
  }

  private set(state: ConfirmState): void {
    this.state = state;
    if (this.finished()) clearInterval(this.timer);
    this.onChange(state);
  }

  private finished(): boolean {
    return this.state.phase === "done" || this.state.phase === "closed";
  }

  private ids(): { accountId: string; jobId: string } {
    return { accountId: this.query.accountId, jobId: this.query.jobId };
  }

  private send(message: ApprovalMessage): void {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Same-origin confirmation transport.
    this.deps.channel.postMessage(message);
  }

  /** U2: 開いたら get を送り、締め切りまで受け続ける。 */
  start(): void {
    this.deps.channel.addEventListener(
      "message",
      (event) => {
        this.receive(event.data);
      },
      (saved) => {
        this.restore(saved);
      },
    );
    const now = this.deps.now();
    if (now >= this.query.deadline) {
      this.expire(now);
      return;
    }
    this.send({ type: "approval.get", ...this.ids() });
    this.timer = setInterval(() => {
      this.tick();
    }, this.deps.pollMs ?? 1000);
  }

  /** U12: 離れたら止めるだけ。ページはサーバに何も持っていない。 */
  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.deps.channel.close();
  }

  private expire(now: number): void {
    this.expiry = "outcome";
    this.set({ phase: "closed", reason: "expired" });
    void this.checkOutcome(now);
  }

  private tick(): void {
    if (this.stopped || this.finished()) return;
    const now = this.deps.now();
    if (now >= this.query.deadline) {
      // U10: 締め切りで入力を閉じ、確定済みの結果を最後に照会する。
      this.expire(now);
      return;
    }
    if (this.state.phase === "waiting") this.send({ type: "approval.get", ...this.ids() });
    // U9: 判断を送ったのに accepted が来ない（SW がもういない）。成功と見なさず待ちに戻る。
    if (
      this.state.phase === "submitted" &&
      now - this.submittedAt >= (this.deps.acceptWithinSec ?? 5)
    ) {
      this.set({ phase: "waiting" });
      this.send({ type: "approval.get", ...this.ids() });
    }
    this.deps.channel.poll?.();
    if (now - this.lastOutcome >= (this.deps.outcomeEverySec ?? 5)) void this.checkOutcome(now);
  }

  /** 受け取った後も完了まで見続ける。SW が止まっていても、ジョブの終わりはサーバの outcome で分かる。 */
  private async checkOutcome(now: number): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    this.lastOutcome = now;
    try {
      const outcome = await this.deps.outcome();
      if (this.stopped || (this.finished() && this.expiry === undefined) || outcome === "open")
        return;
      this.expiry = undefined;
      if (outcome === "completed") this.set({ phase: "done" });
      else this.set({ phase: "closed", reason: "expired" });
    } catch {
      // 受付中は次の周期でやり直す。期限後は保存された完了の記録を読む。
    } finally {
      this.checking = false;
      if (this.expiry === "outcome" && !this.stopped) {
        if (now < this.query.deadline) {
          // 締め切り前に始めた照会だけが進行中だった場合は、締め切り後にも照会する。
          void this.checkOutcome(Math.max(this.query.deadline, this.deps.now()));
        } else {
          this.expiry = "mail";
          this.deps.channel.poll?.();
        }
      }
    }
  }

  private restore(saved: SavedApproval): void {
    if (this.stopped || this.finished() || this.deps.now() >= this.query.deadline) return;
    const current = this.state;
    if (current.phase === "accepted" && current.attempt === saved.attempt) return;
    if (saved.phase === "submitted") {
      if (this.submittedAttempt === saved.attempt) return;
      this.submittedAt = this.deps.now();
      this.submittedAttempt = saved.attempt;
      this.set(saved);
    } else {
      const request =
        saved.request ??
        ("attempt" in current && current.attempt === saved.attempt ? current.request : undefined);
      this.set({ ...saved, ...(request === undefined ? {} : { request }) });
    }
    this.shownBefore = true;
  }

  private receive(data: unknown): void {
    const message = parseApprovalMessage(data, this.ids());
    if (message === null || this.stopped) return;
    if (this.finished()) {
      if (
        this.expiry === "mail" &&
        message.type === "approval.closed" &&
        message.reason === "decided"
      ) {
        this.expiry = undefined;
        this.set({ phase: "done" });
      }
      return;
    }
    const now = this.deps.now();
    if (now >= this.query.deadline) {
      this.expire(now);
      return;
    }
    const current = "attempt" in this.state ? this.state.attempt : undefined;
    if (message.type === "approval.pending") {
      // 新しい pending は新しいフォーム（再配送でも同じ画面のまま判断し直せる）。同じ試行の重複は無視する。
      if (current === message.attempt) return;
      this.set({
        phase: "ready",
        request: message.request,
        attempt: message.attempt,
        again: this.shownBefore,
      });
      this.shownBefore = true;
    } else if (message.type === "approval.accepted") {
      if (this.state.phase !== "submitted" || current !== message.attempt) return;
      this.set({ phase: "accepted", request: this.state.request, attempt: message.attempt });
    } else if (message.type === "approval.released") {
      // U6: SW の待ちが終わった（ジョブは開いている）。今のフォームだけを捨てる。
      if (current === undefined || current !== message.attempt) return;
      this.set({ phase: "waiting" });
      this.send({ type: "approval.get", ...this.ids() });
    } else if (message.reason === "decided") {
      this.set({ phase: "done" });
    } else {
      this.set({ phase: "closed", reason: "expired" });
    }
  }

  /** 利用者の判断。承認の権限は呼び出し側が選んだもの。 */
  decide(approval: Approval): void {
    if (this.state.phase !== "ready") return;
    const { request, attempt } = this.state;
    const now = this.deps.now();
    if (now >= this.query.deadline) {
      this.expire(now);
      return;
    }
    this.submittedAt = now;
    this.submittedAttempt = attempt;
    this.set({ phase: "submitted", request, attempt });
    this.send({ type: "approval.decide", ...this.ids(), attempt, approval });
  }
}
