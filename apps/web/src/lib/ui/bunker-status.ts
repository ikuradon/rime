import { bunkerSeconds } from "../sync/bunker.ts";
import type { Pairing, PermissionSnapshot } from "../sync/types.ts";

/** 画面に出す寿命（分）。 */
export const bunkerMinutes = bunkerSeconds / 60;

/** シートに出している bunker URI の今の様子。確かめた権限ログからだけ決める。 */
export type BunkerStatus =
  | { kind: "waiting"; expiresAt: number; remaining: number }
  /** 使われて、答えを確かめている。 */
  | { kind: "connecting" }
  | { kind: "connected"; pairing: Pairing }
  | { kind: "expired" }
  /** 使えない。取り消したか、新しい URI を作ったか、つながった後に切れた（どれかはログに残らないことがある）。 */
  | { kind: "gone" };

/** `expiresAt` は前に見た期限。期限を過ぎたログには、もう残っていない。 */
export function bunkerStatus(
  snapshot: Pick<PermissionSnapshot, "bunker" | "pairing">,
  secret: string,
  now: number,
  expiresAt?: number,
): BunkerStatus {
  const pairing = snapshot.pairing?.({ secret });
  if (pairing?.state === "connected") return { kind: "connected", pairing };
  if (pairing !== undefined) return { kind: pairing.state === "pending" ? "connecting" : "gone" };
  const live = snapshot.bunker?.secret === secret ? snapshot.bunker : undefined;
  const end = live?.expiresAt ?? expiresAt;
  if (end !== undefined && now >= end) return { kind: "expired" };
  if (live === undefined) return { kind: "gone" };
  return { kind: "waiting", expiresAt: live.expiresAt, remaining: live.expiresAt - now };
}

/** 結果が決まった（もう変わらない）。 */
export const bunkerSettled = (status: BunkerStatus | undefined): boolean =>
  status !== undefined && status.kind !== "waiting" && status.kind !== "connecting";

export function remainingText(seconds: number): string {
  return seconds < 60 ? "あと 1 分未満" : `あと約 ${Math.ceil(seconds / 60)} 分`;
}
