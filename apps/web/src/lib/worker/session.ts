import { Signer } from "../signer/index.ts";
import { openPermissionLog } from "../sync/index.ts";
import type { Runtime } from "../ui/runtime.ts";
import type { ServerClock } from "./clock.ts";
import { ClockedApi } from "./clocked-api.ts";
import type { SessionHooks, WorkerDeps, WorkerSession } from "./handler.ts";
import { refreshDeviceList } from "./devices.ts";
import { handleRevoked } from "./revoked.ts";
import { ready, runtime, type Ready } from "./session-runtime.ts";
import { abortableFetch } from "./transport.ts";

function sessionOf(
  rt: Runtime,
  clock: ServerClock,
  found: NonNullable<Ready>,
  hooks: SessionHooks,
): WorkerSession {
  const { key, accountId, identity } = found;
  // 通信はジョブの締め切りで打ち切る（待ちが止まってもロックを持ち続けない）。
  const api = new ClockedApi(
    clock,
    rt.origin,
    key,
    abortableFetch(hooks.signal, rt.transport),
    rt.requestOrigin ?? rt.origin,
    hooks.jobId,
  );
  const { wasm, db } = rt;
  const log = openPermissionLog({ wasm, accountId, key, db, anchor: identity.anchor, api });
  const signer = new Signer({
    api,
    accountId,
    userKey: identity.user.groupKey,
    signerKey: identity.signer.groupKey,
    db,
    wasm,
    log,
    approve: hooks.approve,
  });
  return {
    handlePush: (message) => signer.handlePush(message),
    jobEnded: () => api.jobEnded,
    applyRevoked: (message) =>
      handleRevoked(
        { db: rt.db, wasm: rt.wasm, api, origin: rt.origin, deviceKey: key.publicKey, identity },
        message,
      ),
    refreshDevices: () =>
      refreshDeviceList({ api, db: rt.db, accountId, deviceKey: key.publicKey }),
    close: () => {
      key.free();
    },
  };
}

/** 時刻の取得の上限（これを過ぎたら補正なしで進む）。 */
const CLOCK_TIMEOUT_MS = 3000;

/**
 * サーバの時刻を（まだなら）短い上限内で取って SW の時計を補正する。取れなければ false。
 * false のときは端末の時計だけで有効な claim を中断しない（期限の最終判断はサーバのリースと締め切り）。
 */
export function syncClock(origin: string, clock: ServerClock): () => Promise<boolean> {
  return async () => {
    if (clock.known) return true;
    try {
      const rt = await runtime(origin);
      const transport = abortableFetch(AbortSignal.timeout(CLOCK_TIMEOUT_MS), rt.transport);
      const api = new ClockedApi(
        clock,
        rt.origin,
        undefined,
        transport,
        rt.requestOrigin ?? rt.origin,
      );
      await api.server();
    } catch {
      return false;
    }
    return clock.known;
  };
}

/**
 * この端末の署名器を、一件の push の処理のために作る。端末がアカウントに入っていなければ null。
 * 端末鍵のハンドル（wasm）は close() で放す。
 */
export function openWorkerSession(origin: string, clock: ServerClock): WorkerDeps["open"] {
  return async (hooks) => {
    const rt = await runtime(origin);
    const found = await ready(rt);
    if (found === null) return null;
    try {
      return sessionOf(rt, clock, found, hooks);
    } catch (error) {
      found.key.free();
      throw error;
    }
  };
}
