import { isRecord } from "../api/error.ts";
import { isRecoveryCapsule, type RecoveryCapsule } from "../sync/recovery-capsule.ts";
import type { RecoveryRecipient } from "./recovery-kit.ts";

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
  stored: null;
  retired: null;
  recovered: null;
  replacement: string;
  "replacement-offered": null;
  "replacement-active": null;
  "replacement-published": null;
  failure: null;
};

type Kind = keyof Data;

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
  stored: (value) => value === null,
  retired: (value) => value === null,
  recovered: (value) => value === null,
  replacement: isInvite,
  "replacement-offered": (value) => value === null,
  "replacement-active": (value) => value === null,
  "replacement-published": (value) => value === null,
  failure: (value) => value === null,
} satisfies Record<Kind, (value: unknown) => boolean>;

export class RecoveryChannel {
  private waiter: ((kind: unknown, data: unknown) => void) | undefined;
  private abort = new AbortController();
  private readonly accepted = new Set<Kind>();

  constructor(
    private readonly peer: Window,
    private readonly origin: string,
    private readonly nonce: string,
  ) {
    window.addEventListener("message", this.receive, { signal: this.abort.signal });
  }

  private receive = (event: MessageEvent<unknown>): void => {
    const { data } = event;
    if (
      event.origin === this.origin &&
      event.source === this.peer &&
      isRecord(data) &&
      data["protocol"] === "rime-recovery-v1" &&
      data["nonce"] === this.nonce
    ) {
      this.waiter?.(data["kind"], data["data"]);
    }
  };

  send<K extends Kind>(kind: K, data: Data[K]): void {
    this.peer.postMessage(
      { protocol: "rime-recovery-v1", nonce: this.nonce, kind, data },
      this.origin,
    );
  }

  wait<K extends Kind>(kind: K): Promise<Data[K]> {
    if (this.waiter || this.accepted.has(kind) || this.abort.signal.aborted)
      return Promise.reject(new Error("recovery_channel"));
    const outcome = Promise.withResolvers<Data[K]>();
    const abort = () => {
      outcome.reject(new Error("recovery_channel"));
    };
    const timer = window.setTimeout(abort, 15 * 60 * 1000);
    this.abort.signal.addEventListener("abort", abort, { once: true });
    this.waiter = (actual, value) => {
      if (actual === "failure" && validate.failure(value)) abort();
      if (actual === kind && validate[kind](value)) {
        this.accepted.add(kind);
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated for this kind above
        outcome.resolve(value as Data[K]);
      }
    };
    return outcome.promise.finally(() => {
      window.clearTimeout(timer);
      this.abort.signal.removeEventListener("abort", abort);
      this.waiter = undefined;
    });
  }

  close(): void {
    this.abort.abort();
  }
}
