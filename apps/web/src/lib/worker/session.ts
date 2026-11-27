import type { PushMessage } from "@rime/api-types";
import { openCurrentDevice } from "../account/index.ts";
import { webOrigin } from "../account/recovery-runtime.ts";
import { Signer } from "../signer/index.ts";
import {
  accountOfDeviceKey,
  Connection,
  loadCurrentDeviceKey,
  loadPairingIdentity,
} from "../storage/index.ts";
import { openPermissionLog } from "../sync/index.ts";
import { apiFor, loadWasm, type Runtime } from "../ui/runtime.ts";
import type { SessionHooks, WorkerDeps, WorkerSession } from "./handler.ts";
import { refreshDeviceList } from "./devices.ts";
import { handleRevoked } from "./revoked.ts";
import { abortableFetch } from "./transport.ts";

let shared: Runtime | undefined;

/** SW に一つだけ。画面と違って window がないので、オリジンは SW 自身の場所から取る。 */
async function runtime(origin: string): Promise<Runtime> {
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

type Ready = Awaited<ReturnType<typeof ready>>;

/** 端末鍵・アカウント・本人確認の材料がそろっていれば、署名器に要るものを返す。なければ null。 */
async function ready(rt: Runtime) {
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

function sessionOf(rt: Runtime, found: NonNullable<Ready>, hooks: SessionHooks): WorkerSession {
  const { key, accountId, identity } = found;
  // 通信はジョブの締め切りで打ち切る（待ちが止まってもロックを持ち続けない）。
  const api = apiFor({ ...rt, transport: abortableFetch(hooks.signal, rt.transport) }, key);
  const log = openPermissionLog({
    wasm: rt.wasm,
    accountId,
    key,
    db: rt.db,
    anchor: identity.anchor,
    api,
  });
  const signer = new Signer({
    api,
    accountId,
    userKey: identity.user.groupKey,
    signerKey: identity.signer.groupKey,
    db: rt.db,
    wasm: rt.wasm,
    log,
    approve: hooks.approve,
  });
  const env = {
    db: rt.db,
    wasm: rt.wasm,
    api,
    origin: rt.origin,
    deviceKey: key.publicKey,
    identity,
  };
  return {
    handlePush: (message: PushMessage) => signer.handlePush(message),
    applyRevoked: (message) => handleRevoked(env, message),
    refreshDevices: () => refreshDeviceList({ api, db: rt.db, accountId, deviceKey: key.publicKey }),
    close: () => {
      key.free();
    },
  };
}

/**
 * この端末の署名器を、一件の push の処理のために作る。端末がアカウントに入っていなければ null。
 * 端末鍵のハンドル（wasm）は close() で放す。
 */
export function openWorkerSession(origin: string): WorkerDeps["open"] {
  return async (hooks) => {
    const rt = await runtime(origin);
    const found = await ready(rt);
    if (found === null) return null;
    try {
      return sessionOf(rt, found, hooks);
    } catch (error) {
      found.key.free();
      throw error;
    }
  };
}
