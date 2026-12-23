// oxlint-disable eslint/no-await-in-loop, eslint/max-lines -- one polling loop owns the attempt from commitment to verification
import type { PairingKind } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import type {
  PairingPin,
  SasAttempt,
  SasMessage,
  SasRecipient,
  SasSource,
} from "../account/wasm.ts";
import { Deadline, ENROLLMENT_MS } from "./deadline.ts";
import { shownEmoji, type ShownEmoji } from "./emoji.ts";
import { ClockFailure } from "./clock-failure.ts";
import { CreateIncomplete } from "./create-incomplete.ts";
import { CreateUnconfirmed } from "./create-unconfirmed.ts";
import type { PairingRelay, RelayMessage } from "./relay.ts";

/**
 * Relay polling pace. Each device reads the mailbox once per `POLL_MS`, so two devices make about
 * 60 requests a minute together plus a handful of POSTs, below the 150 a minute that fits the
 * relay's per-source limit of 180 (I4b review F4). A rate-limit answer waits `retry_after_ms`.
 */
export const POLL_MS = 2000;
const MAX_BACKOFF_MS = 10_000;

export type SasPhase =
  /** D2 has not yet put its commitment on the relay. */
  | "publishing"
  /** Waiting for the other device's next message. */
  | "waiting"
  /** The seven emoji are shown; the user has not answered. */
  | "comparing"
  /** This user said they match; the other device's MAC has not arrived. */
  | "waiting-mac"
  /** Both approvals are in and verified. */
  | "verified"
  | "aborted";

/**
 * Why an attempt ended. Each names only what this device verified (architecture 5, L73).
 * `cancelled`: this user said no or cancelled. `mismatch`: a verification, order or
 * retransmission check of the other device's values failed. `local-incomplete`: this device's
 * own confirmation or finish threw. `expired`: the 10-minute local limit.
 * `relay-closed`: the relay answered that the mailbox ended or never existed.
 * `local-preparation-failed`: before the create was sent, this device could not finish it
 * (record, signing, a check). `local-failed`: the same for a later request.
 * `publish-unconfirmed`: the create may have been sent; no answer could be verified.
 * `exchange-unconfirmed`: a later request ended without an answer that could be verified.
 * `clock-failed`: the clock sync that a 401 starts failed (not the mailbox's state).
 * `publish-incomplete`: the create ended with an exception whose source this device cannot tell.
 * `publish-rate-limited`, `relay-rejected`: the relay answered with that error.
 * `closed`: this tab's generation closed (switch, cancel elsewhere, reload).
 */
export type AbortReason =
  | "cancelled"
  | "peer-cancelled"
  | "mismatch"
  | "local-incomplete"
  | "expired"
  | "relay-closed"
  | "local-preparation-failed"
  | "local-failed"
  | "publish-unconfirmed"
  | "exchange-unconfirmed"
  | "clock-failed"
  | "publish-incomplete"
  | "publish-rate-limited"
  | "relay-rejected"
  | "closed";

export interface SasView {
  phase: SasPhase;
  /** D2 only: the eight digits to type on the other device, while it waits for that device. */
  code: string | undefined;
  /** Seven entries, shown only while comparing or after. */
  emoji: ShownEmoji[] | undefined;
  reason: AbortReason | undefined;
}

export type SasOutcome =
  | {
      ok: true;
      handle: SasSource | SasRecipient;
      /** The 15 minutes that follow this device's own finish (architecture 4.5.2 table). */
      enrollment: Deadline;
    }
  | { ok: false; reason: AbortReason };

export interface DriverOptions {
  role: "d1" | "d2";
  sid: string;
  /** D2 only. Shown on the screen and kept nowhere else (docs/sas-code.md 7.5). */
  code?: string;
  attempt: SasAttempt;
  /** commit2 for D2, commit1 for D1. */
  first: SasMessage;
  /** D2 only: a verified retained A. The handle then accepts only B for it (4.5.3). */
  pin?: PairingPin;
  relay: PairingRelay;
  cancelRelay(): Promise<void>;
  abortTraffic(): void;
  deadline: Deadline;
  /** Checks this tab still owns the open generation. */
  guard: () => Promise<void>;
  acceptExpiry: (receivedRemaining: number) => void;
  signal: AbortSignal;
  onView?: (view: SasView) => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

interface Pending {
  kind: PairingKind;
  value: Uint8Array;
  delivered: boolean;
}

export function waitForSasPoll(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((done) => {
    const timer = setTimeout(finish, ms);
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      done();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

const PEER: Record<"d1" | "d2", "d1" | "d2"> = { d1: "d2", d2: "d1" };

/**
 * Drives one SAS attempt over the relay (architecture 4.5.2). The wasm handle owns every
 * cryptographic rule; this class only moves messages, keeps the sendable ones for identical
 * retransmission, and stops. Any failed check closes the whole attempt: nothing is retried with
 * a different value, and the relay's say-so never starts or confirms anything.
 */
export class SasDriver {
  private attempt: SasAttempt | undefined;
  private pin: PairingPin | undefined;
  private readonly outbox = new Map<PairingKind, Pending>();
  private phase: SasPhase;
  private emoji: ShownEmoji[] | undefined;
  private reason: AbortReason | undefined;
  private localConfirmed = false;
  private peerConfirmed = false;
  private conflicts = 0;
  private outcome: SasOutcome | undefined;
  private settled = Promise.withResolvers<SasOutcome>();
  private stopped = false;
  private running = false;
  private readonly halt = new AbortController();
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(private readonly options: DriverOptions) {
    this.attempt = options.attempt;
    this.pin = options.pin;
    this.sleep = options.sleep ?? waitForSasPoll;
    this.phase = options.role === "d1" ? "waiting" : "publishing";
    this.queue(options.first);
    this.emit();
  }

  /** Resolves with the verified handle, or the reason the attempt ended. */
  result(): Promise<SasOutcome> {
    return this.settled.promise;
  }

  /** Milliseconds left of this device's 10 minutes (for the countdown). */
  remainingMs(): number {
    return this.options.deadline.remainingMs();
  }

  /** Starts the polling loop. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.options.signal.addEventListener("abort", this.onAbort, { once: true });
    if (this.options.signal.aborted) this.stop();
    void this.loop();
  }

  private readonly onAbort = (): void => {
    this.stop();
  };

  private emit(): void {
    this.options.onView?.({
      phase: this.phase,
      code: this.phase === "waiting" ? this.options.code : undefined,
      emoji: this.emoji,
      reason: this.reason,
    });
  }

  private queue(message: SasMessage): void {
    try {
      this.outbox.set(message.kind, {
        kind: message.kind,
        value: Uint8Array.from(message.value),
        delivered: false,
      });
    } finally {
      message.free();
    }
  }

  // ---- user actions ----

  /** The user says all seven match. Issues this device's MAC only inside the 10 minutes. */
  async confirm(): Promise<void> {
    // A closed generation is an error for the caller; an attempt that already ended is a no-op.
    await this.options.guard();
    if (this.phase !== "comparing" || this.attempt === undefined) return;
    if (this.options.deadline.expired()) {
      this.abort("expired");
      return;
    }
    try {
      this.queue(this.attempt.confirmLocal());
    } catch {
      // A local exception: nothing here shows that the other device's values differ.
      this.abort("local-incomplete");
      return;
    }
    this.localConfirmed = true;
    this.phase = "waiting-mac";
    this.emit();
    this.tryFinish();
  }

  /** The user says they do not match. */
  reject(): void {
    this.abort("cancelled", true);
  }

  /** Ends the attempt for a switch or cancel. The caller closes the generation first. */
  stop(): void {
    this.options.signal.removeEventListener("abort", this.onAbort);
    if (this.outcome === undefined) this.abort("closed");
    this.stopped = true;
    this.halt.abort();
    this.options.abortTraffic();
    this.outbox.clear();
  }

  // ---- loop ----

  private async loop(): Promise<void> {
    let delay = POLL_MS;
    while (!this.stopped && (this.outcome === undefined || this.outcome.ok)) {
      try {
        await this.options.guard();
        if (this.outcome === undefined && this.options.deadline.expired()) {
          this.abort("expired", true);
          break;
        }
        await this.step();
        delay = POLL_MS;
      } catch (error) {
        if (this.options.signal.aborted || this.stopped) {
          if (this.outcome === undefined) this.abort("closed");
          break;
        }
        const next = this.classify(error, delay);
        if (next === undefined) break;
        delay = next;
      }
      if (this.outcome !== undefined && (this.allDelivered() || this.options.deadline.expired())) {
        break;
      }
      const signal = AbortSignal.any([this.options.signal, this.halt.signal]);
      // oxlint-disable-next-line eslint/no-await-in-loop
      await this.sleep(delay, signal);
      if (signal.aborted) {
        if (this.outcome === undefined) this.abort("closed");
        break;
      }
    }
    this.outbox.clear();
  }

  private allDelivered(): boolean {
    return [...this.outbox.values()].every((pending) => pending.delivered);
  }

  private async step(): Promise<void> {
    // D2's mailbox does not exist until its commitment is accepted, so that goes first. Otherwise
    // read and process before sending: a send that keeps failing must not stop us reading the
    // other device's messages (a one-way cut).
    if (this.outbox.get("commit2")?.delivered === false) await this.flush();
    if (this.outcome !== undefined) {
      await this.flush();
      return;
    }
    const view = await this.options.relay.read();
    // The answer may come back after the generation closed or the 10 minutes ended.
    await this.options.guard();
    if (this.outcome === undefined && this.options.deadline.expired()) {
      this.abort("expired", true);
      return;
    }
    this.options.acceptExpiry(view.receivedRemaining);
    if (this.options.deadline.expired()) {
      this.abort("relay-closed");
      return;
    }
    this.process(view.messages);
    await this.flush();
  }

  /** Delivers every unsent message. A message is retried unchanged until the relay accepts it. */
  private async flush(): Promise<void> {
    for (const pending of this.outbox.values()) {
      if (pending.delivered) continue;
      // Nothing is sent once this device's 10 minutes are over, not even a retransmission.
      if (this.options.deadline.expired()) return;
      // oxlint-disable-next-line eslint/no-await-in-loop
      await this.options.guard();
      if (this.options.deadline.expired() || this.stopped || this.outcome?.ok === false) return;
      if (pending.kind === "commit2") {
        // oxlint-disable-next-line eslint/no-await-in-loop
        await this.options.relay.create(pending.value);
        if (this.phase === "publishing") {
          this.phase = "waiting";
          this.emit();
        }
      } else {
        // oxlint-disable-next-line eslint/no-await-in-loop
        await this.options.relay.post(pending.kind, pending.value);
      }
      pending.delivered = true;
    }
  }

  private process(messages: RelayMessage[]): void {
    const peer = PEER[this.options.role];
    for (const message of messages) {
      if (message.role !== peer || this.outcome !== undefined || this.attempt === undefined)
        continue;
      if (message.kind === "cancel") {
        this.abort("peer-cancelled");
        return;
      }
      if (this.options.deadline.expired()) {
        this.abort("expired", true);
        return;
      }
      try {
        const reply = this.attempt.receive(this.options.sid, message.kind, message.value);
        if (reply !== undefined) this.queue(reply);
        if (message.kind === "confirm1" || message.kind === "confirm2") this.peerConfirmed = true;
      } catch {
        // The wasm handle closes itself on any failed check; abort releases the wrapper.
        this.abort("mismatch", true);
        return;
      }
      this.showEmoji();
    }
    this.tryFinish();
  }

  private showEmoji(): void {
    if (this.emoji !== undefined || this.attempt === undefined) return;
    try {
      this.emoji = shownEmoji(this.attempt.emojiIndices());
    } catch {
      // The peer's opening has not been verified yet.
      return;
    }
    this.phase = "comparing";
    this.emit();
  }

  private tryFinish(): void {
    if (
      this.outcome !== undefined ||
      this.attempt === undefined ||
      !this.localConfirmed ||
      !this.peerConfirmed
    ) {
      return;
    }
    if (this.options.deadline.expired()) {
      this.abort("expired");
      return;
    }
    const attempt = this.attempt;
    this.attempt = undefined;
    const pin = this.pin;
    this.pin = undefined;
    try {
      const handle = pin === undefined ? attempt.finish() : attempt.finishWithPin(pin);
      this.phase = "verified";
      const enrollment = new Deadline(ENROLLMENT_MS);
      for (const kind of this.outbox.keys()) {
        if (kind !== "confirm1" && kind !== "confirm2") this.outbox.delete(kind);
      }
      this.finish({ ok: true, handle, enrollment });
    } catch {
      // Both MACs were verified before this; the handle's own exception (its state, or a retained
      // A pin it cannot bind) does not show that the compared values differ.
      this.abort("local-incomplete");
    }
  }

  private finish(outcome: SasOutcome): void {
    this.outcome = outcome;
    this.emit();
    this.settled.resolve(outcome);
  }

  private abort(reason: AbortReason, notify = false): void {
    if (this.outcome !== undefined) return;
    const attempt = this.attempt;
    this.attempt = undefined;
    attempt?.free();
    this.pin?.free();
    this.pin = undefined;
    this.phase = "aborted";
    this.reason = reason;
    this.emoji = undefined;
    this.outbox.clear();
    this.options.abortTraffic();
    const outcome = { ok: false, reason } as const;
    this.outcome = outcome;
    this.emit();
    if (notify && !this.options.deadline.expired()) {
      // Best effort: nothing else depends on this arriving.
      void this.options
        .cancelRelay()
        .catch(() => {})
        .finally(() => {
          this.settled.resolve(outcome);
        });
    } else {
      this.settled.resolve(outcome);
    }
  }

  /**
   * The reason for a failure without a relay answer this device could verify, or undefined for a
   * relay answer or a lost connection.
   */
  private unanswered(error: unknown): AbortReason | undefined {
    const publishing = this.phase === "publishing";
    // The create's publication was recorded and its PUT may have gone out. The record keeps
    // counting it for the wait before the next create.
    if (error instanceof CreateUnconfirmed) return "publish-unconfirmed";
    if (error instanceof CreateIncomplete) return "publish-incomplete";
    // While publishing, the create wraps every exception after its record, so this one came
    // before anything was sent (the record's transaction, a check). Later, a time limit or
    // another exception leaves the request's outcome unknown.
    if (!(error instanceof ApiFailure))
      return publishing ? "local-preparation-failed" : "exchange-unconfirmed";
    // An answer this device could not read is not a refusal.
    if (error.code === "invalid_response")
      return publishing ? "publish-unconfirmed" : "exchange-unconfirmed";
    if (error.status !== undefined || error.code === "network") return undefined;
    // This device's own check before transport: signing, the record, the generation, the 10 minutes.
    if (this.options.deadline.expired()) return "expired";
    return publishing ? "local-preparation-failed" : "local-failed";
  }

  /**
   * Ends the attempt after a failed request. The decision is the caller's; this only picks what the
   * screen may say. An earlier create that may have reached the relay stays the reason for a later
   * failure on this device or of the clock sync, and the clock sync's answer is not the mailbox's.
   */
  private end(reason: AbortReason, error: unknown): void {
    const clock = error instanceof ClockFailure;
    if (
      this.phase === "publishing" &&
      this.options.relay.createUnconfirmed &&
      (clock || reason === "local-preparation-failed" || reason === "publish-incomplete")
    )
      this.abort("publish-unconfirmed");
    else this.abort(clock ? "clock-failed" : reason);
  }

  /** Returns the next delay, or undefined when the loop must end. */
  private classify(error: unknown, delay: number): number | undefined {
    const unanswered = this.unanswered(error);
    if (unanswered !== undefined || !(error instanceof ApiFailure)) {
      this.end(unanswered ?? "exchange-unconfirmed", error);
      return undefined;
    }
    const code = error.code;
    const publishing = this.phase === "publishing";
    if (publishing && (error.status === 429 || code === "rate_limited")) {
      this.end("publish-rate-limited", error);
      return undefined;
    }
    if (code === "rate_limited") {
      return Math.min(Math.max(error.retry_after_ms ?? delay, POLL_MS), 60_000);
    }
    if (["network", "unavailable", "internal"].includes(code)) {
      return Math.min(delay * 2, MAX_BACKOFF_MS);
    }
    if (code === "conflict") {
      // The other device may have cancelled; the next read shows it. A second conflict ends it.
      this.conflicts += 1;
      if (this.conflicts < 2) return POLL_MS;
      this.end("relay-rejected", error);
      return undefined;
    }
    // not_found: the mailbox ended or was never ours. Anything else: the relay refused us.
    if (this.outcome === undefined)
      this.end(code === "not_found" ? "relay-closed" : "relay-rejected", error);
    return undefined;
  }
}
