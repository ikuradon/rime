// oxlint-disable eslint/max-classes-per-file -- the trial and the error its guard throws belong together
import {
  beginTrial,
  closeTrial,
  GateClosedError,
  PairingLease,
  type DbSource,
  type PairingRole,
  type TrialMode,
  type TrialRecord,
  type Writer,
} from "../storage/index.ts";
import type { ApiClient } from "../api/index.ts";
import { systemClocks, type Clocks } from "./deadline.ts";
import { acquirePairingLock, type PairingLock } from "./lock.ts";

/** The settling of an old registration may not hold the lock longer than this. */
export const CLEANUP_LIMIT_MS = 20_000;
/** A close waits at most this long for a start whose answer has not come. */
export const INFLIGHT_WAIT_MS = 10_000;

export interface TrialEnv {
  db: DbSource;
  origin: string;
  locks?: Pick<LockManager, "request"> | undefined;
  clocks?: Clocks;
  /** How long a cleanup may hold the lock (tests shorten it). */
  cleanupLimitMs?: number;
  /** How long a close waits for a start that is still in flight (tests shorten it). */
  inflightWaitMs?: number;
}

/** The generation this tab owned is closed, replaced, or its lock is gone. */
export class TrialClosed extends Error {
  constructor(readonly reason: string) {
    super("pairing_trial_closed");
    this.name = "TrialClosed";
  }
}

/** The settling of an old registration, run while this tab still owns the profile's pairing right. */
export type Cleanup = () => Promise<void>;

/**
 * One tab's ownership of one pairing trial (architecture 4.5.2, common to QR and SAS). The Web
 * Lock is taken first and kept until `close`; right after it comes the lease in IndexedDB, the
 * thing every write of this trial is checked against (`storage/gateway.ts`). `begin` advances the
 * generation (and, for SAS, spends a start). Every asynchronous continuation calls `guard` before
 * it acts; every write goes through `writer()` (the open generation) or `ownerWriter()` (the
 * lease alone, for what comes before a generation and for the cleanup after it).
 */
export class Trial {
  private record: TrialRecord | undefined;
  private beginning: Promise<unknown> | undefined;
  private closing: Promise<void> | undefined;
  private readonly disposers: (() => void)[] = [];
  private readonly stop = new AbortController();
  /** Aborted when the owner's authority is about to end: no request of an old owner goes out after. */
  private readonly ownerStop = new AbortController();
  private cancelled: string | undefined;
  private cleanup: Cleanup | undefined;

  private constructor(
    private readonly env: TrialEnv,
    readonly role: PairingRole,
    private deviceKey: string | undefined,
    private readonly lock: PairingLock,
    private readonly lease: PairingLease,
  ) {}

  /**
   * Throws `PairingLockError` ("busy" or "unsupported") when this tab cannot own a trial. The
   * lock comes first: the device key may be chosen only after it is held (`bindKey`).
   */
  static async acquire(env: TrialEnv, role: PairingRole, deviceKey?: string): Promise<Trial> {
    const lock = await acquirePairingLock(env.origin, env.locks ?? globalThis.navigator?.locks);
    try {
      return new Trial(env, role, deviceKey, lock, await PairingLease.acquire(env.db, env.origin));
    } catch (error) {
      lock.release();
      throw error;
    }
  }

  /** Fixes the device key of this trial, once it is known under the lock. */
  bindKey(deviceKey: string): void {
    this.deviceKey ??= deviceKey;
  }

  get generation(): number {
    if (this.record === undefined) throw new TrialClosed("not-started");
    return this.record.generation;
  }

  get mode(): TrialMode | undefined {
    return this.record?.mode;
  }

  get startedAt(): number | undefined {
    return this.record?.startedAt;
  }

  /** The writer for this generation: its writes commit only while it is the open one. */
  writer(): Writer {
    return this.lease.generation(this.role, this.generation);
  }

  /**
   * The writer for what is not tied to one generation: choosing the device key before one exists,
   * and the settling of old registrations. It works while this tab holds the lease, which ends
   * just before the Web Lock is let go.
   */
  ownerWriter(): Writer {
    return this.lease.owner();
  }

  /**
   * `api` for requests made on the owner's authority (a cleanup): each one is refused, as it
   * leaves, once the owner's authority ended (the cleanup's time limit, or the lock being let go).
   */
  ownerApi(api: ApiClient): ApiClient {
    return api.withSignal(this.ownerStop.signal).withTransport((inner) => (input, init) => {
      this.ownerStop.signal.throwIfAborted();
      return inner(input, init);
    });
  }

  /** How long a close waits for a start request that was sent and has not answered. */
  get inflightWaitMs(): number {
    return this.env.inflightWaitMs ?? INFLIGHT_WAIT_MS;
  }

  /**
   * The settling this flow needs when it ends before it is done (a page ending a start that is
   * still in flight, a failed start). `closeSettled` runs it; a plain `close` does not.
   */
  setCleanup(cleanup: Cleanup): void {
    this.cleanup = cleanup;
  }

  /**
   * Stops everything tied to this trial at once (guards fail, requests abort) without letting go
   * of the lock: the owner still has to `close` it, with its cleanup. Used when the page's own
   * lifetime ends while a start is still going on.
   */
  cancel(reason: string): void {
    this.cancelled ??= reason;
    this.stop.abort(new TrialClosed(reason));
  }

  /**
   * Link this trial to a page's lifetime: its end cancels the trial and closes it by itself, with
   * the registered cleanup. A start that is still waiting for its answer cannot keep the lock.
   */
  bindLifetime(lifetime: AbortSignal | undefined): void {
    if (lifetime === undefined) return;
    const end = (): void => {
      this.cancel("page-closed");
      this.closeSettled("page-closed").catch(() => {
        // The failure is reported to whoever awaits `close`; the lock is let go either way.
      });
    };
    if (lifetime.aborted) end();
    else lifetime.addEventListener("abort", end, { once: true });
  }

  /** Aborted as soon as the generation is closed. */
  get signal(): AbortSignal {
    return this.stop.signal;
  }

  get closed(): boolean {
    return this.closing !== undefined || this.cancelled !== undefined;
  }

  /** Runs when the generation closes (free handles here). Runs at once if it already has. */
  onClose(dispose: () => void): void {
    if (this.closing === undefined) {
      this.disposers.push(dispose);
    } else {
      dispose();
    }
  }

  /** The single transaction that makes this a new generation. Spend happens inside it for SAS. */
  async begin(mode: TrialMode, sid?: string): Promise<TrialRecord> {
    if (this.cancelled !== undefined) throw new TrialClosed(this.cancelled);
    if (this.closing !== undefined || this.record !== undefined || this.deviceKey === undefined) {
      throw new TrialClosed("not-fresh");
    }
    const clocks = this.env.clocks ?? systemClocks;
    const begun = beginTrial(this.ownerWriter(), {
      origin: this.env.origin,
      role: this.role,
      mode,
      deviceKey: this.deviceKey,
      now: clocks.wall(),
      ...(sid === undefined ? {} : { sid }),
    });
    this.beginning = begun;
    try {
      this.record = await begun;
    } catch (error) {
      await this.close("start-refused");
      // The lease or the generation is no longer ours: the same signal as any later check.
      if (error instanceof GateClosedError) throw new TrialClosed("superseded");
      throw error;
    }
    return this.record;
  }

  /** Throws `TrialClosed` unless this tab still owns the current, open generation. */
  async guard(): Promise<void> {
    if (this.cancelled !== undefined) throw new TrialClosed(this.cancelled);
    if (this.closed || this.record === undefined) throw new TrialClosed("closed");
    const failure = await this.lease.current(this.role, this.record.generation);
    if (this.closed || this.cancelled !== undefined) throw new TrialClosed("closed");
    if (failure !== null) throw new TrialClosed("superseded");
  }

  /**
   * Closes the generation first, then stops everything tied to it, runs the cleanup (the settling
   * of an old registration) while the lock is still held, and only then ends the owner's authority
   * (the lease) and lets go of the lock. A failed cleanup still releases both and is reported to
   * the caller. Only the first call counts.
   */
  close(reason: string, cleanup?: Cleanup): Promise<void> {
    this.closing ??= this.shutdown(reason, cleanup);
    return this.closing;
  }

  /** `close` with the cleanup registered by `setCleanup`. */
  closeSettled(reason: string): Promise<void> {
    return this.close(reason, this.cleanup);
  }

  private async shutdown(reason: string, cleanup?: Cleanup): Promise<void> {
    let failure: { error: unknown } | undefined;
    try {
      // A generation still being made is closed too, once it exists.
      await this.beginning?.catch(() => {});
      const record = this.record;
      if (record !== undefined) {
        await closeTrial(this.ownerWriter(), this.env.origin, this.role, record.generation, reason);
      }
    } catch {
      // The in-memory close below still stops this tab; the next owner starts a new generation.
    } finally {
      this.stop.abort(new TrialClosed(reason));
      for (const dispose of this.disposers.splice(0)) {
        try {
          dispose();
        } catch {
          // a handle that is already gone
        }
      }
      try {
        // Bounded: a cleanup that cannot finish must not keep the lock for ever. What it could not
        // settle stays in the start records, and the next owner settles it under its own lock.
        if (cleanup !== undefined) await this.boundedCleanup(cleanup);
      } catch (error) {
        failure = { error };
      } finally {
        await this.relinquish();
      }
    }
    if (failure !== undefined) throw failure.error;
  }

  /**
   * The end of the owner's authority: no request goes out for it any more, then the lease is
   * released (so a write that comes later is refused inside its own transaction), then the Web
   * Lock. Whatever an overrunning cleanup tries afterwards changes nothing.
   */
  private async relinquish(): Promise<void> {
    this.ownerStop.abort(new TrialClosed("owner-ended"));
    try {
      await this.lease.release();
    } catch {
      // The next owner replaces the lease row when it takes the lock.
    } finally {
      this.lock.release();
    }
  }

  private async boundedCleanup(cleanup: Cleanup): Promise<void> {
    const limit = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      // Stop what the overrunning cleanup would still send; its writes end with the lease.
      this.ownerStop.abort(new TrialClosed("cleanup-timeout"));
      limit.reject(new Error("pairing_cleanup_timeout"));
    }, this.env.cleanupLimitMs ?? CLEANUP_LIMIT_MS);
    try {
      await Promise.race([cleanup(), limit.promise]);
    } finally {
      clearTimeout(timer);
    }
  }
}
