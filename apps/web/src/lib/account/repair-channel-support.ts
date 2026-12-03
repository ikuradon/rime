// oxlint-disable typescript/no-unsafe-type-assertion -- The fake windows keep only the channel calls the flow uses.
// F9 の K と N の窓のやりとりを、同じ試験の中で結ぶ（製品の sendRepair／receiveRepair をそのまま通すため）。
// 試験だけで使い、製品には入らない。
import type { RecoveryChannel } from "./recovery-channel.ts";

/** 二つのページの窓のやりとりを、種類ごとの待ち行列で写す（写しを渡し、失敗で両方を閉じる）。 */
export function channels(): [RecoveryChannel, RecoveryChannel] {
  type Box = { queue: Map<string, unknown[]>; waiters: Map<string, (value: unknown) => void> };
  const boxes: [Box, Box] = [
    { queue: new Map(), waiters: new Map() },
    { queue: new Map(), waiters: new Map() },
  ];
  const abort = new AbortController();
  const failures: ((error: Error) => void)[] = [];
  abort.signal.addEventListener("abort", () => {
    for (const fail of failures) fail(new Error("recovery_channel"));
  });
  const side = (own: Box, other: Box) =>
    ({
      signal: abort.signal,
      send(kind: string, sent: unknown) {
        // postMessage と同じく写しを渡す（送り手は送った後で capsule を消す）。
        const data = structuredClone(sent);
        const waiter = other.waiters.get(kind);
        if (waiter) {
          other.waiters.delete(kind);
          waiter(data);
        } else other.queue.set(kind, [...(other.queue.get(kind) ?? []), data]);
      },
      wait(kind: string) {
        if (abort.signal.aborted) return Promise.reject(new Error("recovery_channel"));
        const queued = own.queue.get(kind);
        if (queued !== undefined && queued.length > 0) return Promise.resolve(queued.shift());
        return new Promise((resolve, reject) => {
          own.waiters.set(kind, resolve);
          failures.push(reject);
        });
      },
      reportFailure() {
        abort.abort();
      },
      close() {
        abort.abort();
      },
    }) as unknown as RecoveryChannel;
  return [side(boxes[0], boxes[1]), side(boxes[1], boxes[0])];
}
