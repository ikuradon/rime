import { appendRaw } from "./signed-record-support.ts";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import {
  available,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import { opId } from "../api/index.ts";
import { decide } from "../policy/index.ts";
import type { LogDecision, PermissionLog, SessionApproval } from "./index.ts";
import {
  append,
  current,
  decision,
  dispose,
  owner,
  pair,
  permissions,
  rotate,
  rotationVersion,
  signRequest,
} from "./integration-support.ts";

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(3);
}, 15000);
afterAll(async () => {
  if (available) await server?.close();
});

function retry(
  original: ReturnType<typeof decision>,
  previousJobId: string,
): Extract<LogDecision, { kind: "retry" }> {
  const { client, requestId, requestHash } = original;
  return { kind: "retry", client, requestId, requestHash, jobId: opId(), previousJobId };
}

test.skipIf(!available)(
  "retry tags and job chains survive rotation and expired requests leave the 24-hour window",
  async () => {
    const d1 = await owner(server, 0);
    const client = d1.key.publicKey;
    try {
      await rotate(d1.log, await rotationVersion(d1.log, client));
      const expired = decision(client, "expired");
      const old = server.signed(d1.key).now() - 86400 - 60;
      expect(
        await appendRaw(
          server,
          d1,
          d1.account,
          await current(d1.log),
          { ...expired, v: 1 },
          expired,
          old,
        ),
      ).toMatchObject({ result: "appended" });
      const original = decision(client, "recent");
      await append(d1.log, original);
      const next = retry(original, original.jobId);
      await append(d1.log, next);
      const d2 = await pair(server, d1.account, d1, (await current(d1.log)).anchor);
      try {
        await rotate(d1.log, await rotationVersion(d1.log, client));
        await checkRetries(d2.log, expired, original, next);
      } finally {
        dispose(d2);
      }
    } finally {
      dispose(d1);
    }
  },
  30000,
);

async function checkRetries(
  log: PermissionLog,
  expired: ReturnType<typeof decision>,
  original: ReturnType<typeof decision>,
  next: ReturnType<typeof retry>,
): Promise<void> {
  const snapshot = await current(log);
  expect(await log.appendDecision(snapshot, retry(expired, expired.jobId))).toEqual({
    result: "invalid_request",
    reason: "decision",
  });
  expect(await log.appendDecision(snapshot, expired)).toMatchObject({ result: "appended" });
  const third = retry(original, next.jobId);
  await append(log, third);
  const reopened = await current(log);
  const collision = {
    result: "tag_taken",
    collision: {
      kind: "checkpoint",
      requests: [{ currentJobId: next.jobId, previousJobIds: [original.jobId], original }],
    },
  };
  expect(await log.appendDecision(reopened, retry(original, original.jobId))).toMatchObject(
    collision,
  );
  expect(await log.appendDecision(reopened, original)).toMatchObject(collision);
  expect(await log.appendDecision(reopened, retry(original, next.jobId))).toMatchObject({
    result: "tag_taken",
    collision: { kind: "record", record: third },
  });
}

async function approval(
  log: PermissionLog,
  client: string,
  kind: SessionApproval["effect"]["kind"],
): Promise<string> {
  const operationId = opId();
  await append(log, {
    kind: "approve_session",
    client,
    operationId,
    expectedGeneration: 1,
    effect: { kind, permissions },
  });
  return operationId;
}

async function restrict(
  log: PermissionLog,
  client: string,
  kind: "logout" | "block" | "revoke",
): Promise<void> {
  await append(log, { kind: "restrict", client, operationId: opId(), effect: { kind } });
}

const denial = async (log: PermissionLog, client: string) =>
  decide((await current(log)).clients.get(client), signRequest);

test.skipIf(!available)(
  "grant, cancellation and restrictions apply at their recorded positions",
  async () => {
    const d1 = await owner(server, 1);
    const client = d1.key.publicKey;
    const { log } = d1;
    try {
      await rotate(log, await rotationVersion(log, client));
      const connect = decision(client, "connect-without-grant", {
        kind: "connect",
        permissions: { methods: [], kinds: [] },
      });
      await append(log, connect);
      await append(log, { kind: "confirm", jobId: connect.jobId });
      const grant = decision(client, "grant-1", { kind: "grant", permissions });
      await append(log, grant);
      expect(await denial(log, client)).toMatchObject({
        kind: "deny",
        reason: "method_not_permitted",
      });
      await append(log, { kind: "cancel", jobId: grant.jobId });
      expect(
        await log.appendDecision(await current(log), { kind: "confirm", jobId: grant.jobId }),
      ).toMatchObject({ result: "tag_taken", collision: { record: { kind: "cancel" } } });
      const accepted = decision(client, "grant-2", { kind: "grant", permissions });
      await append(log, accepted);
      await append(log, { kind: "confirm", jobId: accepted.jobId });
      expect(await denial(log, client)).toEqual({ kind: "allow" });
      expect(
        await log.appendDecision(await current(log), { kind: "cancel", jobId: accepted.jobId }),
      ).toMatchObject({ result: "tag_taken", collision: { record: { kind: "confirm" } } });
      await restrict(log, client, "revoke");
      expect(await denial(log, client)).toMatchObject({
        kind: "deny",
        reason: "method_not_permitted",
      });
      const late = decision(client, "grant-before-block", { kind: "grant", permissions });
      await append(log, late);
      await restrict(log, client, "block");
      await append(log, { kind: "confirm", jobId: late.jobId });
      expect(await denial(log, client)).toMatchObject({ kind: "deny", reason: "blocked" });
    } finally {
      dispose(d1);
    }
  },
  30000,
);

test.skipIf(!available)(
  "settings approval survives rotation and a later block still wins",
  async () => {
    const d1 = await owner(server, 2);
    const client = d1.key.publicKey;
    try {
      await rotate(d1.log, await rotationVersion(d1.log, client));
      await restrict(d1.log, client, "block");
      const pending = await approval(d1.log, client, "unblock");
      expect(await denial(d1.log, client)).toMatchObject({ kind: "deny", reason: "blocked" });
      const d2 = await pair(server, d1.account, d1, (await current(d1.log)).anchor);
      try {
        await rotate(d1.log, await rotationVersion(d1.log, client));
        const { log } = d2;
        expect((await current(log)).pending.get(pending)?.record).toMatchObject({
          kind: "approve_session",
        });
        await restrict(log, client, "block");
        await append(log, { kind: "confirm_session", operationId: pending });
        expect(await denial(log, client)).toMatchObject({ kind: "deny", reason: "blocked" });
        await completeApproval(log, client);
      } finally {
        dispose(d2);
      }
    } finally {
      dispose(d1);
    }
  },
  30000,
);

async function completeApproval(log: PermissionLog, client: string): Promise<void> {
  const cancelled = await approval(log, client, "unblock");
  await append(log, { kind: "cancel_session", operationId: cancelled });
  expect(await denial(log, client)).toMatchObject({ kind: "deny", reason: "blocked" });
  const unblock = await approval(log, client, "unblock");
  await append(log, { kind: "confirm_session", operationId: unblock });
  expect(await denial(log, client)).toEqual({ kind: "allow" });
  await restrict(log, client, "logout");
  const reauthorize = await approval(log, client, "reauthorize");
  expect(await denial(log, client)).toMatchObject({ kind: "deny", reason: "not_connected" });
  await append(log, { kind: "confirm_session", operationId: reauthorize });
  expect(await denial(log, client)).toEqual({ kind: "allow" });
}
