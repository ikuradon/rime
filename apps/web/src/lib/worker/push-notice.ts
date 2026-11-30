import {
  NotificationArbiter,
  type Candidate,
  type CommonReason,
  type Effect,
  type Event,
  type Request,
} from "./notification-arbiter.ts";

const empty = () => {};

function waitForNotice() {
  let resolve = empty;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export interface NoticeLease {
  signal: AbortSignal;
  check: () => void;
}

export interface PreparedNotice {
  show(request: Readonly<Request>): Promise<boolean>;
  reserve?(by: number, request: Readonly<Request>): Promise<void>;
  cancel(): Promise<void>;
}

type Prepare = (lease: NoticeLease) => Promise<PreparedNotice | CommonReason>;

interface PushNoticeEffects {
  common(request: Readonly<Request>): Promise<boolean>;
  reserveCommon(by: number, request: Readonly<Request>): Promise<void>;
  closeLegacy(by: number): Promise<boolean>;
  waitOver(effect: Extract<Effect, { type: "wait-over" }>): void;
  shown(effect: Extract<Effect, { type: "shown" }>): void;
  diagnose(
    effect: Extract<Effect, { type: "legacy-exception" | "legacy-excess" | "r2d-late" }>,
  ): void;
}

export class PushNotice {
  readonly #arbiter: NotificationArbiter;
  readonly #wait = waitForNotice();
  readonly waiting = this.#wait.promise;
  readonly #candidates = new Map<string, Prepare>();
  readonly #finalWork = new Set<Promise<unknown>>();
  readonly #leases = new Map<number, AbortController>();
  readonly #prepared = new Map<string, PreparedNotice>();
  readonly #retried = new Set<string>();
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    push: string,
    startedAt: number,
    jobEndsAt: number,
    private readonly effects: PushNoticeEffects,
  ) {
    this.#arbiter = new NotificationArbiter(push, startedAt, jobEndsAt);
    this.dispatch({ type: "preparing" });
  }

  candidate(kind: Candidate["kind"], prepare: Prepare, eligibleAfterCommon = false): void {
    const id = crypto.randomUUID();
    this.#candidates.set(id, prepare);
    this.dispatch({
      type: "candidate",
      candidate: { id, kind, preparation: 700, eligibleAfterCommon },
    });
  }

  get couldShowCommon(): boolean {
    const requests = this.#arbiter.requests;
    return (
      !requests.some(({ slot, result }) => slot === "T" && result === "shown") ||
      requests.some(({ slot, result }) => slot === "U" && result === "pending")
    );
  }

  async settleFinal(): Promise<void> {
    // A U result can start an E2 lease while the push wait is being resolved.
    // oxlint-disable-next-line eslint/no-await-in-loop -- new work can follow settlement
    while (this.#finalWork.size > 0) await Promise.allSettled(this.#finalWork);
  }

  #track(candidate: Candidate | undefined, work: Promise<unknown>): void {
    if (candidate === undefined || candidate.kind === "general") return;
    this.#finalWork.add(work);
    void work
      .finally(() => {
        this.#finalWork.delete(work);
      })
      .catch(() => {});
  }

  dispatch(event: Event): readonly Effect[] {
    const effects = this.#arbiter.dispatch(Date.now(), event);
    for (const effect of effects) this.#perform(effect);
    return effects;
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- dispatch each arbiter effect in order
  #perform(effect: Effect): void {
    switch (effect.type) {
      case "recheck":
        clearTimeout(this.#timer);
        if (effect.at !== undefined)
          this.#timer = setTimeout(
            () => {
              this.dispatch({ type: "timer" });
            },
            Math.max(0, effect.at - Date.now()),
          );
        break;
      case "prepare":
        this.#track(effect.candidate, this.#prepare(effect));
        break;
      case "release":
        this.#leases.get(effect.generation)?.abort();
        break;
      case "discard":
        this.#retried.delete(effect.candidate.id);
        this.#candidates.delete(effect.candidate.id);
        break;
      case "show": {
        const { request } = effect;
        const prepared =
          request.candidate === undefined ? undefined : this.#prepared.get(request.candidate.id);
        const operation =
          request.slot === "U"
            ? this.effects.common(request)
            : (prepared?.show(request) ?? Promise.resolve(false));
        this.#track(request.candidate, operation);
        void operation.then(
          (shown) => {
            this.dispatch({ type: "result", id: request.id, result: shown ? "shown" : "rejected" });
            return shown;
          },
          () => {
            this.dispatch({ type: "result", id: request.id, result: "rejected" });
          },
        );
        break;
      }
      case "wait-over":
        this.effects.waitOver(effect);
        this.#wait.resolve();
        break;
      case "shown":
        this.effects.shown(effect);
        break;
      case "close-legacy":
        void this.effects.closeLegacy(effect.by).then(
          (cleared) => {
            this.dispatch({ type: "migration-close", cleared });
            return cleared;
          },
          () => {
            this.dispatch({ type: "migration-close", cleared: false });
          },
        );
        break;
      case "legacy-exception":
      case "legacy-excess":
      case "r2d-late":
        this.effects.diagnose(effect);
        break;
      case "reserve": {
        const { request, by } = effect;
        if (request.slot === "U") void this.effects.reserveCommon(by, request);
        else if (request.candidate !== undefined)
          void this.#prepared.get(request.candidate.id)?.reserve?.(by, request);
        break;
      }
      case "shorten-lease":
      case "reservation":
        // Lease checks use the arbiter's current deadline.
        break;
    }
  }

  async #prepare({ candidate, generation }: Extract<Effect, { type: "prepare" }>): Promise<void> {
    const controller = new AbortController();
    this.#leases.set(generation, controller);
    const check = () => {
      if (!this.#arbiter.ownsLease(generation, Date.now())) controller.abort();
      controller.signal.throwIfAborted();
    };
    const abandon = (reason: CommonReason) => {
      const retry =
        candidate.eligibleAfterCommon === true &&
        (reason === "unknown" || reason === "blocked") &&
        !this.#retried.has(candidate.id);
      if (retry) this.#retried.add(candidate.id);
      this.dispatch({ type: "abandon", generation, reason, retry });
    };
    try {
      const value = await this.#candidates.get(candidate.id)?.({
        signal: controller.signal,
        check,
      });
      if (value === undefined || typeof value === "string") {
        abandon(value ?? "unsafe");
        return;
      }
      let issued = false;
      try {
        check();
        this.#prepared.set(candidate.id, value);
        issued = this.dispatch({ type: "prepared", generation }).some(
          (effect) => effect.type === "show" && effect.request.candidate?.id === candidate.id,
        );
      } finally {
        this.#prepared.delete(candidate.id);
        if (!issued) await value.cancel();
      }
    } catch {
      abandon("unsafe");
    } finally {
      this.#leases.delete(generation);
    }
  }
}
