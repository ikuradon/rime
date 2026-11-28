import { Jobs } from "../signer/jobs.ts";
import { Signer, type SignerOptions } from "../signer/index.ts";
import { openPermissionLog } from "../sync/index.ts";
import { jobProtocol } from "../ui/runtime.ts";
import { ClockedApi } from "./clocked-api.ts";
import type { ServerClock } from "./clock.ts";
import { ready, runtime } from "./session-runtime.ts";
import type { SharedSession } from "./shared-worker.ts";
import { gatedFetch } from "./transport.ts";

// oxlint-disable eslint/max-lines-per-function -- a scoped signer owns one WASM key and one transport
export function openSharedSession(
  origin: string,
  clock: ServerClock,
  stage?: SignerOptions["stage"],
) {
  return async (
    signal: AbortSignal,
    releaseSignal: AbortSignal,
    startRelease: () => void,
  ): Promise<SharedSession | null> => {
    const rt = await runtime(origin);
    signal.throwIfAborted();
    const found = await ready(rt);
    if (found === null) return null;
    const { key, accountId, identity } = found;
    try {
      signal.throwIfAborted();
      const api = new ClockedApi(
        clock,
        rt.origin,
        key,
        gatedFetch(signal, releaseSignal, rt.transport, startRelease),
        rt.requestOrigin ?? rt.origin,
        undefined,
        undefined,
        rt.protocol ?? jobProtocol,
      );
      const { db, wasm } = rt;
      const signerKey = identity.signer.groupKey;
      const log = openPermissionLog({
        wasm,
        accountId,
        key,
        db,
        anchor: identity.anchor,
        api,
        signerKey,
        signal,
      });
      const signer = new Signer({
        api,
        accountId,
        userKey: identity.user.groupKey,
        signerKey,
        db,
        wasm,
        log,
        ...(stage === undefined ? {} : { stage }),
      });
      return {
        account: accountId,
        device: key.publicKey,
        jobs: new Jobs(api),
        log,
        run: (outcome) => signer.handleShared(outcome),
        close: () => {
          key.free();
        },
      };
    } catch (error) {
      key.free();
      throw error;
    }
  };
}
