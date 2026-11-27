import {
  APPROVAL_CHANNEL,
  jobLockName,
  type Approval,
  type ApprovalMessage,
  type ApprovalRequest,
} from "./confirm-contract.ts";

export type ConfirmState =
  | { phase: "looking" }
  /** SW が処理中で、詳細だけ受け取った。判断は SW に返す。 */
  | { phase: "ready"; request: ApprovalRequest; via: "worker" | "page" }
  | { phase: "sending"; request: ApprovalRequest }
  | { phase: "done"; decision: "allow" | "deny" | "finished" }
  | { phase: "closed"; reason: "expired" | "unknown" | "decided" | "failed" };

/** ページ自身が署名器でジョブを処理し直す関数（lib/signer の Signer.handlePush を呼ぶ）。 */
export type TakeOver = (
  approve: (notice: ApprovalRequest, signal: AbortSignal) => Promise<Approval>,
) => Promise<"completed" | "republished" | "released" | "ignored" | "handled">;

export interface ConfirmDeps {
  channel: {
    postMessage(message: ApprovalMessage): void;
    addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
    close(): void;
  };
  locks: {
    request(
      name: string,
      options: { ifAvailable: true },
      callback: (lock: object | null) => Promise<void>,
    ): Promise<void>;
  };
  /** UNIX 秒。 */
  now(): number;
  takeOver: TakeOver;
  /** 待ち時間（ミリ秒）。試験で短くする。 */
  pollMs?: number;
}

function isMessage(value: unknown): value is ApprovalMessage {
  return (
    value !== null &&
    typeof value === "object" &&
    "type" in value &&
    typeof value.type === "string" &&
    value.type.startsWith("approval.")
  );
}

/**
 * 確認ページの動き（契約は confirm-contract.ts）。
 * ロックが取れればページ自身が処理し、取れなければ SW が処理中なので詳細を待つ。
 */
export class ConfirmController {
  state: ConfirmState = { phase: "looking" };
  private stopped = false;
  private resolveLocal: ((approval: Approval) => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly settled = Promise.withResolvers<void>();

  constructor(
    private readonly query: { accountId: string; jobId: string; deadline: number },
    private readonly deps: ConfirmDeps,
    private readonly onChange: (state: ConfirmState) => void,
  ) {}

  private set(state: ConfirmState): void {
    this.state = state;
    this.onChange(state);
  }

  /** 終わる（またはページを閉じる）まで解決しない。 */
  async start(): Promise<void> {
    const { accountId, jobId, deadline } = this.query;
    if (this.deps.now() >= deadline) {
      this.set({ phase: "closed", reason: "expired" });
      return;
    }
    this.deps.channel.addEventListener("message", (event) => {
      this.receive(event.data);
    });
    // ロックが取れたら SW は処理していない（または止められた）ので、ページが同じジョブを処理し直す。
    await this.deps.locks.request(
      jobLockName(accountId, jobId),
      { ifAvailable: true },
      async (lock) => {
        if (lock === null) {
          this.waitForWorker();
          await this.settled.promise;
          return;
        }
        await this.runHere();
      },
    );
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.deps.channel.close();
    this.settled.resolve();
  }

  private ask(): void {
    this.send({
      type: "approval.get",
      accountId: this.query.accountId,
      jobId: this.query.jobId,
    });
  }

  /** BroadcastChannel の postMessage は送り先のオリジンを取らない（同じオリジンだけに届く）。 */
  private send(message: ApprovalMessage): void {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel
    this.deps.channel.postMessage(message);
  }

  private waitForWorker(): void {
    const tick = (): void => {
      if (this.stopped || this.state.phase !== "looking") return;
      if (this.deps.now() >= this.query.deadline) {
        this.set({ phase: "closed", reason: "expired" });
        this.settled.resolve();
        return;
      }
      this.ask();
      this.timer = setTimeout(tick, this.deps.pollMs ?? 1000);
    };
    tick();
  }

  private receive(data: unknown): void {
    if (!isMessage(data)) return;
    if (
      "accountId" in data &&
      (data.accountId !== this.query.accountId || data.jobId !== this.query.jobId)
    )
      return;
    if (data.type === "approval.pending") {
      if (
        data.request.accountId !== this.query.accountId ||
        data.request.jobId !== this.query.jobId
      )
        return;
      if (this.state.phase === "looking")
        this.set({ phase: "ready", request: data.request, via: "worker" });
    } else if (data.type === "approval.accepted") {
      this.set({ phase: "done", decision: "finished" });
      this.settled.resolve();
    } else if (data.type === "approval.closed" && this.state.phase !== "done") {
      this.set({ phase: "closed", reason: data.reason });
      this.settled.resolve();
    }
  }

  private async runHere(): Promise<void> {
    const approve = (notice: ApprovalRequest, signal: AbortSignal): Promise<Approval> =>
      new Promise<Approval>((resolve) => {
        this.resolveLocal = resolve;
        signal.addEventListener("abort", () => {
          if (this.state.phase === "ready" || this.state.phase === "sending") {
            this.set({ phase: "closed", reason: "expired" });
          }
        });
        this.set({ phase: "ready", request: notice, via: "page" });
      });
    try {
      const result = await this.deps.takeOver(approve);
      if (this.state.phase === "done" || this.state.phase === "closed") return;
      if (result === "completed" || result === "republished") {
        this.set({ phase: "done", decision: "finished" });
      } else {
        this.set({ phase: "closed", reason: result === "released" ? "expired" : "unknown" });
      }
    } catch {
      if (this.state.phase !== "done") this.set({ phase: "closed", reason: "failed" });
    }
  }

  /** 利用者の判断。承認の権限は呼び出し側が選んだもの。 */
  decide(approval: Approval): void {
    if (this.state.phase !== "ready") return;
    const { request, via } = this.state;
    if (this.deps.now() >= this.query.deadline) {
      this.set({ phase: "closed", reason: "expired" });
      return;
    }
    if (via === "page") {
      this.set({ phase: "sending", request });
      this.resolveLocal?.(approval);
      this.resolveLocal = undefined;
      return;
    }
    this.set({ phase: "sending", request });
    this.send({
      type: "approval.decide",
      accountId: this.query.accountId,
      jobId: this.query.jobId,
      approval,
    });
  }
}

export function openApprovalChannel(): ConfirmDeps["channel"] {
  return new BroadcastChannel(APPROVAL_CHANNEL);
}
