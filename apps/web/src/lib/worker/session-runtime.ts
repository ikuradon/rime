import { openCurrentDevice } from "../account/index.ts";
import { webOrigin } from "../account/recovery-runtime.ts";
import {
  accountOfDeviceKey,
  Connection,
  loadCurrentDeviceKey,
  loadPairingIdentity,
} from "../storage/index.ts";
import { loadWasm, type Runtime } from "../ui/runtime.ts";

let shared: Runtime | undefined;

/** SW に一つだけ。画面と違って window がないので、オリジンは SW 自身の場所から取る。 */
export async function runtime(origin: string): Promise<Runtime> {
  const wasm = await loadWasm();
  // 画面（ui/runtime.ts）と同じ: 開発サーバー（http）だけ、公開オリジンで署名して here に送る。
  const dev = origin.startsWith("http:") && origin !== webOrigin;
  shared ??= {
    wasm,
    db: new Connection(),
    origin: dev ? webOrigin : origin,
    ...(dev ? { requestOrigin: origin } : {}),
  };
  return shared;
}

export type Ready = Awaited<ReturnType<typeof ready>>;

/** 端末鍵・アカウント・本人確認の材料がそろっていれば、署名器に要るものを返す。なければ null。 */
export async function ready(rt: Runtime) {
  const stored = await loadCurrentDeviceKey(rt.db);
  if (stored === null) return null;
  stored.bytes.fill(0);
  const key = await openCurrentDevice(rt.wasm, rt.db);
  try {
    const accountId = await accountOfDeviceKey(rt.db, key.publicKey);
    const identity = await loadPairingIdentity(rt.db, rt.origin, key.publicKey);
    if (accountId !== null && identity !== undefined) return { key, accountId, identity };
  } catch (error) {
    key.free();
    throw error;
  }
  key.free();
  return null;
}
