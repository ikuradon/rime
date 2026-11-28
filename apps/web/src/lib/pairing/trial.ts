// oxlint-disable eslint/max-classes-per-file -- the trial and the error its guard throws belong together
import {
  beginTrial,
  closeTrial,
  loadTrial,
  type DbSource,
  type PairingRole,
  type TrialMode,
  type TrialGate,
  type TrialRecord,
} from "../storage/index.ts";
import { systemClocks, type Clocks } from "./deadline.ts";
import { acquirePairingLock, type PairingLock } from "./lock.ts";

/** The settling of an old registration may not hold the lock longer than this. */
export const CLEANUP_LIMIT_MS = 20_000;

export interface TrialEnv {
  db: DbSource;
  origin: string;
  locks?: Pick<LockManager, "request"> | undefined;
  clocks?: Clocks;
  /** How long a cleanup may hold the lock (tests shorten it). */
  cleanupLimitMs?: number;
}

/** The generation this tab owned is closed, replaced, or its lock is gone. */
export class TrialClosed extends Error {
  constructor(readonly reason: string) {
    super("pairing_trial_closed");
    this.name = "TrialClosed";
  }
}

/**
 * One tab's ownership of one pairing trial (architecture 4.5.2, common to QR and SAS). The Web
 * Lock is taken first and kept until `close`. `begin` advances the generation in IndexedDB (and,
 * for SAS, spends a start). Every asynchronous continuation calls `guard` before it acts.
 */
export class Trial {
  private record: TrialRecord | undefined;
  private closing: Promise<void> | undefined;
  private readonly disposers: (() => void)[] = [];
  private readonly stop = new AbortController();
  private cancelled: string | undefined;

  private constructor(
    private readonly env: TrialEnv,
    readonly role: PairingRole,
    private deviceKey: string | undefined,
    private readonly lock: PairingLock,
  ) {}

  /**
   * Throws `PairingLockError` ("busy" or "unsupported") when this tab cannot own a trial. The
   * lock comes first: the device key may be chosen only after it is held (`bindKey`).
   */
  static async acquire(env: TrialEnv, role: PairingRole, deviceKey?: string): Promise<Trial> {
    const lock = await acquirePairingLock(env.origin, env.locks ?? globalThis.navigator?.locks);
    return new Trial(env, role, deviceKey, lock);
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

  /** This generation's name, for writes that must commit only while it is open. */
  gate(): TrialGate {
    return { origin: this.env.origin, role: this.role, generation: this.generation };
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

  /** Link this trial to a page's lifetime: its end cancels the trial. */
  bindLifetime(lifetime: AbortSignal | undefined): void {
    if (lifetime === undefined) return;
    if (lifetime.aborted) this.cancel("page-closed");
    else
      lifetime.addEventListener(
        "abort",
        () => {
          this.cancel("page-closed");
        },
        { once: true },
      );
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
    try {
      this.record = await beginTrial(this.env.db, {
        origin: this.env.origin,
        role: this.role,
        mode,
        deviceKey: this.deviceKey,
        now: clocks.wall(),
        ...(sid === undefined ? {} : { sid }),
      });
    } catch (error) {
      await this.close("start-refused");
      throw error;
    }
    return this.record;
  }

  /** Throws `TrialClosed` unless this tab still owns the current, open generation. */
  async guard(): Promise<void> {
    if (this.cancelled !== undefined) throw new TrialClosed(this.cancelled);
    if (this.closed || this.record === undefined) throw new TrialClosed("closed");
    const stored = await loadTrial(this.env.db, this.env.origin, this.role);
    if (this.closed || this.cancelled !== undefined) throw new TrialClosed("closed");
    if (stored?.generation !== this.record.generation || !stored.open) {
      throw new TrialClosed("superseded");
    }
  }

  /**
   * Closes the generation first, then stops everything tied to it, runs `cleanup` (the settling of
   * an old registration) while the lock is still held, and only then lets go of the lock. A failed
   * cleanup still releases the lock and is reported to the caller. Only the first call counts.
   */
  close(reason: string, cleanup?: () => Promise<void>): Promise<void> {
    this.closing ??= this.shutdown(reason, cleanup);
    return this.closing;
  }

  private async shutdown(reason: string, cleanup?: () => Promise<void>): Promise<void> {
    const record = this.record;
    let failure: { error: unknown } | undefined;
    try {
      if (record !== undefined) {
        await closeTrial(this.env.db, this.env.origin, this.role, record.generation, reason);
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
        if (cleanup !== undefined) await boundedCleanup(cleanup, this.env.cleanupLimitMs);
      } catch (error) {
        failure = { error };
      } finally {
        this.lock.release();
      }
    }
    if (failure !== undefined) throw failure.error;
  }
}

async function boundedCleanup(
  cleanup: () => Promise<void>,
  limitMs = CLEANUP_LIMIT_MS,
): Promise<void> {
  const limit = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    limit.reject(new Error("pairing_cleanup_timeout"));
  }, limitMs);
  try {
    await Promise.race([cleanup(), limit.promise]);
  } finally {
    clearTimeout(timer);
  }
}
