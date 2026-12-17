import type { RecoveryChannel } from "./recovery-channel.ts";
import type { RecoveryKit } from "./recovery-kit.ts";
import type { RecoveryBrowser } from "./recovery.ts";
import type { PersistentStorage } from "../storage/index.ts";
import { ApiFailure } from "../api/index.ts";
import { retryMembershipConflict } from "../sync/membership-retry.ts";
import { MembershipPublishInterrupted } from "./membership-interrupted.ts";

export type RecoveryStep =
  | "offering"
  | "saving"
  | "transferring"
  | "waiting_to_retire"
  | "retiring"
  | "publishing";

export async function acceptPopup(peer: RecoveryChannel, detach: () => void): Promise<void> {
  const start = peer.wait("start");
  peer.send("ready", null);
  await start;
  detach();
}

export async function sendRecovery(
  peer: RecoveryChannel,
  kit: Pick<RecoveryKit, "offer" | "handoff" | "retire">,
  progress: (step: RecoveryStep) => void,
): Promise<void> {
  await peer.wait("ready");
  const invitation = peer.wait("recipient");
  peer.send("start", null);
  progress("offering");
  await kit.offer(await invitation, peer.signal);
  const active = peer.wait("active");
  peer.send("offered", null);
  await active;
  progress("transferring");
  const capsule = await kit.handoff();
  const stored = peer.wait("stored");
  peer.send("transfer", capsule);
  capsule.state.fill(0);
  for (const piece of capsule.pending) piece.content.fill(0);
  const head = await stored;
  progress("retiring");
  await kit.retire(head);
  const recovered = peer.wait("recovered");
  peer.send("retired", null);
  await recovered;
}

export async function receiveRecovery(
  peer: RecoveryChannel,
  browser: Pick<RecoveryBrowser, "recipient" | "activate" | "stage" | "complete">,
  progress: (step: RecoveryStep) => void,
  storage?: PersistentStorage,
): Promise<void> {
  const offered = peer.wait("offered");
  peer.send("recipient", browser.recipient());
  progress("offering");
  await offered;
  progress("saving");
  await browser.activate(storage);
  const transfer = peer.wait("transfer");
  peer.send("active", null);
  progress("transferring");
  const capsule = await transfer;
  try {
    await browser.stage(capsule);
  } finally {
    capsule.state.fill(0);
    for (const piece of capsule.pending) piece.content.fill(0);
  }
  const retired = peer.wait("retired");
  peer.send("stored", capsule.head);
  progress("waiting_to_retire");
  await retired;
  progress("publishing");
  // The kit's retire also tells other devices to rotate the log. Losing that race is not a failure.
  if (!(await publishing(() => browser.complete(), "receipt"))) throw new Error("recovery_channel");
  peer.send("recovered", null);
}

/** Repeats a publishing step that lost the race. Out of retries, the step is interrupted, not a registration conflict. */
async function publishing<T>(step: () => Promise<T>, kind: MembershipPublishInterrupted["step"]) {
  try {
    return await retryMembershipConflict(step);
  } catch (cause) {
    if (cause instanceof ApiFailure && cause.code === "conflict")
      throw new MembershipPublishInterrupted(kind, { cause });
    throw cause;
  }
}

export async function publishReplacement(
  browser: Pick<RecoveryBrowser, "offerReplacement" | "publishReplacement">,
  peer: RecoveryChannel,
): Promise<void> {
  const invited = peer.wait("replacement");
  peer.send("replacement-request", null);
  const replacement = await invited;
  const publish =
    replacement.invite === null
      ? () => browser.publishReplacement(replacement.deviceKey)
      : await browser.offerReplacement(replacement.invite, replacement.deviceKey);
  const active = peer.wait("replacement-active");
  peer.send("replacement-offered", null);
  await active;
  // Activating the new kit tells every other device to rotate the log, and one of them can win. Each run
  // re-checks the list, reads the latest checkpoint and publishes only if still needed, so it is safe to repeat.
  await publishing(publish, "replacement");
  peer.send("replacement-published", null);
}

export async function sendReplacement(
  peer: RecoveryChannel,
  prepare: () => Promise<{ invite: string | null; deviceKey: string }>,
  activate: (publish: () => Promise<void>) => Promise<void>,
): Promise<void> {
  await peer.wait("ready");
  const requested = peer.wait("replacement-request");
  peer.send("start", null);
  await requested;
  const replacement = await prepare();
  const offered = peer.wait("replacement-offered");
  peer.send("replacement", replacement);
  await offered;
  await activate(async () => {
    const published = peer.wait("replacement-published");
    peer.send("replacement-active", null);
    await published;
  });
}
