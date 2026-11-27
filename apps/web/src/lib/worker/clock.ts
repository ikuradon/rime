const STALE_MS = 10 * 60 * 1000;

/**
 * SW 全体で一つの、サーバに補正した時刻。署名器（api.now()）・ハブ・ジョブの期限の判定が同じ値を使う。
 * まだサーバの時刻を取っていない間は known=false（端末の時計だけで「期限切れ」と確定しない）。
 */
export class ServerClock {
  private skewMs = 0;
  private at = 0;

  get known(): boolean {
    return this.at !== 0 && Date.now() - this.at < STALE_MS;
  }

  /** UNIX 秒。 */
  now(): number {
    return Math.floor((Date.now() + this.skewMs) / 1000);
  }

  set(serverSeconds: number, before: number): void {
    this.skewMs = serverSeconds * 1000 - (before + Date.now()) / 2;
    this.at = Date.now();
  }
}
