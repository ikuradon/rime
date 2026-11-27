/** サーバに届いた、このジョブの判断の記録（権限ログの追記）と complete を数える。 */
export class CountingServer {
  claims = 0;
  decisions = 0;
  completes = 0;
  releases = 0;
  private completed = false;

  claim(): void {
    this.claims += 1;
  }

  /** 判断の記録と complete。二度目以降もサーバへの送信としては数える（サーバ側は job_closed で拒否する）。 */
  finishWith(): "completed" | "ignored" {
    this.decisions += 1;
    this.completes += 1;
    if (this.completed) return "ignored";
    this.completed = true;
    return "completed";
  }

  get closed(): boolean {
    return this.completed;
  }
}
