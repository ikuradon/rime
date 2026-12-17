import type { SyncHead } from "@rime/api-types";
import { isRecord } from "../api/error.ts";
import {
  isRecoveryCapsule,
  StaleRecoveryHead,
  type RecoveryCapsule,
} from "../sync/recovery-capsule.ts";
import { isRepairCapsule, type RepairCapsule } from "../sync/repair-capsule.ts";
import type { RecoveryRecipient } from "./recovery-kit.ts";
import { RecoveryInProgress } from "./recovery-lock.ts";
import { RecoveryPeerFailed } from "./recovery-peer-failed.ts";
import { MembershipPublishInterrupted } from "./membership-interrupted.ts";

export const recoveryNonce = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);

function isInvite(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1024;
}

type Data = {
  ready: null;
  start: null;
  recipient: RecoveryRecipient;
  offered: null;
  active: null;
  transfer: RecoveryCapsule;
  stored: SyncHead;
  retired: null;
  recovered: null;
  "replacement-request": null;
  replacement: { invite: string | null; deviceKey: string };
  "replacement-offered": null;
  "replacement-active": null;
  "replacement-published": null;
  /** F9: K から N へ（期限の到来で候補を作り直すときは同じ回でもう一度）。 */
  "repair-transfer": RepairCapsule;
  /** F9: N の公開の結果。`conflict` なら K が作り直す。 */
  "repair-result": { result: "published"; head: SyncHead } | { result: "conflict" };
  /**
   * F9: N の二用途の保存の結果。別のキットの期限の墓標で再共有の確定が版の競合になったら、確定しなかった用途を
   * 同じ回でもう一度受けるための新しい招待（確定済みの user は `retainedUser`）を返す。
   */
  "repair-active": { result: "active" } | { result: "conflict"; recipient: RecoveryRecipient };
  /**
   * F9: K が `repair-active` の競合を受けて、同じ N に再共有し直した（`offered`）。上限を越えて同じ回では続けず、
   * サーバが回の中止を受け付けた（N は回の終了で失効した）ときは `cancelled`。
   */
  "repair-offered": { result: "offered" } | { result: "cancelled" };
  /** F9: `cancelled` を受けた N が、この試みの保存（鍵・識別・予約）を片付けた。 */
  "repair-retired": null;
  /** `failed`: the sender stopped for a reason it does not name. `null`: it left, or its reason is not known. */
  failure: "stale-head" | "recovery-in-progress" | "failed" | "publish-interrupted" | null;
};

type Kind = keyof Data;

const minute = 60_000;
const waitTimes: Partial<Record<Kind, number>> = {
  recipient: 2 * minute,
  offered: 2 * minute,
  // Enrollment can include a storage permission prompt.
  active: 5 * minute,
  // Both pages read and verify the log and checkpoints.
  transfer: 5 * minute,
  stored: 5 * minute,
  retired: 2 * minute,
  recovered: 5 * minute,
  "replacement-request": 5 * minute,
  replacement: 2 * minute,
  "replacement-offered": 2 * minute,
  // The user saves and reads back the file.
  "replacement-active": 15 * minute,
  "replacement-published": 5 * minute,
  // N reads the public chain through H and verifies the range before publishing.
  "repair-transfer": 5 * minute,
  "repair-result": 10 * minute,
  "repair-active": 5 * minute,
  "repair-offered": 2 * minute,
  "repair-retired": 30_000,
};

/** Kinds that one attempt can repeat (a rebuilt repair candidate or reshare in the same round). */
const repeatable = new Set<Kind>([
  "repair-transfer",
  "repair-result",
  "repair-active",
  "repair-offered",
]);

function isHead(value: unknown): value is SyncHead {
  return (
    isRecord(value) &&
    typeof value["seq"] === "number" &&
    Number.isSafeInteger(value["seq"]) &&
    value["seq"] >= 0 &&
    recoveryNonce(value["hash"])
  );
}

function recipient(value: unknown): value is RecoveryRecipient {
  return (
    isRecord(value) &&
    recoveryNonce(value["deviceKey"]) &&
    (value["invite"] === null || isInvite(value["invite"])) &&
    (value["retainedUser"] === null || recoveryNonce(value["retainedUser"]))
  );
}

const validate = {
  ready: (value) => value === null,
  start: (value) => value === null,
  recipient,
  offered: (value) => value === null,
  active: (value) => value === null,
  transfer: isRecoveryCapsule,
  stored: isHead,
  retired: (value) => value === null,
  recovered: (value) => value === null,
  "replacement-request": (value) => value === null,
  replacement: (value) =>
    isRecord(value) &&
    recoveryNonce(value["deviceKey"]) &&
    (value["invite"] === null || isInvite(value["invite"])),
  "replacement-offered": (value) => value === null,
  "replacement-active": (value) => value === null,
  "replacement-published": (value) => value === null,
  "repair-transfer": isRepairCapsule,
  "repair-result": (value) =>
    isRecord(value) &&
    ((value["result"] === "published" && isHead(value["head"])) || value["result"] === "conflict"),
  "repair-active": (value) =>
    isRecord(value) &&
    (value["result"] === "active" ||
      (value["result"] === "conflict" && recipient(value["recipient"]))),
  "repair-offered": (value) =>
    isRecord(value) && (value["result"] === "offered" || value["result"] === "cancelled"),
  "repair-retired": (value) => value === null,
  failure: (value) =>
    value === null ||
    value === "stale-head" ||
    value === "recovery-in-progress" ||
    value === "failed" ||
    value === "publish-interrupted",
} satisfies Record<Kind, (value: unknown) => boolean>;

export class RecoveryChannel {
  private waiter: ((kind: unknown, data: unknown) => void) | undefined;
  private readonly abort = new AbortController();
  private readonly accepted = new Set<Kind>();
  readonly signal = this.abort.signal;
  private readonly interval: number;
  private failure?: Error;

  constructor(
    private readonly peer: Window,
    private readonly origin: string,
    private readonly nonce: string,
    private readonly local: Window = window,
  ) {
    local.addEventListener("message", this.receive, { signal: this.signal });
    local.addEventListener("pagehide", this.leave, { signal: this.signal });
    this.interval = local.setInterval(() => {
      if (peer.closed) this.close();
    }, 1_000);
  }

  private leave = (): void => {
    this.send("failure", null);
    this.close();
  };

  private receive = (event: MessageEvent<unknown>): void => {
    const { data } = event;
    if (
      event.origin === this.origin &&
      event.source === this.peer &&
      isRecord(data) &&
      data["protocol"] === "rime-recovery-v1" &&
      data["nonce"] === this.nonce
    ) {
      if (data["kind"] === "failure" && validate.failure(data["data"])) {
        this.receiveFailure(data["data"]);
      } else this.waiter?.(data["kind"], data["data"]);
    }
  };

  send<K extends Kind>(kind: K, data: Data[K]): void {
    if (this.signal.aborted || this.peer.closed) return;
    this.peer.postMessage(
      { protocol: "rime-recovery-v1", nonce: this.nonce, kind, data },
      this.origin,
    );
  }

  reportFailure(cause: unknown): void {
    let reason: Data["failure"] = "failed";
    if (cause instanceof StaleRecoveryHead) reason = "stale-head";
    if (cause instanceof RecoveryInProgress) reason = "recovery-in-progress";
    if (cause instanceof MembershipPublishInterrupted) reason = "publish-interrupted";
    this.send("failure", reason);
  }

  private receiveFailure(reason: Data["failure"]): void {
    if (reason === "stale-head") this.failure = new StaleRecoveryHead();
    if (reason === "recovery-in-progress") this.failure = new RecoveryInProgress();
    if (reason === "failed") this.failure = new RecoveryPeerFailed();
    if (reason === "publish-interrupted") this.failure = new RecoveryPeerFailed(true);
    this.close();
  }

  wait<K extends Kind>(kind: K): Promise<Data[K]> {
    if (this.waiter || this.accepted.has(kind) || this.signal.aborted || this.peer.closed)
      return Promise.reject(this.failure ?? new Error("recovery_channel"));
    const outcome = Promise.withResolvers<Data[K]>();
    const abort = () => {
      outcome.reject(this.failure ?? new Error("recovery_channel"));
    };
    const timer = this.local.setTimeout(abort, waitTimes[kind] ?? 45_000);
    this.signal.addEventListener("abort", abort, { once: true });
    this.waiter = (actual, value) => {
      if (actual === kind && validate[kind](value)) {
        if (!repeatable.has(kind)) this.accepted.add(kind);
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated for this kind above
        outcome.resolve(value as Data[K]);
      }
    };
    return outcome.promise.finally(() => {
      this.local.clearTimeout(timer);
      this.signal.removeEventListener("abort", abort);
      this.waiter = undefined;
    });
  }

  close(): void {
    this.local.clearInterval(this.interval);
    this.abort.abort();
  }
}
