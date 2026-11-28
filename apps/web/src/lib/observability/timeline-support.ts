// timeline.ts の補助（処理の記録の型、時間の差、件数に上限のある記録）。
const TRACKED_MAX = 64;

/** 一つのジョブの処理の試行（legacy は push、shared は push または再開・巡回）の記録。 */
export interface Run {
  readonly id: string;
  readonly path: "legacy" | "shared";
  readonly trigger: "push" | "resume";
  readonly cold: boolean;
  readonly start: number;
  jobId: string | undefined;
  claimAt?: number;
  askAt?: number;
  decideAt?: number;
  signingAt?: number;
  signedAt?: number;
  completedAt?: number;
  waited?: number;
  claim: "ok" | "failed" | "none";
  renews: number;
  failed: boolean;
  notificationFailed: boolean;
  mailboxFailed: boolean;
  asked: boolean;
  /** 署名器の通知（claim）を受ける処理として結び付けたか。 */
  bound: boolean;
  /** 作られたとき、同じジョブの処理がすでに結び付いていた（重複の疑い）。 */
  contended: boolean;
}

export function gap(from: number | undefined, to: number | undefined): number | undefined {
  return from === undefined || to === undefined ? undefined : to - from;
}

export function remember<T>(map: Map<string, T>, key: string, value: T): void {
  if (map.size >= TRACKED_MAX) {
    const [oldest] = map.keys();
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}
