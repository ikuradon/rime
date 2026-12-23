import { Jobs } from "../signer/jobs.ts";
import { Signer, type SignerOptions } from "../signer/index.ts";
import { namingNewerRules, openPermissionLog } from "../sync/index.ts";
import { fenceJob, type JobWriter } from "../storage/index.ts";
import { jobProtocol } from "../ui/runtime.ts";
import { ClockedApi } from "./clocked-api.ts";
import type { ServerClock } from "./clock.ts";
import { ready, runtime } from "./session-runtime.ts";
import { jobFenceRejected, type SharedSession } from "./shared-worker.ts";
import { gatedFetch } from "./transport.ts";

// oxlint-disable eslint/max-lines-per-function -- a scoped signer owns one WASM key and one transport
export function openSharedSession(
  page: string,
  clock: ServerClock,
  stage?: SignerOptions["stage"],
) {
  return async (
    signal: AbortSignal,
    releaseSignal: AbortSignal,
    startRelease: () => void,
    writer?: JobWriter,
  ): Promise<SharedSession | null> => {
    const rt = await runtime(page);
    signal.throwIfAborted();
    const found = await ready(rt);
    if (found === null) return null;
    const { key, accountId, identity, current } = found;
    try {
      signal.throwIfAborted();
      if (writer !== undefined && !(await fenceJob(rt.db, writer, current, signal)))
        throw jobFenceRejected;
      const api = new ClockedApi(
        clock,
        rt.origin,
        rt.protocol ?? jobProtocol,
        key,
        gatedFetch(signal, releaseSignal, rt.transport, startRelease),
        rt.requestOrigin ?? rt.origin,
      );
      const { db, wasm } = rt;
      const signerKey = identity.signer.groupKey;
      const log = namingNewerRules(
        openPermissionLog({
          wasm,
          accountId,
          key,
          db,
          anchor: identity.anchor,
          api,
          signerKey,
          current,
          ...(writer === undefined ? {} : { jobWriter: writer }),
          signal,
        }),
        api,
      );
      const signer = new Signer({
        api,
        accountId,
        userKey: identity.user.groupKey,
        signerKey,
        db,
        wasm,
        log,
        ...(writer === undefined ? {} : { jobWriter: writer }),
        ...(stage === undefined ? {} : { stage }),
      });
      return {
        account: accountId,
        device: key.publicKey,
        jobs: new Jobs(api),
        log,
        current,
        ...(writer === undefined ? {} : { writer }),
        run: (outcome, asking) => signer.handleShared(outcome, asking),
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
