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
/** 期限の到来で N の保存の確定が衝突したときに、同じ回で再共有し直す回数の上限。 */
export const MAX_REOFFERS = 2;

/**
 * N の保存の確定が、同じ回の再共有のし直しの上限まで版の競合になった（docs/i6-log-repair.md「N の活性化中の期限」）。
 * 同じ回では続けられないので、K は回を中止して、新しい回から始め直す。
 */
export class RepairActivationConflict extends Error {
  constructor() {
    super("repair_activation_conflict");
    this.name = "RepairActivationConflict";
  }
}

export interface RepairSender {
  offer(recipient: RecoveryRecipient, signal?: AbortSignal): Promise<void>;
  /** 同じ回で、同じ N の確定しなかった用途だけを再共有し直す。 */
  reoffer(recipient: RecoveryRecipient, signal?: AbortSignal): Promise<void>;
  handoff(): Promise<RepairCapsule>;
  finish(): Promise<void>;
}

export interface RepairReceiver {
  recipient(): RecoveryRecipient;
  activateRepair(storage?: PersistentStorage): Promise<void>;
  /** 保存の確定が版の競合になった後、新しい招待で同じ回の再共有を受け直す（確定済みの user は残す）。 */
  restartRepair(): Promise<RecoveryRecipient>;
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
  // 別のキットの期限の墓標で N の保存の確定が版の競合になったら、同じ回で、同じ N の確定しなかった用途だけを
  // 再共有し直す（回の固定の期限と期限の墓標はサーバの回のまま）。
  for (let reoffers = 0; ; reoffers += 1) {
    const activation = peer.wait("repair-active");
    peer.send(reoffers === 0 ? "offered" : "repair-offered", null);
    // oxlint-disable-next-line eslint/no-await-in-loop -- the next reshare follows N's result
    const reply = await activation;
    if (reply.result === "active") break;
    if (reoffers >= MAX_REOFFERS) throw new RepairActivationConflict();
    progress("offering");
    // oxlint-disable-next-line eslint/no-await-in-loop -- see above
    await kit.reoffer(reply.recipient, peer.signal);
  }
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

/**
 * N の二用途の保存。上限は K が決める（上限を越えた競合を受けた K は回を中止する）。N は確定しなかった用途の
 * 招待を出し直すだけ。
 */
async function activateInRound(
  peer: RecoveryChannel,
  browser: RepairReceiver,
  progress: (step: RepairStep) => void,
  storage?: PersistentStorage,
): Promise<void> {
  for (let reoffers = 0; ; reoffers += 1) {
    progress("saving");
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each reshare follows the previous result
      await browser.activateRepair(storage);
      return;
    } catch (error) {
      if (!conflict(error) || reoffers > MAX_REOFFERS) throw error;
    }
    progress("offering");
    // oxlint-disable-next-line eslint/no-await-in-loop -- see above
    const recipient = await browser.restartRepair();
    const again = peer.wait("repair-offered");
    peer.send("repair-active", { result: "conflict", recipient });
    // oxlint-disable-next-line eslint/no-await-in-loop -- see above
    await again;
  }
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
  await activateInRound(peer, browser, progress, storage);
  let transfer = peer.wait("repair-transfer");
  peer.send("repair-active", { result: "active" });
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
