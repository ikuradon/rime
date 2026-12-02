// oxlint-disable vitest/require-mock-type-parameters, typescript/no-unsafe-type-assertion -- The fake windows keep only the channel calls the flow uses.
// F9 R-b 追補（t377 の (2)）: N の保存の確定が版の競合になったら、同じ回で同じ N に確定しなかった用途だけを
// 再共有し直し、上限を越えたら K は同じ回では続けない（RepairActivationConflict で回の中止と再開に進む）。
import { expect, test, vi } from "vite-plus/test";
import type { SyncHead } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import type { RepairCapsule } from "../sync/repair-capsule.ts";
import type { RecoveryChannel } from "./recovery-channel.ts";
import type { RecoveryRecipient } from "./recovery-kit.ts";
import {
  MAX_REOFFERS,
  RepairActivationConflict,
  receiveRepair,
  sendRepair,
  type RepairReceiver,
  type RepairSender,
} from "./repair-flow.ts";

/** 二つのページの窓のやりとりを、種類ごとの待ち行列で写す（失敗で両方を閉じる）。 */
function channels(): [RecoveryChannel, RecoveryChannel] {
  type Box = { queue: Map<string, unknown[]>; waiters: Map<string, (value: unknown) => void> };
  const boxes: [Box, Box] = [
    { queue: new Map(), waiters: new Map() },
    { queue: new Map(), waiters: new Map() },
  ];
  const abort = new AbortController();
  const failures: ((error: Error) => void)[] = [];
  abort.signal.addEventListener("abort", () => {
    for (const fail of failures) fail(new Error("recovery_channel"));
  });
  const side = (own: Box, other: Box) =>
    ({
      signal: abort.signal,
      send(kind: string, data: unknown) {
        const waiter = other.waiters.get(kind);
        if (waiter) {
          other.waiters.delete(kind);
          waiter(data);
        } else other.queue.set(kind, [...(other.queue.get(kind) ?? []), data]);
      },
      wait(kind: string) {
        if (abort.signal.aborted) return Promise.reject(new Error("recovery_channel"));
        const queued = own.queue.get(kind);
        if (queued !== undefined && queued.length > 0) return Promise.resolve(queued.shift());
        return new Promise((resolve, reject) => {
          own.waiters.set(kind, resolve);
          failures.push(reject);
        });
      },
      reportFailure() {
        abort.abort();
      },
      close() {
        abort.abort();
      },
    }) as unknown as RecoveryChannel;
  return [side(boxes[0], boxes[1]), side(boxes[1], boxes[0])];
}

const head: SyncHead = { seq: 7, hash: "07".repeat(32) };
const recipient = (round: number): RecoveryRecipient => ({
  deviceKey: "0a".repeat(32),
  invite: `rime://invite/${String(round)}`,
  retainedUser: round === 0 ? null : "0b".repeat(32),
});

function parties(conflicts: number) {
  let remaining = conflicts;
  const kit = {
    offer: vi.fn(() => Promise.resolve()),
    reoffer: vi.fn(() => Promise.resolve()),
    handoff: vi.fn(() =>
      Promise.resolve({
        state: new Uint8Array(1),
        salt: new Uint8Array(32),
        grant: new Uint8Array(1),
      } as unknown as RepairCapsule),
    ),
    finish: vi.fn(() => Promise.resolve()),
  } satisfies RepairSender;
  let restarts = 0;
  const browser = {
    recipient: () => recipient(0),
    activateRepair: vi.fn(() => {
      if (remaining === 0) return Promise.resolve();
      remaining -= 1;
      return Promise.reject(new ApiFailure("conflict"));
    }),
    restartRepair: vi.fn(() => {
      restarts += 1;
      return Promise.resolve(recipient(restarts));
    }),
    publishRepair: vi.fn(() => Promise.resolve(head)),
  } satisfies RepairReceiver;
  return { kit, browser };
}

test("an activation conflict is continued in the same round with a reshare to the same N", async () => {
  const [k, n] = channels();
  const { kit, browser } = parties(1);
  const sent = sendRepair(k, kit, () => {});
  n.send("ready", null);
  const received = receiveRepair(n, browser, () => {});
  // receiveRepair は start を待たない（ページの受け入れで済んでいる）。
  await expect(sent).resolves.toEqual(head);
  await received;
  expect(kit.offer).toHaveBeenCalledOnce();
  expect(kit.reoffer).toHaveBeenCalledExactlyOnceWith(recipient(1), k.signal);
  expect(browser.activateRepair).toHaveBeenCalledTimes(2);
  expect(kit.handoff).toHaveBeenCalledOnce();
});

test("past the reshare limit the kit does not continue the round", async () => {
  const [k, n] = channels();
  const { kit, browser } = parties(MAX_REOFFERS + 1);
  const sent = sendRepair(k, kit, () => {});
  n.send("ready", null);
  const received = receiveRepair(n, browser, () => {});
  await expect(sent).rejects.toBeInstanceOf(RepairActivationConflict);
  k.reportFailure(new RepairActivationConflict());
  await expect(received).rejects.toThrow("recovery_channel");
  expect(kit.reoffer).toHaveBeenCalledTimes(MAX_REOFFERS);
  expect(kit.handoff).not.toHaveBeenCalled();
  expect(browser.publishRepair).not.toHaveBeenCalled();
});

test("an activation failure other than the version conflict is not retried", async () => {
  const [k, n] = channels();
  const { kit, browser } = parties(0);
  browser.activateRepair.mockRejectedValueOnce(new ApiFailure("enrollment_closed"));
  const sent = sendRepair(k, kit, () => {});
  n.send("ready", null);
  await expect(receiveRepair(n, browser, () => {})).rejects.toMatchObject({
    code: "enrollment_closed",
  });
  n.reportFailure(new Error("x"));
  await expect(sent).rejects.toThrow("recovery_channel");
  expect(browser.restartRepair).not.toHaveBeenCalled();
  expect(kit.reoffer).not.toHaveBeenCalled();
});
