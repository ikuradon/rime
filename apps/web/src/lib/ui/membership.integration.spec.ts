import { expect, test, vi } from "vite-plus/test";
import { available, launchDeviceServer } from "../account/integration-support.ts";
import { ApiFailure } from "../api/index.ts";
import { WorkerDiagnostics } from "../storage/diagnostics.ts";
import { browser, registerOwner, stubStorage } from "./flow-support.ts";
import { syncMembership } from "./membership.ts";

test.skipIf(!available)(
  "a failed outbound reconciliation leaves verified membership ready",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    const runtime = { ...(await browser(server)), protocol: 2 as const };
    stubStorage();
    try {
      const account = await registerOwner(server, 0, runtime);
      try {
        const reconcile = vi
          .spyOn(account.log, "reconcileOutbound")
          .mockImplementationOnce(() => {
            throw new Error("verification failed");
          })
          .mockRejectedValueOnce(new ApiFailure("conflict"))
          .mockResolvedValue();
        const members = new Set([account.key.publicKey]);
        const diagnostics = new WorkerDiagnostics(runtime.db);

        await expect(syncMembership(account)).resolves.toEqual(members);
        expect(reconcile).toHaveBeenCalledTimes(1);
        await expect(syncMembership(account)).resolves.toEqual(members);
        expect(reconcile).toHaveBeenCalledTimes(2);
        await expect
          .poll(async () =>
            (await diagnostics.read()).filter(({ event }) => event === "outbound-reconcile-failed"),
          )
          .toHaveLength(2);
        await expect(syncMembership(account)).resolves.toEqual(members);
        expect(reconcile).toHaveBeenCalledTimes(3);
      } finally {
        account.key.free();
      }
    } finally {
      vi.unstubAllGlobals();
      runtime.db.close();
      await server.close();
    }
  },
);
