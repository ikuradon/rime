// oxlint-disable eslint/max-lines-per-function -- three authenticated devices share one rotation
import { assert, expect, test } from "vite-plus/test";
import type { JobOutcome } from "@rime/api-types";
import { revokeDevice } from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { ApiClient, opId } from "../api/index.ts";
import {
  append,
  current,
  decision,
  dispose,
  owner,
  pair,
  rotate,
  rotationVersion,
} from "./integration-support.ts";
import { openPermissionLog } from "./log.ts";
import type { HistoryCandidate } from "./shared-types.ts";
import { wasmForSync } from "./signed-record-support.ts";

type Device = Awaited<ReturnType<typeof pair>>;

async function sharedLog(
  server: DeviceServer,
  device: Device,
  accountId: string,
  outcome?: JobOutcome,
) {
  const fetcher: typeof fetch = (input, options) =>
    outcome !== undefined && requestUrl(input).endsWith(`/jobs/${outcome.job_id}/outcome`)
      ? Promise.resolve(Response.json(outcome))
      : server.forward(input, options);
  const api = new ApiClient(server.publicOrigin, device.key, fetcher, server.publicOrigin, 2);
  return {
    api,
    log: openPermissionLog({
      wasm: await wasmForSync(),
      api,
      key: device.key,
      db: device.db,
      accountId,
      anchor: device.anchor,
    }),
  };
}

test.skipIf(!available)(
  "rotation carries verified history and the original grant after its writer is revoked",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    const devices: Device[] = [];
    try {
      const first = await owner(server, 0);
      devices.push(first);
      const second = await pair(server, first.account, first, first.anchor);
      devices.push(second);
      const grant = decision(first.key.publicKey, "grant", {
        kind: "grant",
        permissionsV2: { signKinds: [1], crypto: [] },
      });
      const responseId = opId();
      const selected: JobOutcome = {
        job_id: grant.jobId,
        state: "completed",
        response_fence: 6,
        response_event_id: responseId,
        session_applied: false,
      };
      const coordinator = await sharedLog(server, first, first.account, selected);
      const writer = await sharedLog(server, second, first.account);
      await rotate(coordinator.log, await rotationVersion(coordinator.log, first.key.publicKey));
      const grantRecord = await append(writer.log, grant);
      const candidate: HistoryCandidate = {
        kind: "job_history",
        jobId: grant.jobId,
        executionFence: 6,
        responseEventId: responseId,
        jobDeadline: coordinator.api.now() + 300,
        client: grant.client,
        display: { appName: "app", method: "sign_event", eventKind: 1, summary: "one post" },
        mode: "manual",
        result: "ok",
      };
      const position = await writer.log.appendApproval?.(await current(writer.log), candidate);
      assert(position?.result === "appended");
      const third = await pair(
        server,
        first.account,
        first,
        (await current(coordinator.log)).anchor,
      );
      devices.push(third);
      await revokeDevice(coordinator.api, second.key.publicKey);
      await rotate(coordinator.log, await rotationVersion(coordinator.log, first.key.publicKey));
      const fresh = await sharedLog(server, third, first.account);
      const snapshot = await current(fresh.log);
      expect(snapshot.members).not.toContain(second.key.publicKey);
      expect(snapshot.permissionsV2?.(grant.client)).toMatchObject({ signKinds: [1] });
      expect(snapshot.pending.has(grant.jobId)).toBe(false);
      expect(snapshot.currentRequest(grant.client, grant.requestId)).toMatchObject({
        original: grant,
      });
      expect(snapshot.shared?.history.get(grant.jobId)).toMatchObject({
        record: candidate,
        originSeq: position.seq,
        author: second.key.publicKey,
      });
      expect(grantRecord.seq).toBeLessThan(position.seq);
    } finally {
      dispose(...devices);
      await server.close();
    }
  },
  30_000,
);
