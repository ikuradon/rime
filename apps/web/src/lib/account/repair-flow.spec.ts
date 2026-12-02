// oxlint-disable vitest/require-mock-type-parameters, typescript/no-unsafe-type-assertion, vitest/no-conditional-in-test -- The fake parties keep only the calls the flow uses; their scripted conflicts are fixture setup.
// F9 R-b 追補（t377 の (2)）: N の保存の確定が版の競合になったら、同じ回で同じ N に確定しなかった用途だけを
// 再共有し直し、上限を越えたら K は同じ回では続けない（RepairActivationConflict で回の中止と再開に進む）。
import { expect, test, vi } from "vite-plus/test";
import type { SyncHead } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import type { RepairCapsule } from "../sync/repair-capsule.ts";
import { channels } from "./repair-channel-support.ts";
import type { RecoveryRecipient } from "./recovery-kit.ts";
import {
  MAX_REOFFERS,
  RepairActivationConflict,
  RepairRoundCancelled,
  receiveRepair,
  repairLifetime,
  sendRepair,
  type RepairReceiver,
  type RepairSender,
} from "./repair-flow.ts";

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
    cancelRound: vi.fn(() => Promise.resolve()),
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
    retireRepair: vi.fn(() => Promise.resolve(true)),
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

test("past the reshare limit the kit cancels its round and N retires this attempt", async () => {
  const [k, n] = channels();
  const { kit, browser } = parties(MAX_REOFFERS + 1);
  const sent = sendRepair(k, kit, () => {});
  n.send("ready", null);
  const received = receiveRepair(n, browser, () => {});
  // K はサーバで回の中止を照合してから N に知らせ、N はこの試みの保存を片付けて応える。
  await expect(sent).rejects.toSatisfy(
    (error) => error instanceof RepairActivationConflict && error.retired,
  );
  await expect(received).rejects.toSatisfy(
    (error) => error instanceof RepairRoundCancelled && error.retired,
  );
  expect(kit.cancelRound).toHaveBeenCalledOnce();
  expect(browser.retireRepair).toHaveBeenCalledOnce();
  expect(kit.reoffer).toHaveBeenCalledTimes(MAX_REOFFERS);
  expect(kit.handoff).not.toHaveBeenCalled();
  expect(browser.publishRepair).not.toHaveBeenCalled();
});

test("a failed cancellation tells N nothing, and an unretired N is reported to the kit", async () => {
  const failing = parties(MAX_REOFFERS + 1);
  failing.kit.cancelRound.mockRejectedValueOnce(new ApiFailure("unavailable"));
  const [k, n] = channels();
  const sent = sendRepair(k, failing.kit, () => {});
  n.send("ready", null);
  const received = receiveRepair(n, failing.browser, () => {});
  await expect(sent).rejects.toMatchObject({ code: "unavailable" });
  k.reportFailure(new Error("x"));
  await expect(received).rejects.toThrow("recovery_channel");
  expect(failing.browser.retireRepair).not.toHaveBeenCalled();

  const unretired = parties(MAX_REOFFERS + 1);
  unretired.browser.retireRepair.mockResolvedValueOnce(false);
  const [k2, n2] = channels();
  const sent2 = sendRepair(k2, unretired.kit, () => {});
  n2.send("ready", null);
  await expect(receiveRepair(n2, unretired.browser, () => {})).rejects.toSatisfy(
    (error) => error instanceof RepairRoundCancelled && !error.retired,
  );
  n2.close();
  await expect(sent2).rejects.toSatisfy(
    (error) => error instanceof RepairActivationConflict && !error.retired,
  );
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

// F9 R-b 追補 3（t386）: N の登録のリースは、公開を始めるまではキットの窓との通信に従って止まり、公開を始めた後と
// 結果が不明なブラウザを保った後は、通信を閉じても止まらない（同じ公開の再送のため。L129）。
test("N's lease follows the kit channel only until the publication starts or is held", () => {
  const before = new AbortController();
  const following = repairLifetime(before.signal);
  for (const step of ["offering", "saving", "transferring"] as const)
    expect(following.step(step)).toBe(step);
  before.abort(new Error("closed"));
  expect(following.signal.aborted).toBe(true);
  expect(following.signal.reason).toEqual(new Error("closed"));

  const publishing = new AbortController();
  const published = repairLifetime(publishing.signal);
  expect(published.step("publishing")).toBe("publishing");
  publishing.abort();
  expect(published.signal.aborted).toBe(false);

  const holding = new AbortController();
  const held = repairLifetime(holding.signal);
  held.hold();
  holding.abort();
  expect(held.signal.aborted).toBe(false);

  const closed = new AbortController();
  closed.abort();
  expect(repairLifetime(closed.signal).signal.aborted).toBe(true);
});
