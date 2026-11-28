// timeline.ts の補助（時間の差と、件数に上限のある記録）。
const TRACKED_MAX = 64;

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
