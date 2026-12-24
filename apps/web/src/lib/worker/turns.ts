/** How long one request may keep the next one of its account waiting. A phone needs 2.2 to 4.4 s for a push. */
const TURN_MS = 5_000;

interface Waiting {
  job: string;
  /** Absent: the user started it on this device. */
  lane: string | undefined;
  begin: () => void;
}

/**
 * The requests of one account are worked on one after another, so that they do not spoil each other's place in the
 * permission log. This only saves retries: the log and the server refuse a stale one, whoever wrote in between. So a
 * slow request passes the turn on after `TURN_MS`, and another SW global or device needs no lock.
 *
 * Connected apps take turns: each has a lane, and the lane that has waited longest gives its oldest request. A lane
 * that starts to wait joins behind the others, and one that had its turn goes to the end. So nothing that comes later
 * can hold a waiting lane back for ever, whatever name the server gives it. The name decides the order and nothing
 * else. What the user started goes before all lanes; only this device puts a request there.
 */
export class Turns {
  private busy = false;
  private readonly user: Waiting[] = [];
  /** In the order of their next turn. Never empty lanes. */
  private readonly lanes = new Map<string, Waiting[]>();

  async run(
    job: string,
    lane: string | undefined,
    work: (pass: () => void) => Promise<void>,
  ): Promise<void> {
    const { promise: turn, resolve: begin } = Promise.withResolvers<void>();
    const waiting: Waiting = { job, lane, begin };
    if (lane === undefined) this.user.push(waiting);
    else {
      const line = this.lanes.get(lane);
      if (line === undefined) this.lanes.set(lane, [waiting]);
      else line.push(waiting);
    }
    this.next();
    await turn;
    let held = true;
    const pass = () => {
      if (!held) return;
      held = false;
      this.toEnd(waiting.lane);
      this.busy = false;
      this.next();
    };
    const timer = setTimeout(pass, TURN_MS);
    try {
      await work(pass);
    } finally {
      clearTimeout(timer);
      pass();
    }
  }

  /** The user has started this request: if it waits in a lane, it goes before them. */
  hurry(job: string): void {
    for (const [lane, line] of this.lanes) {
      const waiting = line.find((entry) => entry.job === job);
      if (waiting === undefined) continue;
      this.leave(lane, line, waiting);
      waiting.lane = undefined;
      this.user.push(waiting);
      return;
    }
  }

  private next(): void {
    if (this.busy) return;
    let waiting = this.user.shift();
    if (waiting === undefined) {
      const [first] = this.lanes;
      if (first === undefined) return;
      const [lane, line] = first;
      [waiting] = line;
      if (waiting === undefined) return;
      this.leave(lane, line, waiting);
    }
    this.busy = true;
    waiting.begin();
  }

  private leave(lane: string, line: Waiting[], waiting: Waiting): void {
    line.splice(line.indexOf(waiting), 1);
    if (line.length === 0) this.lanes.delete(lane);
  }

  private toEnd(lane: string | undefined): void {
    const line = lane === undefined ? undefined : this.lanes.get(lane);
    if (lane === undefined || line === undefined) return;
    this.lanes.delete(lane);
    this.lanes.set(lane, line);
  }
}
