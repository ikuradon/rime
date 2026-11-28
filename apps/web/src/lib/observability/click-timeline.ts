// notificationclick の段階を、列と時間に変える（timeline.ts から分けたもの）。値は列挙・時間だけ。
import type { WorkerEvent } from "../worker/diagnostics.ts";
import type { Observer } from "./observer.ts";
import { remember } from "./timeline-support.ts";

const CLICK_END: ReadonlySet<WorkerEvent> = new Set([
  "click-done",
  "click-failed",
  "click-invalid",
]);
const STEP_MAX = 20;

interface Click {
  readonly start: number;
  readonly cold: boolean;
  readonly steps: string[];
}

export class ClickTimeline {
  private readonly clicks = new Map<string, Click>();

  constructor(
    private readonly observer: Observer,
    private readonly now: () => number,
  ) {}

  begin(attempt: string, cold: boolean, boot: number): void {
    const at = this.now();
    remember(this.clicks, attempt, { start: at, cold, steps: ["click"] });
    this.observer.emit("click.received", { attempt, cold, since_boot_ms: at - boot });
  }

  step(event: WorkerEvent, attempt: string): void {
    const click = this.clicks.get(attempt);
    if (click === undefined) return;
    if (click.steps.length < STEP_MAX) click.steps.push(event);
    if (!CLICK_END.has(event)) return;
    this.clicks.delete(attempt);
    this.observer.emit("click.timeline", {
      attempt,
      cold: click.cold,
      outcome: event === "click-done" ? "ok" : "failed",
      steps: click.steps.join(">"),
      duration_ms: this.now() - click.start,
    });
  }
}
