// oxlint-disable import/max-dependencies -- a worker session binds the key, transport, storage fence, and signer
import { jobProtocol } from "../api/protocol.ts";
import { Signer, type SignerOptions } from "../signer/index.ts";
import { openPermissionLog } from "../sync/index.ts";
import { fenceJob } from "../storage/index.ts";
import type { Runtime } from "../ui/runtime.ts";
import type { ServerClock } from "./clock.ts";
import { ClockedApi } from "./clocked-api.ts";
import type { SessionHooks, WorkerDeps, WorkerSession } from "./handler.ts";
import { refreshDeviceList } from "./devices.ts";
import { handleRevoked } from "./revoked.ts";
import { ready, runtime, type Ready } from "./session-runtime.ts";
import { gatedFetch } from "./transport.ts";
import type { WorkerEvent } from "./diagnostics.ts";

// oxlint-disable-next-line eslint/max-lines-per-function -- one session wires the api, log and signer
function sessionOf(
  rt: Runtime,
  clock: ServerClock,
  found: NonNullable<Ready>,
  hooks: SessionHooks,
  stage?: SignerOptions["stage"],
  report?: WorkerDeps["report"],
): WorkerSession {
  const { key, accountId, identity, current } = found;
  // 通信はジョブの締め切りで打ち切る（待ちが止まってもロックを持ち続けない）。
  const api = new ClockedApi(
    clock,
    rt.origin,
    rt.protocol ?? jobProtocol,
    key,
    gatedFetch(hooks.signal, hooks.releaseSignal, rt.transport, hooks.onRelease),
    rt.requestOrigin ?? rt.origin,
    hooks.jobId,
    hooks.trace,
  );
  const { wasm, db } = rt;
  const anchor = identity.anchor;
  const signerKey = identity.signer.groupKey;
  const log = openPermissionLog({
    wasm,
    accountId,
    key,
    db,
    anchor,
    api,
    signerKey,
    current,
    signal: hooks.signal,
    ...(hooks.writer === undefined ? {} : { jobWriter: hooks.writer }),
  });
  const signer = new Signer({
    api,
    accountId,
    userKey: identity.user.groupKey,
    signerKey,
    db,
    wasm,
    log,
    approve: hooks.approve,
    ...(stage === undefined ? {} : { stage }),
  });
  return {
    handlePush: (message) => signer.handlePush(message),
    jobEnded: () => api.jobEnded,
    claimHeld: () => api.claimHeld,
    outcome: () =>
      hooks.jobId === undefined ? Promise.resolve("unknown") : api.outcome(hooks.jobId),
    applyRevoked: (message) =>
      handleRevoked(
        {
          db: rt.db,
          wasm: rt.wasm,
          api,
          origin: rt.origin,
          deviceKey: key.publicKey,
          identity,
          current,
        },
        message,
      ),
    refreshDevices: () =>
      refreshDeviceList({
        api,
        db: rt.db,
        accountId,
        deviceKey: key.publicKey,
        wasm,
        ...(report === undefined ? {} : { report }),
      }),
    close: () => {
      key.free();
    },
  };
}

/**
 * この端末の署名器を、一件の push の処理のために作る。端末がアカウントに入っていなければ null。
 * 端末鍵のハンドル（wasm）は close() で放す。
 */
export function openWorkerSession(
  origin: string,
  clock: ServerClock,
  stage?: SignerOptions["stage"],
  report?: WorkerDeps["report"],
  trace?: (event: WorkerEvent) => void,
): WorkerDeps["open"] {
  return async (hooks) => {
    const rt = await runtime(origin);
    const rejected = () => (hooks.trace ?? trace)?.("session-current-rejected");
    const found = await ready(rt, rejected);
    if (found === null) return null;
    try {
      if (
        hooks.writer !== undefined &&
        !(await fenceJob(rt.db, hooks.writer, found.current, hooks.signal))
      ) {
        rejected();
        found.key.free();
        return null;
      }
      return sessionOf(rt, clock, found, hooks, stage, report);
    } catch (error) {
      found.key.free();
      throw error;
    }
  };
}
