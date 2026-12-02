// F9 の K と N の窓のやりとり（docs/i6-log-repair.md の手順 3〜5 のうち、失効の確定より後）。
// 通常の 4.7 の受け渡しと同じ RecoveryChannel を使う。N は公開まで端末一覧を読まない。
import type { SyncHead } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import type { PersistentStorage } from "../storage/index.ts";
import { wipeRepairCapsule, type RepairCapsule } from "../sync/repair-capsule.ts";
import type { RecoveryChannel } from "./recovery-channel.ts";
import type { RecoveryRecipient } from "./recovery-kit.ts";

export type RepairStep = "offering" | "saving" | "transferring" | "publishing";

/** 期限の到来で公開が衝突したときに、同じ回で候補を作り直す回数の上限。 */
const MAX_REBUILDS = 3;

export interface RepairSender {
  offer(recipient: RecoveryRecipient, signal?: AbortSignal): Promise<void>;
  handoff(): Promise<RepairCapsule>;
  finish(): Promise<void>;
}

export interface RepairReceiver {
  recipient(): RecoveryRecipient;
  activateRepair(storage?: PersistentStorage): Promise<void>;
  publishRepair(capsule: RepairCapsule): Promise<SyncHead>;
}

function conflict(error: unknown): boolean {
  return error instanceof ApiFailure && error.code === "conflict";
}

export async function sendRepair(
  peer: RecoveryChannel,
  kit: RepairSender,
  progress: (step: RepairStep) => void,
): Promise<SyncHead> {
  await peer.wait("ready");
  const invitation = peer.wait("recipient");
  peer.send("start", null);
  progress("offering");
  await kit.offer(await invitation, peer.signal);
  const active = peer.wait("active");
  peer.send("offered", null);
  await active;
  for (let attempt = 0; attempt < MAX_REBUILDS; attempt += 1) {
    progress("transferring");
    // oxlint-disable-next-line eslint/no-await-in-loop -- a rebuilt candidate follows the previous result
    const capsule = await kit.handoff();
    const result = peer.wait("repair-result");
    peer.send("repair-transfer", capsule);
    wipeRepairCapsule(capsule);
    progress("publishing");
    // oxlint-disable-next-line eslint/no-await-in-loop -- see above
    const outcome = await result;
    if (outcome.result === "published") {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the loop ends here
      await kit.finish().catch(() => {});
      return outcome.head;
    }
  }
  throw new ApiFailure("conflict");
}

export async function receiveRepair(
  peer: RecoveryChannel,
  browser: RepairReceiver,
  progress: (step: RepairStep) => void,
  storage?: PersistentStorage,
): Promise<void> {
  const offered = peer.wait("offered");
  peer.send("recipient", browser.recipient());
  progress("offering");
  await offered;
  progress("saving");
  await browser.activateRepair(storage);
  let transfer = peer.wait("repair-transfer");
  peer.send("active", null);
  for (let attempt = 0; attempt < MAX_REBUILDS; attempt += 1) {
    progress("transferring");
    // oxlint-disable-next-line eslint/no-await-in-loop -- each candidate follows the previous result
    const capsule = await transfer;
    let head: SyncHead;
    try {
      progress("publishing");
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above
      head = await browser.publishRepair(capsule);
    } catch (error) {
      if (!conflict(error) || attempt + 1 >= MAX_REBUILDS) throw error;
      transfer = peer.wait("repair-transfer");
      peer.send("repair-result", { result: "conflict" });
      continue;
    } finally {
      wipeRepairCapsule(capsule);
    }
    peer.send("repair-result", { result: "published", head });
    return;
  }
}
