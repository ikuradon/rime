import type { Connection } from "../storage/index.ts";
import { WorkerDiagnostics, type WorkerEvent } from "../worker/diagnostics.ts";
import type { WorkerTimeline } from "./timeline.ts";

/**
 * 既存の WorkerDiagnostics（端末内のリング）の記録をそのまま保ち、同じ印を観測にも渡す。
 * 観測の送信を待たない（待つのは service-worker の `settle` が別に event.waitUntil へ登録する）。
 */
export class ObservedDiagnostics extends WorkerDiagnostics<"worker"> {
  constructor(
    db: Connection,
    private readonly timeline: WorkerTimeline,
  ) {
    super(db, "worker");
  }

  override record(event: WorkerEvent, attempt: string, run?: string): void {
    super.record(event, attempt, run);
    try {
      this.timeline.diagnostic(event, attempt);
    } catch {
      // 観測の失敗で記録を止めない。
    }
  }
}
