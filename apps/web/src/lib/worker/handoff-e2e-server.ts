/** サーバに届いた、このジョブの手順（claim・判断の記録・complete・release）と、ページの outcome の照会を数える。 */
export class CountingServer {
  claims = 0;
  /** 判断の記録（権限ログの追記）。 */
  decisions = 0;
  completes = 0;
  releases = 0;
  /** ページがサーバに送った通信（outcome の照会だけが許される）。 */
  outcomeCalls = 0;
  private recordedOnce = false;
  private completedOnce = false;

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

  complete(): void {
    this.completes += 1;
    this.completedOnce = true;
  }
}
