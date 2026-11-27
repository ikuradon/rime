import type { Approval } from "../ui/confirm-contract.ts";

/** サーバに届いた、このジョブの手順（claim・判断の記録・complete・release）と、ページの outcome の照会を数える。 */
export class CountingServer {
  claims = 0;
  /** 論理の操作（判断の記録・complete）の回数。同じ本文の冪等な再送は数えない。 */
  decisions = 0;
  completes = 0;
  /** 同じ操作の HTTP 送信の回数（応答の喪失後の再送を含む）。 */
  completeSends = 0;
  releases = 0;
  /** ページがサーバに送った通信（outcome の照会だけが許される）。 */
  outcomeCalls = 0;
  private recordedOnce = false;
  private completedOnce = false;
  private lease: { device: string; expires: number } | undefined;
  private readonly reply = Promise.withResolvers<Approval | undefined>();
  readonly clientReply = this.reply.promise;

  claim(now: number, device: string | undefined): "claimed" | "held" | "closed" {
    this.claims += 1;
    if (this.completed) return "closed";
    if (device !== undefined) {
      if (!this.canRedeliver(now) && this.lease?.device !== device) return "held";
      this.lease = { device, expires: now + 30 };
    }
    return "claimed";
  }

  canRedeliver(now: number): boolean {
    return !this.completed && (this.lease === undefined || now >= this.lease.expires);
  }

  get recorded(): boolean {
    return this.recordedOnce;
  }

  get completed(): boolean {
    return this.completedOnce;
  }

  record(): void {
    this.decisions += 1;
    this.recordedOnce = true;
  }

  /** 同じ本文の /complete の再送は冪等（サーバは二度目を同じ結果で返す）。論理の complete は一回。 */
  complete(approval?: Approval): void {
    this.completeSends += 1;
    if (this.completedOnce) return;
    this.completes += 1;
    this.completedOnce = true;
    this.reply.resolve(approval);
  }
}
