import { openCurrentDevice } from "../account/index.ts";
import { webOrigin } from "../account/recovery-runtime.ts";
import { apiEndpoint } from "../api/api-origin.ts";
import { Connection, loadCurrentDeviceKey, observeCurrentPairing } from "../storage/index.ts";
import { jobProtocol, loadWasm, type Runtime } from "../ui/runtime.ts";
import { boundedSync } from "./clock-sync.ts";
import type { ServerClock } from "./clock.ts";

let shared: Runtime | undefined;
let connection: Connection | undefined;
export function useWorkerConnection(db: Connection): void {
  connection = db;
}

/** SW に一つだけ。画面と違って window がないので、`page` には SW 自身の origin を渡す。 */
export async function runtime(page: string): Promise<Runtime> {
  const wasm = await loadWasm();
  shared ??= {
    wasm,
    protocol: jobProtocol,
    db: (connection ??= new Connection()),
    ...apiEndpoint(page, webOrigin),
  };
  return shared;
}

export type Ready = Awaited<ReturnType<typeof ready>>;

/** 端末鍵・アカウント・本人確認の材料がそろっていれば、署名器に要るものを返す。なければ null。 */
export async function ready(rt: Runtime, rejected?: () => void) {
  const stored = await loadCurrentDeviceKey(rt.db);
  if (stored === null) return null;
  stored.bytes.fill(0);
  const key = await openCurrentDevice(rt.wasm, rt.db);
  try {
    const selection = await observeCurrentPairing(rt.db, rt.origin, { key: key.publicKey });
    if (
      stored.publicKey !== key.publicKey ||
      selection === undefined ||
      selection.current.revokedAccount !== undefined
    ) {
      rejected?.();
    } else if (selection.identity !== undefined) {
      const { current, identity } = selection;
      const accountId = current.account;
      if (accountId !== undefined && identity.accountId === accountId)
        return { key, accountId, identity, current };
      if (accountId !== undefined) rejected?.();
    }
  } catch (error) {
    key.free();
    throw error;
  }
  key.free();
  return null;
}

/** 時刻の取得の上限（これを過ぎたら補正なしで進む）。 */
const CLOCK_TIMEOUT_MS = 3000;

/**
 * サーバの時刻を（まだなら）短い上限内で取って SW の時計を補正する。取れなければ false。
 * false のときは端末の時計だけで有効な claim を中断しない（期限の最終判断はサーバのリースと締め切り）。
 */
export function syncClock(page: string, clock: ServerClock): () => Promise<boolean> {
  return () => boundedSync(clock, () => runtime(page), CLOCK_TIMEOUT_MS);
}
