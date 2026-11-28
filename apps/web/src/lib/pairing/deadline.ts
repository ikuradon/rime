/** Clocks, injectable for tests. */
export interface Clocks {
  /** Wall clock, ms since the epoch. */
  wall(): number;
  /** Monotonic ms (does not jump with the system clock). */
  mono(): number;
}

export const systemClocks: Clocks = {
  wall: () => Date.now(),
  mono: () => performance.now(),
};

/**
 * A deadline that never extends (architecture 4.5.2, step 5). It has passed as soon as either the
 * monotonic elapsed time or the wall clock says so: a wall clock set back, or a suspended tab
 * that wakes up, cannot make a window longer. Once passed it stays passed.
 */
export class Deadline {
  private readonly wallStart: number;
  private readonly monoStart: number;
  private lapsed = false;

  constructor(
    readonly durationMs: number,
    private readonly clocks: Clocks = systemClocks,
  ) {
    this.wallStart = clocks.wall();
    this.monoStart = clocks.mono();
  }

  expired(): boolean {
    if (this.lapsed) return true;
    const mono = this.clocks.mono() - this.monoStart;
    const wall = this.clocks.wall() - this.wallStart;
    if (mono >= this.durationMs || wall >= this.durationMs) this.lapsed = true;
    return this.lapsed;
  }

  /** Milliseconds left by the earlier of the two clocks (0 once passed). */
  remainingMs(): number {
    if (this.expired()) return 0;
    const mono = this.clocks.mono() - this.monoStart;
    const wall = this.clocks.wall() - this.wallStart;
    return Math.max(0, this.durationMs - Math.max(mono, wall));
  }

  /** A deadline that is also bounded by a server-side expiry (Unix seconds, exclusive). */
  expiredAt(serverExpirySeconds: number | undefined, serverNowSeconds: number): boolean {
    return (
      this.expired() ||
      (serverExpirySeconds !== undefined && serverNowSeconds >= serverExpirySeconds)
    );
  }
}

/** Ten minutes of local comparison per device, counted from its own start. */
export const COMPARISON_MS = 10 * 60 * 1000;
/** After a device's own finish, enrollment may go on for at most 15 minutes. */
export const ENROLLMENT_MS = 15 * 60 * 1000;
