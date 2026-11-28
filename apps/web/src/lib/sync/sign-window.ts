import { u64 } from "./shared-wire.ts";

type Reservation = { client: string; eventKind: number; reservedAt: number };

export function inSigningWindow(entry: { reservedAt: number }, now: number): boolean {
  return entry.reservedAt > now - 60;
}

export function canReserveSignature(
  entries: Iterable<Reservation>,
  client: string,
  eventKind: number,
  now: number,
  highWater = 0,
): boolean {
  if (!u64(now) || now < highWater) return false;
  let count = 0;
  for (const entry of entries) {
    if (entry.reservedAt > now) return false;
    if (entry.client === client && entry.eventKind === eventKind && inSigningWindow(entry, now))
      count += 1;
  }
  return count < 10;
}
