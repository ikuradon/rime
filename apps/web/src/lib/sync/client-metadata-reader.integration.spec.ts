// oxlint-disable eslint/max-lines-per-function -- the server fixture and both devices share one lifetime
// L50（I6 PR 2）: 旧い API 2 の読み手が、新しい表示の項目（clientMetadata）に出会うと `verification` で head を
// 進めずに止まり、対応版への更新（この試験では旧い規則を外すこと）の後に同じ位置を読み直して復帰する
// （docs/i6-shared-switch.md §3、L68 と同じ止まり方）。混ざった未知の項目は、対応版でも止まる。
import { expect, test, vi } from "vite-plus/test";
import {
  available,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import { ApiClient } from "../api/index.ts";
import { isRecord } from "../api/error.ts";
import { current, dispose, owner, pair, rotate, rotationVersion } from "./integration-support.ts";
import { appendRaw } from "./signed-record-support.ts";
import type { ApprovalDisplay, ApprovalPending } from "./shared-types.ts";
import { displayHash } from "./shared-wire.ts";
import type * as SharedWire from "./shared-wire.ts";
import { LogStore } from "./store.ts";

const legacy = vi.hoisted(() => ({ reader: false }));

// The reader before L50 refused the field as unknown in a v2 display.
vi.mock("./shared-wire.ts", async (original) => {
  const actual = await original<typeof SharedWire>();
  return {
    ...actual,
    isApprovalRecord: (x: Record<string, unknown>, version: number) =>
      !(
        legacy.reader &&
        version < 3 &&
        isRecord(x["display"]) &&
        Object.hasOwn(x["display"], "clientMetadata")
      ) && actual.isApprovalRecord(x, version),
  };
});

function sharedMode(server: DeviceServer): DeviceServer {
  return {
    ...server,
    signed: (key, fetcher) =>
      new ApiClient(server.publicOrigin, key, fetcher ?? server.forward, undefined, 2),
  };
}

function wait(client: string, display: ApprovalDisplay, fence: number): ApprovalPending {
  return {
    kind: "approval_pending",
    jobId: "ab".repeat(32),
    approvalFence: fence,
    client,
    requestId: `connect-${fence}`,
    requestHash: "cd".repeat(32),
    display,
    displayHash: displayHash(display),
    expiryResponseEventId: "ef".repeat(32),
    validUntilMax: 4_000_000_000,
  };
}

test.skipIf(!available)(
  "an API 2 reader before L50 stops at the new field without advancing, then resumes after the update",
  async () => {
    const server = sharedMode(
      await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" }),
    );
    try {
      const first = await owner(server, 0);
      try {
        await rotate(first.log, await rotationVersion(first.log, first.key.publicKey));
        const second = await pair(server, first.account, first, (await current(first.log)).anchor);
        await rotate(first.log, await rotationVersion(first.log, first.key.publicKey));
        try {
          const before = await current(second.log);
          const display: ApprovalDisplay = {
            appName: "app",
            method: "connect",
            clientMetadata: { name: "Example Notes", host: "notes.example" },
          };
          const pending = wait(first.key.publicKey, display, 1);
          await expect(
            first.log.appendApproval?.(await current(first.log), pending),
          ).resolves.toMatchObject({ result: "appended", seq: before.head.seq + 1 });
          const store = new LogStore({
            db: second.db,
            origin: server.signed(second.key).origin,
            accountId: first.account,
            deviceKey: second.key.publicKey,
          });

          legacy.reader = true;
          await expect(second.log.catchUp()).resolves.toEqual({
            result: "unavailable",
            reason: "verification",
          });
          // 再試行しても同じ位置で止まり、head は進まない。
          await expect(second.log.catchUp()).resolves.toEqual({
            result: "unavailable",
            reason: "verification",
          });
          expect((await store.read())?.head).toEqual(before.head);

          legacy.reader = false;
          const updated = await current(second.log);
          expect(updated.head.seq).toBe(before.head.seq + 1);
          expect(updated.shared?.pendingApprovals.get(`${pending.jobId}:1`)).toMatchObject({
            record: pending,
            originSeq: before.head.seq + 1,
            author: first.key.publicKey,
          });

          // 対応版でも、正規の形でない申告（未知の項目の混在）は検証で止まる。
          const tagged = wait(first.key.publicKey, display, 2);
          const mixed = {
            ...tagged,
            display: {
              ...display,
              clientMetadata: { name: "N", host: null, icon: "https://x.example" },
            },
          };
          mixed.displayHash = displayHash(mixed.display);
          await expect(
            appendRaw(
              server,
              first,
              first.account,
              await current(first.log),
              { ...mixed, v: 2 },
              tagged,
            ),
          ).resolves.toMatchObject({ result: "appended" });
          await expect(second.log.catchUp()).resolves.toEqual({
            result: "unavailable",
            reason: "verification",
          });
          expect((await store.read())?.head).toEqual(updated.head);
        } finally {
          dispose(second);
        }
      } finally {
        dispose(first);
      }
    } finally {
      await server.close();
    }
  },
  45_000,
);
