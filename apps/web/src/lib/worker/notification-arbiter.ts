/* oxlint-disable eslint/max-lines -- keep arbitration rules and effect contracts together */
// This module never starts I/O. The caller serializes events for one push,
// executes effects outside the transition, and feeds results back with their IDs.
export const NOTICE_BUDGET = 1500;
export const NOTICE_DEADLINE = 2500;
const FALLBACK_DELAY = 350;
const RESPONSE_WINDOW = 200;
const ATTEMPT_LIMIT = 3;
// Reserve a fallback turn plus the response window already used by E1.
const MIGRATION_RESPONSE_RESERVE = FALLBACK_DELAY + RESPONSE_WINDOW;
// Two bounded reads, before the close and to confirm its result.
const MIGRATION_CLOSE_BUDGET = 500;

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
  candidate?: Candidate | undefined;
  reason?: CommonReason | undefined;
  overlap?: "E1" | "E2" | undefined;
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
  | { type: "migration"; wouldAddThird: boolean; inheritedExcess?: boolean }
  | { type: "migration-close"; cleared: boolean }
  | { type: "invalid" | "end" | "timer" };

export type Effect =
  | { type: "show"; request: Readonly<Request> }
  | { type: "reserve"; request: Readonly<Request>; by: number }
  | { type: "prepare"; candidate: Candidate; generation: number; by: number }
  | { type: "shorten-lease"; generation: number; by: number }
  | { type: "release"; candidate: Candidate; generation: number }
  | { type: "discard"; candidate: Candidate }
  | { type: "shown"; request: Readonly<Request>; late: boolean }
  | { type: "wait-over"; status: "shown" | "pending" | "unshown"; reason?: "legacy-excess" }
  | { type: "recheck"; at: number | undefined }
  | { type: "close-legacy"; by: number }
  | { type: "legacy-exception" }
  | { type: "legacy-excess"; code: "notice-legacy-overlap"; push: string; at: number }
  | { type: "reservation"; id: string; result: "stored" | "rejected" | "timeout" }
  | { type: "r2d-late" };

interface Lease {
  candidate: Candidate;
  generation: number;
  by: number;
  overlap?: "E1" | "E2" | undefined;
}

export class NotificationArbiter {
  readonly deadline: number;
  readonly #budget: number;
  readonly #requests: Record<Slot, Request[]> = { T: [], U: [] };
  #effects: Effect[] = [];
  #general: Candidate | undefined;
  #final: Candidate | undefined;
  #lease: Lease | undefined;
  #generation = 0;
  #common: CommonReason | undefined;
  #fallbackAt: number | undefined;
  #preparing = false;
  #blocked = false;
  #foreground = false;
  #valid = true;
  #waitOver = false;
  #ended = false;
  #usedE1 = false;
  #overlapping = false;
  #usedE2 = false;
  #lastRejected: Slot | undefined;
  #migration: "clear" | "needs-close" | "closing" | "cannot-close" = "clear";
  #migrationBy: number | undefined;
  #inheritedExcess = false;

  constructor(
    readonly push: string,
    readonly startedAt: number,
    readonly jobEndsAt: number,
  ) {
    this.deadline = startedAt + NOTICE_DEADLINE;
    this.#budget = startedAt + NOTICE_BUDGET;
  }

  get requests(): readonly Readonly<Request>[] {
    return [...this.#requests.T, ...this.#requests.U].map((request) => Object.assign({}, request));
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

  // oxlint-disable-next-line eslint/max-lines-per-function -- handle every event before choosing another owner
  dispatch(now: number, event: Event): readonly Effect[] {
    this.#effects = [];
    if (this.#ended) return this.#effects;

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
        return this.#effects;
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
          this.#lastRejected = request.slot;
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
        this.#finishUnshownWait(now);
        this.#effects.push({ type: "recheck", at: undefined });
        return this.#effects;
      case "migration":
        if (event.wouldAddThird) {
          if (this.#migration === "clear") this.#migration = "needs-close";
        } else {
          this.#migration = "clear";
          this.#migrationBy = undefined;
        }
        this.#inheritedExcess = event.inheritedExcess === true;
        break;
      case "migration-close":
        if (
          event.cleared &&
          this.#legacyExcessBlocksU() &&
          this.#lease &&
          !this.#last("U") &&
          !this.#success("T")
        ) {
          // A late confirmation makes the first U available again. Recheck
          // the existing lease against its reserve before choosing an owner.
          const by = this.#firstCommonReserve();
          if (by < this.#lease.by) {
            this.#lease.by = by;
            this.#effects.push({ type: "shorten-lease", generation: this.#lease.generation, by });
          }
        }
        if (event.cleared || this.#migration === "closing") {
          this.#migration = event.cleared ? "clear" : "cannot-close";
          this.#migrationBy = undefined;
        }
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

    if (this.#migrationBy !== undefined && now >= this.#migrationBy) {
      this.#migration = "cannot-close";
      this.#migrationBy = undefined;
    }
    this.#choose(now, this.#lastRejected);
    if (now >= this.deadline) {
      this.#finishUnshownWait(now);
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

  #eligibleT(now: number): Candidate | undefined {
    if (
      !this.#valid ||
      this.#blocked ||
      this.#foreground ||
      this.#pending("T") ||
      this.#requests.T.length === ATTEMPT_LIMIT ||
      now >= this.jobEndsAt
    )
      return undefined;

    const candidate = this.#final ?? (now < this.deadline ? this.#general : undefined);
    if (
      !candidate ||
      this.#requests.T.some((r) => r.result === "shown" && r.candidate?.id === candidate.id)
    )
      return undefined;
    if (candidate.kind === "general" && this.#success("T")) return undefined;
    return candidate;
  }

  #eligibleU(now: number) {
    return (
      now < this.deadline &&
      !this.#legacyExcessBlocksU() &&
      !this.#pending("U") &&
      !this.#success("U") &&
      this.#requests.U.length < ATTEMPT_LIMIT
    );
  }

  #legacyExcessBlocksU() {
    return (
      this.#inheritedExcess && (this.#migration === "closing" || this.#migration === "cannot-close")
    );
  }

  #leaseUntil(now: number, candidate: Candidate) {
    const beforeDeadline = now < this.deadline;
    let cap = this.jobEndsAt;
    if (beforeDeadline) {
      cap = this.deadline;
      const closeFailed = this.#inheritedExcess && this.#migration === "cannot-close";
      if (!this.#last("U") && !this.#success("T") && !closeFailed) cap = this.#firstCommonReserve();
      else if (this.#last("U")?.result === "rejected" && this.#eligibleU(now)) cap -= 1;
    }
    return Math.min(cap, this.jobEndsAt, now + candidate.preparation);
  }

  #firstCommonReserve() {
    return this.deadline - 400;
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- keep slot priority visible in one decision
  #choose(now: number, rejected?: Slot) {
    const pendingT = this.#pending("T");
    const pendingU = this.#pending("U");
    const shownT = this.#success("T");
    const shownU = this.#success("U");
    const candidate = this.#eligibleT(now);
    const canPrepare = candidate !== undefined && this.#leaseUntil(now, candidate) > now;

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
        candidate.eligibleAfterCommon === true &&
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
      // The first attempt to open U can itself discover that this would add
      // a fourth instance. Re-evaluate the replacement lease with U blocked.
      if (this.#legacyExcessBlocksU() && candidate && this.#leaseUntil(now, candidate) > now) {
        this.#lend(now, candidate);
      }
    } else if (canPrepare) {
      this.#lend(now, candidate);
    }
  }

  #e1At(request: Request) {
    const normal = Math.min(
      request.at + 600,
      Math.max(request.at + RESPONSE_WINDOW, this.deadline - RESPONSE_WINDOW),
    );
    const other = this.#last(request.slot === "T" ? "U" : "T");
    if (other?.result === "rejected") {
      // After an explicit rejection we already gave the other slot priority.
      // Leave a new in-flight request a turn to settle, and preserve time for
      // the retry if the remaining window has no room for the usual hold.
      return Math.min(normal, Math.max(request.at + 1, this.deadline - RESPONSE_WINDOW));
    }
    return normal;
  }

  #offerU(now: number, reason: CommonReason, overlap?: "E1") {
    if (this.#migration === "needs-close") {
      this.#migration = "closing";
      this.#migrationBy = Math.min(
        now + MIGRATION_CLOSE_BUDGET,
        Math.max(now, this.deadline - MIGRATION_RESPONSE_RESERVE),
      );
      this.#effects.push({ type: "close-legacy", by: this.#migrationBy });
      if (this.#migrationBy > now) return;
      this.#migration = "cannot-close";
      this.#migrationBy = undefined;
    }
    if (this.#migration === "closing") return;
    if (this.#migration === "cannot-close") {
      if (this.#inheritedExcess) return;
      this.#effects.push({ type: "legacy-exception" });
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
    this.#lastRejected = undefined;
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

  #finishUnshownWait(now: number) {
    if (this.#waitOver) return;
    if (this.#pending("T") || this.#pending("U")) {
      this.#finishWait("pending");
    } else if (this.#inheritedExcess && this.#migration === "cannot-close") {
      this.#waitOver = true;
      this.#effects.push(
        { type: "legacy-excess", code: "notice-legacy-overlap", push: this.push, at: now },
        { type: "wait-over", status: "unshown", reason: "legacy-excess" },
      );
    } else {
      this.#finishWait("unshown");
    }
  }

  #nextTimer(now: number) {
    const pending = this.#pending("T") ?? this.#pending("U");
    const e1 = pending && !this.#usedE1 ? this.#e1At(pending) : undefined;
    const q = this.#fallbackAt === undefined ? undefined : this.#fallbackAt + FALLBACK_DELAY;
    const next = Math.min(
      ...[this.#budget, q, e1, this.#lease?.by, this.#migrationBy, this.deadline].filter(
        (at): at is number => at !== undefined && at > now,
      ),
    );
    return Number.isFinite(next) ? next : undefined;
  }
}

export interface NoticeInstance {
  id: string;
  push?: string | undefined;
  slot: Slot | "legacy";
}

export interface NoticeOverlap {
  code: "notice-overlap" | "notice-legacy-overlap";
  instances: readonly NoticeInstance[];
  start: number;
  end?: number;
}

// Feed this reducer observations for a single job, including legacy IDs.
// The caller resolves ownership from the push ledger before reporting an
// observation and persists active across push, tick, and later SW wakes.
export function observeNoticeOverlap(
  active: NoticeOverlap | undefined,
  now: number,
  visible: readonly NoticeInstance[],
): { active: NoticeOverlap | undefined; records: readonly NoticeOverlap[] } {
  if (visible.length < 2) {
    return { active: undefined, records: active ? [{ ...active, end: now }] : [] };
  }
  const fresh = visible.filter(
    ({ id }) => active?.instances.some((instance) => instance.id === id) !== true,
  );
  if (active && fresh.length === 0) return { active, records: [] };
  const next: NoticeOverlap = {
    code:
      active?.code === "notice-legacy-overlap" || visible.some(({ slot }) => slot === "legacy")
        ? "notice-legacy-overlap"
        : "notice-overlap",
    instances: [
      ...(active?.instances ?? []),
      ...fresh.map(({ id, slot, push }) => ({ id, slot, push })),
    ],
    start: active?.start ?? now,
  };
  return { active: next, records: [next] };
}
