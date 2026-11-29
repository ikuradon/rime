// Service Worker の観測。既存の処理（push・notificationclick）の中身には手を入れず、
// WorkerDiagnostics が記録する段階の印（push → claim → 承認 → 終了、クリックの各段階）を時間と件数に変えて送る。
// 無効のビルドでは何もしない（この関数は pass-through を返し、以降のコードはバンドルから消える）。
import type { Connection } from "../storage/index.ts";
import type { StageNotifier } from "../signer/stage.ts";
import { WorkerDiagnostics } from "../worker/diagnostics.ts";
import { loadSink } from "./loader.ts";
import { ObservedDiagnostics } from "./observed-diagnostics.ts";
import { Observer, type ObserverOptions } from "./observer.ts";
import { WorkerTimeline } from "./timeline.ts";
import { pushKindOf } from "./validate.ts";

// vite.config.ts の `define` が埋める定数。無効のビルドでは `false` に置き換わり、これを条件にした枝は
// （SDK の動的 import を含め）バンドルから消える。モジュールをまたぐ定数にすると畳み込まれないので、
// 使う場所ごとに宣言する。
declare const RIME_OBS_BUILD: boolean;

export interface WorkerObserver {
  /** push と notificationclick の段階を記録する WorkerDiagnostics。 */
  diagnostics(db: Connection): WorkerDiagnostics<"worker">;
  /** 署名器の段階の通知（claim・承認待ち・再開・署名・complete・失敗）。無効のときは undefined。 */
  readonly stage: StageNotifier | undefined;
  /** push イベントの本文（種類とジョブの対応だけを読む）。diagnostics の `push` の直前に呼ぶ。 */
  pushReceived(data: unknown): void;
  /** 想定外の例外（場所と例外の型だけが送られる）。 */
  report(where: string, error: unknown): void;
  /** shared の push の処理時間。結果は変えない（観測の送信は待たない）。 */
  timeShared<T>(kind: string, run: () => Promise<T>): Promise<T>;
  /**
   * 観測の送信の完了を待つ Promise。`work` の終わりのあとに送信を待つが、`work` 自身は変えず、
   * `work` も観測先の遅れを待たない。SW を延命するために `event.waitUntil` へ別に登録する。
   */
  after(work: Promise<unknown>): Promise<void>;
}

const PASS_THROUGH: WorkerObserver = {
  diagnostics: (db) => new WorkerDiagnostics(db, "worker"),
  stage: undefined,
  pushReceived: () => {},
  report: () => {},
  timeShared: (_kind, run) => run(),
  after: () => Promise.resolve(),
};

export class ActiveWorkerObserver implements WorkerObserver {
  private readonly observer: Observer;
  private readonly timeline: WorkerTimeline;

  constructor(
    private readonly now: () => number,
    load?: ObserverOptions["load"],
  ) {
    this.observer = new Observer({
      context: "sw",
      load: load ?? (() => loadSink("sw")),
      now,
    });
    const boot = now();
    this.timeline = new WorkerTimeline(this.observer, now, boot);
    void this.announce(boot);
  }

  readonly stage: StageNotifier = (stage, jobId) => {
    try {
      this.timeline.stage(stage, jobId);
    } catch {
      // 観測の失敗で署名の処理を止めない。
    }
  };

  private async announce(boot: number): Promise<void> {
    if (await this.observer.ready) this.observer.emit("sw.boot", { ready_ms: this.now() - boot });
  }

  // 観測のどの失敗（同期・非同期）も、SW のリスナーとジョブ・通知の処理へ伝えない。
  diagnostics(db: Connection): WorkerDiagnostics<"worker"> {
    try {
      return new ObservedDiagnostics(db, this.timeline);
    } catch {
      return new WorkerDiagnostics(db, "worker");
    }
  }

  pushReceived(data: unknown): void {
    try {
      this.timeline.pushReceived(data);
    } catch {
      // 観測の失敗で push の処理を止めない。
    }
  }

  report(where: string, error: unknown): void {
    try {
      this.observer.error(where, error);
    } catch {
      // 同上。
    }
  }

  async timeShared<T>(kind: string, run: () => Promise<T>): Promise<T> {
    const received = this.safely(() => this.timeline.sharedReceived(kind));
    const start = this.now();
    let outcome: "ok" | "failed" = "ok";
    try {
      return await run();
    } catch (error) {
      outcome = "failed";
      throw error;
    } finally {
      this.safely(() => {
        this.timeline.sharedEnded(received?.run);
        this.observer.emit("shared.push", {
          kind: pushKindOf(kind),
          cold: received?.cold ?? false,
          outcome,
          duration_ms: this.now() - start,
        });
      });
    }
  }

  private safely<T>(action: () => T): T | undefined {
    try {
      return action();
    } catch {
      return undefined;
    }
  }

  async after(work: Promise<unknown>): Promise<void> {
    try {
      await work;
    } catch {
      // work の失敗は、work を登録した側が扱う。
    }
    await this.observer.flush();
  }
}

/**
 * Service Worker の観測を作る。ビルドのフラグがなければ何もしない pass-through。
 * 有効のビルドでも、実行時の設定が有効になるまでは何も送らない。
 */
export function createWorkerObserver(now: () => number = () => performance.now()): WorkerObserver {
  if (!RIME_OBS_BUILD) return PASS_THROUGH;
  return new ActiveWorkerObserver(now);
}
