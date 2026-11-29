// This module never starts I/O. The caller serializes events for one push,
// executes effects outside the transition, and feeds results back with their IDs.
export const NOTICE_BUDGET = 1500;
export const NOTICE_DEADLINE = 2500;
const FALLBACK_DELAY = 350;
const ATTEMPT_LIMIT = 3;

export type Slot = "T" | "U";
export type CommonReason =
  | "intent"
  | "unknown"
  | "blocked"
  | "slow"
  | "lease-expired"
  | "unsafe"
  | "rejected"
  | "overlap";

export interface Candidate {
  id: string;
  kind: "general" | "approval" | "automatic";
  // Upper bound for sending preparation after entering the tag queue.
  preparation: 350 | 700;
  eligibleAfterCommon?: boolean;
}

export interface Request {
  id: string;
  push: string;
  slot: Slot;
  at: number;
  candidate?: Candidate;
  reason?: CommonReason;
  overlap?: "E1" | "E2";
  result: "pending" | "shown" | "rejected";
}

export type Event =
  | { type: "fallback"; preparing: boolean }
  | { type: "candidate"; candidate: Candidate }
  | { type: "common"; reason: CommonReason }
  | { type: "foreground" }
  | { type: "prepared"; generation: number }
  | { type: "abandon"; generation: number; reason: "unknown" | "unsafe" | "blocked" }
  | { type: "blocked"; value: boolean }
  | { type: "reservation"; id: string; result: "stored" | "rejected" | "timeout" }
  | { type: "result"; id: string; result: "shown" | "rejected" }
  | { type: "migration"; wouldAddThird: boolean }
  | { type: "migration-close"; cleared: boolean }
  | { type: "invalid" | "end" | "timer" };

export type Effect =
  | { type: "show"; request: Readonly<Request> }
  | { type: "reserve"; request: Readonly<Request>; by: number }
  | { type: "prepare"; candidate: Candidate; generation: number; by: number }
  | { type: "release"; candidate: Candidate; generation: number }
  | { type: "discard"; candidate: Candidate }
  | { type: "shown"; request: Readonly<Request>; late: boolean }
  | { type: "wait-over"; status: "shown" | "pending" | "unshown" }
  | { type: "recheck"; at: number | undefined }
  | { type: "close-legacy"; by: number }
  | { type: "legacy-exception" }
  | { type: "reservation"; id: string; result: "stored" | "rejected" | "timeout" }
  | { type: "r2d-late" };

interface Lease {
  candidate: Candidate;
  generation: number;
  by: number;
  overlap?: "E1" | "E2";
}

export class NotificationArbiter {
  readonly deadline: number;
  readonly #budget: number;
  readonly #requests: Record<Slot, Request[]> = { T: [], U: [] };
  #effects: Effect[] = [];
  #general?: Candidate;
  #final?: Candidate;
  #lease?: Lease;
  #generation = 0;
  #common?: CommonReason;
  #fallbackAt?: number;
  #preparing = false;
  #blocked = false;
  #foreground = false;
  #valid = true;
  #waitOver = false;
  #ended = false;
  #usedE1 = false;
  #overlapping = false;
  #usedE2 = false;
  #migration: "clear" | "needs-close" | "closing" | "cannot-close" = "clear";

  constructor(
    readonly push: string,
    readonly startedAt: number,
    readonly jobEndsAt: number,
  ) {
    this.deadline = startedAt + NOTICE_DEADLINE;
    this.#budget = startedAt + NOTICE_BUDGET;
  }

  get requests(): readonly Readonly<Request>[] {
    return [...this.#requests.T, ...this.#requests.U].map((request) => ({ ...request }));
  }

  // Check immediately before irreversible preparation steps. A queued task can
  // outlive its lease even when its timer callback has not run yet.
  ownsLease(generation: number, now: number): boolean {
    return (
      this.#lease?.generation === generation &&
      now < this.#lease.by &&
      this.#valid &&
      !this.#ended &&
      !this.#foreground &&
      !this.#blocked
    );
  }

  dispatch(now: number, event: Event): readonly Effect[] {
    this.#effects = [];
    if (this.#ended) return this.#effects;

    let rejected: Slot | undefined;
    switch (event.type) {
      case "fallback":
        this.#startFallback(now, event.preparing);
        break;
      case "candidate": {
        const candidate = event.candidate;
        if (
          !this.#valid ||
          this.#foreground ||
          (candidate.kind === "general" &&
            (this.#last("T")?.candidate?.kind !== undefined || this.#final))
        ) {
          this.#effects.push({ type: "discard", candidate });
        } else if (candidate.kind === "general") {
          if (this.#general) this.#effects.push({ type: "discard", candidate: this.#general });
          this.#general = candidate;
        } else {
          if (this.#final && this.#final.id !== this.#lease?.candidate.id) {
            this.#effects.push({ type: "discard", candidate: this.#final });
          }
          this.#final = candidate;
        }
        break;
      }
      case "common":
        this.#common = event.reason;
        break;
      case "foreground":
        this.#foreground = true;
        this.#common = "intent";
        if (this.#last("U")) this.#effects.push({ type: "r2d-late" });
        this.#release();
        this.#discardCandidates();
        break;
      case "prepared":
        if (this.#lease && this.ownsLease(event.generation, now)) {
          const lease = this.#lease;
          this.#lease = undefined;
          this.#show(now, "T", lease.candidate, undefined, lease.overlap);
        }
        break;
      case "abandon":
        if (this.#lease?.generation === event.generation) {
          const candidate = this.#lease.candidate;
          this.#release();
          if (this.#general?.id === candidate.id) this.#general = undefined;
          if (this.#final?.id === candidate.id) this.#final = undefined;
          this.#common = event.reason;
        }
        break;
      case "blocked":
        this.#blocked = event.value;
        if (event.value) {
          this.#release();
          this.#common = "blocked";
        }
        break;
      case "reservation":
        this.#effects.push(event);
        break;
      case "result": {
        const request = [...this.#requests.T, ...this.#requests.U].find((r) => r.id === event.id);
        if (request?.result !== "pending") break;
        request.result = event.result;
        if (event.result === "shown") {
          this.#effects.push({
            type: "shown",
            request: { ...request },
            late: now >= this.deadline,
          });
          if (request.slot === "U") this.#release();
          this.#finishWait("shown");
        } else {
          rejected = request.slot;
        }
        break;
      }
      case "invalid":
        this.#valid = false;
        this.#release();
        this.#discardCandidates();
        break;
      case "end":
        this.#ended = true;
        this.#release();
        this.#discardCandidates();
        this.#finishWait(this.#pending("T") || this.#pending("U") ? "pending" : "unshown");
        this.#effects.push({ type: "recheck", at: undefined });
        return this.#effects;
      case "migration":
        this.#migration = event.wouldAddThird ? "needs-close" : "clear";
        break;
      case "migration-close":
        this.#migration = event.cleared ? "clear" : "cannot-close";
        break;
      case "timer":
        break;
    }

    if (now >= this.#budget && this.#fallbackAt === undefined) {
      this.#startFallback(this.#budget, this.#preparing);
    }
    if (this.#lease && now >= this.#lease.by) {
      this.#release();
      if (!this.#last("U")) this.#common = "lease-expired";
    }

    this.#choose(now, rejected);
    if (now >= this.deadline) {
      this.#finishWait(this.#pending("T") || this.#pending("U") ? "pending" : "unshown");
    }
    this.#effects.push({ type: "recheck", at: this.#nextTimer(now) });
    return this.#effects;
  }

  #startFallback(now: number, preparing: boolean) {
    this.#fallbackAt ??= now;
    this.#preparing = preparing;
  }

  #last(slot: Slot) {
    return this.#requests[slot].at(-1);
  }

  #pending(slot: Slot) {
    const last = this.#last(slot);
    return last?.result === "pending" ? last : undefined;
  }

  #success(slot: Slot) {
    return this.#requests[slot].find((request) => request.result === "shown");
  }

  #eligibleT(now: number) {
    if (
      !this.#valid ||
      this.#blocked ||
      this.#foreground ||
      this.#pending("T") ||
      this.#requests.T.length === ATTEMPT_LIMIT ||
      now >= this.jobEndsAt
    )
      return;

    const candidate = this.#final ?? (now < this.deadline ? this.#general : undefined);
    if (
      !candidate ||
      this.#requests.T.some((r) => r.result === "shown" && r.candidate?.id === candidate.id)
    )
      return;
    if (candidate.kind === "general" && this.#success("T")) return;
    return candidate;
  }

  #eligibleU(now: number) {
    return (
      now < this.deadline &&
      !this.#pending("U") &&
      !this.#success("U") &&
      this.#requests.U.length < ATTEMPT_LIMIT
    );
  }

  #leaseUntil(now: number, candidate: Candidate) {
    const beforeDeadline = now < this.deadline;
    const cap = beforeDeadline ? this.deadline - (this.#last("U") ? 0 : 400) : this.jobEndsAt;
    return Math.min(cap, now + candidate.preparation);
  }

  #choose(now: number, rejected?: Slot) {
    const pendingT = this.#pending("T");
    const pendingU = this.#pending("U");
    const shownT = this.#success("T");
    const shownU = this.#success("U");
    const candidate = this.#eligibleT(now);
    const canPrepare = candidate && this.#leaseUntil(now, candidate) > now;

    if (shownT || shownU) {
      if (shownT && !shownU && !pendingU && canPrepare && !this.#lease) {
        this.#lend(now, candidate);
      } else if (
        shownU &&
        !shownT &&
        !pendingT &&
        !this.#usedE2 &&
        canPrepare &&
        candidate.kind !== "general" &&
        candidate.eligibleAfterCommon &&
        (shownU.reason === "unknown" || shownU.reason === "blocked") &&
        !this.#lease
      ) {
        this.#lend(now, candidate, "E2");
      }
      if (this.#general) this.#effects.push({ type: "discard", candidate: this.#general });
      this.#general = undefined;
      return;
    }

    const canU = this.#eligibleU(now);
    if (this.#lease) return;
    if (pendingT || pendingU) {
      if (now >= this.deadline) return;
      const pending = pendingT ?? pendingU;
      if (!this.#overlapping && (this.#usedE1 || !pending || now < this.#e1At(pending))) return;
      if (pendingT && canU) this.#offerU(now, this.#common ?? "overlap", "E1");
      if (pendingU && canPrepare) this.#lend(now, candidate, "E1");
      return;
    }
    this.#overlapping = false;

    if (
      canPrepare &&
      (rejected === "U" ||
        !canU ||
        (!this.#common &&
          rejected !== "T" &&
          (this.#fallbackAt === undefined || now < this.#fallbackAt + FALLBACK_DELAY)))
    ) {
      this.#lend(now, candidate);
    } else if (
      canU &&
      (this.#common ||
        rejected === "T" ||
        (this.#fallbackAt !== undefined &&
          (!this.#preparing || now >= this.#fallbackAt + FALLBACK_DELAY)))
    ) {
      this.#offerU(now, this.#common ?? (rejected === "T" ? "rejected" : "slow"));
    } else if (canPrepare) {
      this.#lend(now, candidate);
    }
  }

  #e1At(request: Request) {
    return Math.min(request.at + 600, Math.max(request.at + 200, this.deadline - 200));
  }

  #offerU(now: number, reason: CommonReason, overlap?: "E1") {
    if (this.#migration === "needs-close") {
      this.#migration = "closing";
      this.#effects.push({ type: "close-legacy", by: this.deadline });
    }
    this.#show(now, "U", undefined, reason, overlap);
  }

  #lend(now: number, candidate: Candidate, overlap?: "E1" | "E2") {
    const lease = {
      candidate,
      overlap,
      generation: ++this.#generation,
      by: this.#leaseUntil(now, candidate),
    };
    if (overlap === "E1") {
      this.#usedE1 = true;
      this.#overlapping = true;
    }
    this.#lease = lease;
    this.#effects.push({ type: "prepare", ...lease });
  }

  #release() {
    if (!this.#lease) return;
    const { candidate, generation } = this.#lease;
    this.#effects.push({ type: "release", candidate, generation });
    this.#lease = undefined;
  }

  #show(
    now: number,
    slot: Slot,
    candidate?: Candidate,
    reason?: CommonReason,
    overlap?: "E1" | "E2",
  ) {
    const requests = this.#requests[slot];
    const request: Request = {
      id: `${this.push}:${slot}:${requests.length + 1}`,
      push: this.push,
      slot,
      candidate,
      reason,
      overlap,
      at: now,
      result: "pending",
    };
    if (overlap === "E1") {
      this.#usedE1 = true;
      this.#overlapping = true;
    }
    if (overlap === "E2") this.#usedE2 = true;
    requests.push(request);
    this.#effects.push({ type: "show", request: { ...request } });
    if (slot === "U" || candidate?.kind === "general") {
      this.#effects.push({ type: "reserve", request: { ...request }, by: now + 100 });
    }
  }

  #discardCandidates() {
    for (const candidate of [this.#general, this.#final]) {
      if (candidate) this.#effects.push({ type: "discard", candidate });
    }
    this.#general = undefined;
    this.#final = undefined;
  }

  #finishWait(status: "shown" | "pending" | "unshown") {
    if (this.#waitOver) return;
    this.#waitOver = true;
    this.#effects.push({ type: "wait-over", status });
  }

  #nextTimer(now: number) {
    const pending = this.#pending("T") ?? this.#pending("U");
    const e1 = pending && !this.#usedE1 ? this.#e1At(pending) : undefined;
    const q = this.#fallbackAt === undefined ? undefined : this.#fallbackAt + FALLBACK_DELAY;
    const next = Math.min(
      ...[this.#budget, q, e1, this.#lease?.by, this.deadline].filter(
        (at): at is number => at !== undefined && at > now,
      ),
    );
    return Number.isFinite(next) ? next : undefined;
  }
}
