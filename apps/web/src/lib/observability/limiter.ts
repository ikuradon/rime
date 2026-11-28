// 送信の頻度の上限（連続する窓の中の件数）。サーバ側（O1）と同じ考え方で、エラーは型ごとに厳しく、
// 計測は名前ごとに緩く、全体にも上限を置く。上限にかかった件数は数えて、次の送信に `dropped` で添える。

export interface Limits {
  readonly windowMs: number;
  /** 計測イベント（名前ごと）。 */
  readonly perName: number;
  /** エラーイベント（名前・場所・型ごと）。 */
  readonly perError: number;
  /** エラーイベントの合計。 */
  readonly errorTotal: number;
  /** すべてのイベントの合計。 */
  readonly total: number;
}

export const DEFAULT_LIMITS: Limits = {
  windowMs: 60_000,
  perName: 12,
  perError: 1,
  errorTotal: 6,
  total: 40,
};

export class RateLimiter {
  private readonly windows = new Map<string, number[]>();

  constructor(
    private readonly now: () => number,
    private readonly limits: Limits = DEFAULT_LIMITS,
  ) {}

  /** 送ってよければ true（枠を消費する）。拒否のときは何も消費しない。 */
  allow(key: string, error: boolean): boolean {
    const at = this.now();
    const { perName, perError, errorTotal, total } = this.limits;
    const lanes: [string, number][] = [
      [`key:${key}`, error ? perError : perName],
      ["all", total],
    ];
    if (error) lanes.push(["errors", errorTotal]);
    const recent = lanes.map(([lane, max]) => [this.recent(lane, at), max] as const);
    if (recent.some(([entries, max]) => entries.length >= max)) return false;
    for (const [entries] of recent) entries.push(at);
    return true;
  }

  private recent(lane: string, at: number): number[] {
    const cutoff = at - this.limits.windowMs;
    const entries = (this.windows.get(lane) ?? []).filter((time) => time > cutoff);
    this.windows.set(lane, entries);
    return entries;
  }
}
