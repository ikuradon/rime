// oxlint-disable max-classes-per-file -- The two outcomes of a cancelled round belong to the same exchange.
// F9 の K と N の窓のやりとり（docs/i6-log-repair.md の手順 3〜5 のうち、失効の確定より後）。
// 通常の 4.7 の受け渡しと同じ RecoveryChannel を使う。N は公開まで端末一覧を読まない。
import type { SyncHead } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import type { PersistentStorage } from "../storage/index.ts";
import { wipeRepairCapsule, type RepairCapsule } from "../sync/repair-capsule.ts";
import type { RecoveryChannel } from "./recovery-channel.ts";
import type { RecoveryRecipient } from "./recovery-kit.ts";

export type RepairStep = "offering" | "saving" | "transferring" | "publishing";

/**
 * N の登録のリースの寿命（L129）。公開を始めるまでは `peer`（キットの窓との通信）に従って止まり、`step` が公開に
 * 進んだ後と `hold` の後は従わない。公開の結果が不明なら、外側が通信を閉じた後も、保ったブラウザで同じ公開の
 * 要求を再送できる（docs/i6-log-repair.md:663,724）。保ったブラウザは、ページを離れるか再送を終えたときに閉じる。
 */
export function repairLifetime(peer: AbortSignal) {
  const exchange = new AbortController();
  const follow = () => {
    exchange.abort(peer.reason);
  };
  if (peer.aborted) follow();
  else peer.addEventListener("abort", follow, { once: true });
  const detach = () => {
    peer.removeEventListener("abort", follow);
  };
  return {
    signal: exchange.signal,
    /** 公開の結果が不明なブラウザを保つ（通信を閉じてもリースを止めない）。 */
    hold: detach,
    step(step: RepairStep): RepairStep {
      if (step === "publishing") detach();
      return step;
    },
  };
}

/** 期限の到来で公開が衝突したときに、同じ回で候補を作り直す回数の上限。 */
const MAX_REBUILDS = 3;
/** 期限の到来で N の保存の確定が衝突したときに、同じ回で再共有し直す回数の上限。 */
export const MAX_REOFFERS = 2;

/**
 * N の保存の確定が、同じ回の再共有のし直しの上限まで版の競合になった（docs/i6-log-repair.md「N の活性化中の期限」）。
 * K は同じ回では続けず、サーバが回の中止を受け付けた（N は回の終了で失効した）。新しい世代の回から始め直す。
 * `retired` は、N がこの試みの保存を片付けたと応えたか（応えなければ、同じブラウザで新しい N を開けないことがある）。
 */
export class RepairActivationConflict extends Error {
  constructor(readonly retired: boolean) {
    super("repair_activation_conflict");
    this.name = "RepairActivationConflict";
  }
}

/** N の側: K が同じ回を中止した。この試みの保存は `retired` のとき片付けた。 */
export class RepairRoundCancelled extends Error {
  constructor(readonly retired: boolean) {
    super("repair_round_cancelled");
    this.name = "RepairRoundCancelled";
  }
}

export interface RepairSender {
  offer(recipient: RecoveryRecipient, signal?: AbortSignal): Promise<void>;
  /** 同じ回で、同じ N の確定しなかった用途だけを再共有し直す。 */
  reoffer(recipient: RecoveryRecipient, signal?: AbortSignal): Promise<void>;
  /** 自分の回を中止する（サーバの受付を照合する）。 */
  cancelRound(): Promise<void>;
  handoff(): Promise<RepairCapsule>;
  finish(): Promise<void>;
}

export interface RepairReceiver {
  recipient(): RecoveryRecipient;
  activateRepair(storage?: PersistentStorage): Promise<void>;
  /** 保存の確定が版の競合になった後、新しい招待で同じ回の再共有を受け直す（確定済みの user は残す）。 */
  restartRepair(): Promise<RecoveryRecipient>;
  /** K が回を中止した後、この試みの保存（鍵・識別・予約）を片付ける。片付けられたら true。 */
  retireRepair(): Promise<boolean>;
  publishRepair(capsule: RepairCapsule): Promise<SyncHead>;
}

function conflict(error: unknown): boolean {
  return error instanceof ApiFailure && error.code === "conflict";
}

/**
 * 別のキットの期限の墓標で N の保存の確定が版の競合になったら、同じ回で、同じ N の確定しなかった用途だけを
 * 再共有し直す（回の固定の期限と期限の墓標はサーバの回のまま）。上限を越えたら回を中止する。
 */
async function offerUntilActive(
  peer: RecoveryChannel,
  kit: RepairSender,
  progress: (step: RepairStep) => void,
): Promise<void> {
  for (let reoffers = 0; ; reoffers += 1) {
    const activation = peer.wait("repair-active");
    if (reoffers === 0) peer.send("offered", null);
    else peer.send("repair-offered", { result: "offered" });
    // oxlint-disable-next-line eslint/no-await-in-loop -- the next reshare follows N's result
    const reply = await activation;
    if (reply.result === "active") return;
    if (reoffers >= MAX_REOFFERS) {
      // 同じ回では続けない。回を中止して（N は回の終了で失効する）、N にこの試みの保存を片付けさせる。
      // oxlint-disable-next-line eslint/no-await-in-loop -- the loop ends here
      await kit.cancelRound();
      const retired = peer.wait("repair-retired").then(
        () => true,
        () => false,
      );
      peer.send("repair-offered", { result: "cancelled" });
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above
      throw new RepairActivationConflict(await retired);
    }
    progress("offering");
    // oxlint-disable-next-line eslint/no-await-in-loop -- see above
    await kit.reoffer(reply.recipient, peer.signal);
  }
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
  await offerUntilActive(peer, kit, progress);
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
    if ((await again).result === "cancelled") {
      // K がサーバで回の中止を照合した。この N は回の終了で失効しているので、新しい回へ持ち越さない。
      // oxlint-disable-next-line eslint/no-await-in-loop -- the loop ends here
      const retired = await browser.retireRepair().catch(() => false);
      if (retired) peer.send("repair-retired", null);
      throw new RepairRoundCancelled(retired);
    }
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
