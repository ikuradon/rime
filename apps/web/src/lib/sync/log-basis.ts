import type { SyncHead } from "@rime/api-types";
import { ApiFailure } from "../api/error.ts";
import { firstLocalLog, readLatest, type Reader } from "./read.ts";
import { hex, u64, updateRequired } from "./wire.ts";

export const unverifiedLogBasis = new Error("unverified permission log basis");
export const unverifiedLogBasisMessage = "別の端末でも最新の状態を確認できていません。";

export function throwLogBasisFailure(error: unknown): never {
  if (error === updateRequired) throw updateRequired;
  if (error instanceof ApiFailure && error.code === "protocol_mismatch") throw error;
  throw unverifiedLogBasis;
}

export interface LogBasis {
  readonly accountId: string;
  readonly head: SyncHead;
}

export function formatLogBasis({ accountId, head }: LogBasis): string {
  return `${accountId}:${head.seq}:${head.hash}`;
}

export function parseLogBasis(value: string): LogBasis | undefined {
  const input = value.trim();
  if (input === "") return undefined;
  const [accountId, seq, hash, ...extra] = input.split(":");
  const position = Number(seq);
  if (
    !hex(accountId) ||
    !hex(hash) ||
    !u64(position) ||
    String(position) !== seq ||
    extra.length > 0
  )
    throw unverifiedLogBasis;
  return { accountId, head: { seq: position, hash } };
}

export async function verifyLogBasis(
  reader: Reader & { anchor: Uint8Array },
  basis: LogBasis,
): Promise<void> {
  if (basis.accountId !== reader.accountId) throw unverifiedLogBasis;
  try {
    const row = firstLocalLog(reader.wasm, reader.anchor);
    await readLatest(reader, row, basis.head.seq, undefined, basis.head);
    if (row.state === undefined || row.wrap === undefined) throw unverifiedLogBasis;
  } catch (error) {
    throwLogBasisFailure(error);
  }
}
