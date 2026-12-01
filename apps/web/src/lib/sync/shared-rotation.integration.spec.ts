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
import type { ApprovalDisplay, ApprovalPending, HistoryCandidate } from "./shared-types.ts";
import { displayHash } from "./shared-wire.ts";
import { wasmForSync } from "./signed-record-support.ts";

type Device = Awaited<ReturnType<typeof pair>>;

async function sharedLog(
  server: DeviceServer,
  device: Device,
  accountId: string,
  ...outcomes: JobOutcome[]
) {
  const fetcher: typeof fetch = (input, options) => {
    const outcome = outcomes.find(({ job_id: job }) =>
      requestUrl(input).endsWith(`/jobs/${job}/outcome`),
    );
    return outcome === undefined
      ? server.forward(input, options)
      : Promise.resolve(Response.json(outcome));
  };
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

// L50（I6 PR 2）: 申告つきの表示（待ち・期限切れの待ち・履歴）が、書いた端末の失効と世代の公開をまたいで、
// 元の seq・作者・digest のまま新しい端末に届く。
test.skipIf(!available)(
  "rotation after revoking the writer carries claimed connect displays with their seq and digest",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    const devices: Device[] = [];
    try {
      const first = await owner(server, 0);
      devices.push(first);
      const second = await pair(server, first.account, first, first.anchor);
      devices.push(second);
      const display: ApprovalDisplay = {
        appName: "app",
        method: "connect",
        clientMetadata: { name: "Example Notes", host: null },
      };
      const [open, expired, completed] = [opId(), opId(), opId()];
      const wait = (jobId: string): ApprovalPending => ({
        kind: "approval_pending",
        jobId,
        approvalFence: 1,
        client: first.key.publicKey,
        requestId: jobId,
        requestHash: opId(),
        display,
        displayHash: displayHash(display),
        expiryResponseEventId: opId(),
        validUntilMax: 4_000_000_000,
      });
      const responseId = opId();
      // Within the 24-hour history retention.
      const recent = Math.floor(Date.now() / 1000) - 60;
      const expiredWait = wait(expired);
      const waits = [wait(open), expiredWait];
      const outcomes: JobOutcome[] = [
        {
          job_id: open,
          state: "awaiting_approval",
          approval: { fence: 1, deadline: 4_000_000_000 },
          session_applied: false,
        },
        {
          job_id: expired,
          state: "expired_with_response",
          response_fence: 1,
          response_event_id: expiredWait.expiryResponseEventId,
          approval_deadline: recent,
          session_applied: false,
        },
        {
          job_id: completed,
          state: "completed",
          response_fence: 2,
          response_event_id: responseId,
          session_applied: true,
        },
      ];
      const coordinator = await sharedLog(server, first, first.account, ...outcomes);
      const writer = await sharedLog(server, second, first.account);
      await rotate(coordinator.log, await rotationVersion(coordinator.log, first.key.publicKey));
      const positions: number[] = [];
      const candidate: HistoryCandidate = {
        kind: "job_history",
        jobId: completed,
        executionFence: 2,
        responseEventId: responseId,
        jobDeadline: coordinator.api.now() + 300,
        client: first.key.publicKey,
        display: { ...display, clientMetadata: { name: null, host: "notes.example" } },
        mode: "manual",
        result: "ok",
      };
      for (const record of [...waits, candidate]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each append follows the previous head
        const position = await writer.log.appendApproval?.(await current(writer.log), record);
        assert(position?.result === "appended");
        positions.push(position.seq);
      }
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
      const author = second.key.publicKey;
      expect(snapshot.shared?.pendingApprovals.get(`${open}:1`)).toMatchObject({
        record: waits[0],
        originSeq: positions[0],
        author,
      });
      expect(snapshot.shared?.pendingApprovals.has(`${expired}:1`)).toBe(false);
      expect(snapshot.shared?.history.get(expired)).toMatchObject({
        record: expiredWait,
        originSeq: positions[1],
        author,
        occurredAt: recent,
        sessionApplied: false,
      });
      expect(snapshot.shared?.history.get(completed)).toMatchObject({
        record: candidate,
        originSeq: positions[2],
        author,
        sessionApplied: true,
      });
    } finally {
      dispose(...devices);
      await server.close();
    }
  },
  30_000,
);
