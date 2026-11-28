// oxlint-disable eslint/max-classes-per-file -- the trial and the error its guard throws belong together
import {
  beginTrial,
  closeTrial,
  loadTrial,
  type DbSource,
  type PairingRole,
  type TrialMode,
  type TrialRecord,
} from "../storage/index.ts";
import { systemClocks, type Clocks } from "./deadline.ts";
import { acquirePairingLock, type PairingLock } from "./lock.ts";

export interface TrialEnv {
  db: DbSource;
  origin: string;
  locks?: Pick<LockManager, "request"> | undefined;
  clocks?: Clocks;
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

  /** Aborted as soon as the generation is closed. */
  get signal(): AbortSignal {
    return this.stop.signal;
  }

  get closed(): boolean {
    return this.closing !== undefined;
  }

  /** Runs when the generation closes (free handles here). Runs at once if it already has. */
  onClose(dispose: () => void): void {
    if (this.closed) dispose();
    else this.disposers.push(dispose);
  }

  /** The single transaction that makes this a new generation. Spend happens inside it for SAS. */
  async begin(mode: TrialMode, sid?: string): Promise<TrialRecord> {
    if (this.closed || this.record !== undefined || this.deviceKey === undefined) {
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
    if (this.closed || this.record === undefined) throw new TrialClosed("closed");
    const stored = await loadTrial(this.env.db, this.env.origin, this.role);
    if (this.closed) throw new TrialClosed("closed");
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
        if (cleanup !== undefined) await cleanup();
      } catch (error) {
        failure = { error };
      } finally {
        this.lock.release();
      }
    }
    if (failure !== undefined) throw failure.error;
  }
}
