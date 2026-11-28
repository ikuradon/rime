// 処理の段階の印を、時間（ミリ秒）と件数に変えて Observer へ渡す。時計は単調時計（performance.now）。
// 入力は二つ: (1) WorkerDiagnostics の印（legacy の push → claim → 承認 → 終了、クリック）、
// (2) 署名器の段階の通知（claim・承認待ち・再開・署名・complete・失敗。legacy と shared の両方）。
// 値は時間・件数・列挙だけ。ジョブ ID はメモリ上の相関にだけ使い、送らない。
import type { JobStage } from "../signer/stage.ts";
import type { WorkerEvent } from "../worker/diagnostics.ts";
import type { Observer } from "./observer.ts";
import { ClickTimeline } from "./click-timeline.ts";
import { gap, remember, type Run } from "./timeline-support.ts";
export type { Run } from "./timeline-support.ts";
import { pushKindOf } from "./validate.ts";

const JOB_ID = /^[0-9a-f]{64}$/u;
const JOB_END: ReadonlySet<WorkerEvent> = new Set(["decided", "expired", "released", "held"]);

export class WorkerTimeline {
  private readonly runs = new Map<string, Run>();
  private readonly byJob = new Map<string, Run>();
  private readonly deferred = new Map<string, number>();
  private readonly clickLine: ClickTimeline;
  private kind = "unknown";
  private job: string | undefined;
  private first = true;

  constructor(
    private readonly observer: Observer,
    private readonly now: () => number,
    private readonly boot: number,
  ) {
    this.clickLine = new ClickTimeline(observer, now);
  }

  /** SW の起動後、最初のイベントだけ冷たい起動。 */
  private cold(): boolean {
    const { first } = this;
    this.first = false;
    return first;
  }

  /** 種類とジョブの対応だけ（未検証の値は文字列のときだけ受ける。変換はしない）。 */
  pushReceived(data: unknown): void {
    const record = data !== null && typeof data === "object" ? data : {};
    const type = "type" in record ? record.type : undefined;
    const jobId = "job_id" in record ? record.job_id : undefined;
    this.kind = pushKindOf(typeof type === "string" ? type : undefined);
    this.job =
      this.kind === "job" && typeof jobId === "string" && JOB_ID.test(jobId) ? jobId : undefined;
  }

  private begin(
    id: string,
    path: Run["path"],
    trigger: Run["trigger"],
    cold: boolean,
    jobId: string | undefined,
  ): Run {
    const run: Run = {
      id,
      path,
      trigger,
      cold,
      start: this.now(),
      jobId,
      claim: "none",
      renews: 0,
      failed: false,
      notificationFailed: false,
      mailboxFailed: false,
      asked: false,
      bound: false,
      contended: this.active(jobId) !== undefined,
    };
    remember(this.runs, id, run);
    return run;
  }

  /** 同じジョブで、処理を取得して動いている試行。 */
  private active(jobId: string | undefined): Run | undefined {
    const run = jobId === undefined ? undefined : this.byJob.get(jobId);
    return run !== undefined && this.runs.has(run.id) ? run : undefined;
  }

  /** この試行が処理を取得した。以降の署名器の通知はこの試行に付く（後発の push は上書きしない）。 */
  private bind(run: Run): void {
    run.bound = true;
    if (run.jobId !== undefined && this.active(run.jobId) === undefined)
      remember(this.byJob, run.jobId, run);
  }

  /** attempt を持たない shared の push の受信。その処理の追跡を始める。 */
  sharedReceived(kind: string): { cold: boolean; run: Run | undefined } {
    const cold = this.cold();
    this.observer.emit("push.received", {
      kind: pushKindOf(kind),
      cold,
      since_boot_ms: this.now() - this.boot,
    });
    const jobId = this.job;
    this.job = undefined;
    const run =
      kind === "job" && jobId !== undefined
        ? this.begin(crypto.randomUUID(), "shared", "push", cold, jobId)
        : undefined;
    return { cold, run };
  }

  /** shared の push の処理が戻った。署名器の通知で閉じていなければ、閉じる（放棄）。 */
  sharedEnded(run: Run | undefined): void {
    if (run === undefined || !this.runs.has(run.id)) return;
    // 処理を取得せず、同じジョブの別の処理が動いていた: 重複。
    this.finish(run, !run.bound && run.contended ? "duplicate" : "released");
  }

  diagnostic(event: WorkerEvent, attempt: string): void {
    if (event === "push") this.push(attempt);
    else if (event === "click") this.clickLine.begin(attempt, this.cold(), this.boot);
    else if (event.startsWith("click-")) this.clickLine.step(event, attempt);
    else this.legacyStep(event, attempt);
  }

  private push(attempt: string): void {
    const cold = this.cold();
    this.observer.emit("push.received", {
      kind: this.kind,
      cold,
      since_boot_ms: this.now() - this.boot,
      attempt,
    });
    // job のときだけ段階を追う（ほかの種類は終わりの印がない）。
    if (this.kind === "job") {
      const run = this.begin(attempt, "legacy", "push", cold, this.job);
      // ハンドラは、同じジョブを処理中の先の試行がいると後発を重複として終える（終わりの印なし）。
      if (run.contended) this.finish(run, "duplicate");
    }
    this.kind = "unknown";
    this.job = undefined;
  }

  private legacyStep(event: WorkerEvent, attempt: string): void {
    const run = this.runs.get(attempt);
    if (run === undefined) return;
    const at = this.now();
    if (JOB_END.has(event)) this.finish(run, event);
    else if (event === "claim") this.claimedBy(run, at);
    else if (event === "ask" || event === "pending") this.asked(run, at);
    else if (event === "claim-failed") this.claimFailed(run);
    else if (event === "lease-renew") run.renews += 1;
    else if (event === "decide") run.decideAt = at;
    else if (event === "notification-failed") run.notificationFailed = true;
    else if (event === "mailbox-failed") run.mailboxFailed = true;
  }

  /** 署名器の段階の通知。push から始まった処理にも、再開・巡回（push なし）の処理にも使う。 */
  stage(stage: JobStage, jobId: string): void {
    const at = this.now();
    let run = this.active(jobId);
    if (stage === "approval_requested" && run === undefined) {
      // shared の承認の通知を出した（処理の外。承認待ちを保存した処理はすでに閉じている）。
      this.observer.emit("job.approval_requested", { attempt: crypto.randomUUID(), cold: false });
      return;
    }
    if (run === undefined) {
      // 処理を取得した試行（claim を行った試行）に結び付ける。shared は、待っている最も古い push の試行、
      // なければ再開・巡回の処理として新しく始める。後発の push はこの結び付きを上書きしない。
      const waiting = [...this.runs.values()].find(
        (candidate) => candidate.jobId === jobId && candidate.path === "shared" && !candidate.bound,
      );
      run = waiting ?? this.begin(crypto.randomUUID(), "shared", "resume", false, jobId);
      this.bind(run);
    }
    if (stage === "claimed") this.claimed(run, at);
    else if (stage === "approval_requested") this.asked(run, at);
    else if (stage === "resumed") this.resumed(run, at);
    else if (stage === "signing") this.mark(run, "signingAt", stage, at);
    else if (stage === "signed") this.mark(run, "signedAt", stage, at);
    else if (stage === "completed") run.completedAt = at;
    else if (stage === "deferred") run.asked = true;
    else if (stage === "failed") run.failed = true;
    // 閉じるのは、署名器だけで終わりが決まる shared の処理。legacy は handler の終了の印で閉じる。
    if (run.path === "shared") this.close(run, stage, at);
  }

  private close(run: Run, stage: JobStage, at: number): void {
    if (stage === "deferred" && run.jobId !== undefined) remember(this.deferred, run.jobId, at);
    if (stage === "completed") this.finish(run, "decided");
    else if (stage === "deferred") this.finish(run, "deferred");
    else if (stage === "released") this.finish(run, "released");
    else if (stage === "failed") this.finish(run, "failed");
  }

  private claimedBy(run: Run, at: number): void {
    this.bind(run);
    this.claimed(run, at);
  }

  private claimFailed(run: Run): void {
    this.bind(run);
    run.claim = "failed";
  }

  private claimed(run: Run, at: number): void {
    if (run.claimAt !== undefined) return;
    run.claim = "ok";
    run.claimAt = at;
    this.observer.emit("job.claimed", {
      attempt: run.id,
      cold: run.cold,
      push_to_claim_ms: at - run.start,
    });
  }

  private asked(run: Run, at: number): void {
    if (run.askAt !== undefined) return;
    run.askAt = at;
    run.asked = true;
    this.observer.emit("job.approval_requested", {
      attempt: run.id,
      cold: run.cold,
      push_to_ask_ms: at - run.start,
    });
  }

  /** 承認後の再開。保存した承認待ちから、メモリに残っていれば待ち時間を測る。 */
  private resumed(run: Run, at: number): void {
    // shared の再開は、承認の番号つきの claim。claim の時間もここで確定する。
    this.claimed(run, at);
    run.asked = true;
    const since = run.jobId === undefined ? undefined : this.deferred.get(run.jobId);
    if (since !== undefined) run.waited = at - since;
    this.mark(run, undefined, "resumed", at);
  }

  private mark(
    run: Run,
    field: "signingAt" | "signedAt" | undefined,
    stage: "resumed" | "signing" | "signed",
    at: number,
  ): void {
    if (field !== undefined) run[field] = at;
    this.observer.emit("job.progress", {
      attempt: run.id,
      cold: run.cold,
      path: run.path,
      trigger: run.trigger,
      stage,
      push_to_stage_ms: at - run.start,
    });
  }

  private finish(run: Run, outcome: string): void {
    this.runs.delete(run.id);
    if (run.jobId !== undefined && this.byJob.get(run.jobId) === run) this.byJob.delete(run.jobId);
    const at = this.now();
    const waited =
      run.waited ?? (run.askAt === undefined ? undefined : (run.decideAt ?? at) - run.askAt);
    const sign = gap(run.signingAt, run.signedAt);
    const complete = gap(run.signedAt, run.completedAt);
    this.observer.emit("job.timeline", {
      attempt: run.id,
      cold: run.cold,
      path: run.path,
      trigger: run.trigger,
      outcome,
      mode: run.asked ? "approval" : outcome === "decided" ? "automatic" : "unknown",
      claim: run.claim,
      failed: run.failed,
      push_to_end_ms: at - run.start,
      ...(run.claimAt === undefined
        ? {}
        : { push_to_claim_ms: run.claimAt - run.start, claim_to_end_ms: at - run.claimAt }),
      ...(waited === undefined ? {} : { approval_wait_ms: waited }),
      ...(sign === undefined ? {} : { sign_ms: sign }),
      ...(complete === undefined ? {} : { complete_ms: complete }),
      lease_renews: run.renews,
      notification_failed: run.notificationFailed,
      mailbox_failed: run.mailboxFailed,
    });
  }
}
