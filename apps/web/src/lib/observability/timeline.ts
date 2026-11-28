// 処理の段階の印を、時間（ミリ秒）と件数に変えて Observer へ渡す。時計は単調時計（performance.now）。
// 入力は二つ: (1) WorkerDiagnostics の印（legacy の push → claim → 承認 → 終了、クリック）、
// (2) 署名器の段階の通知（claim・承認待ち・再開・署名・complete・失敗。legacy と shared の両方）。
// 値は時間・件数・列挙だけ。ジョブ ID はメモリ上の相関にだけ使い、送らない。
import type { JobStage } from "../signer/stage.ts";
import type { WorkerEvent } from "../worker/diagnostics.ts";
import type { Observer } from "./observer.ts";
import { pushKindOf } from "./validate.ts";

const JOB_END: ReadonlySet<WorkerEvent> = new Set(["decided", "expired", "released", "held"]);
const CLICK_END: ReadonlySet<WorkerEvent> = new Set([
  "click-done",
  "click-failed",
  "click-invalid",
]);
const TRACKED_MAX = 64;
const STEP_MAX = 20;

export interface Run {
  readonly id: string;
  readonly path: "legacy" | "shared";
  readonly trigger: "push" | "resume";
  readonly cold: boolean;
  readonly start: number;
  jobId: string | undefined;
  claimAt?: number;
  askAt?: number;
  decideAt?: number;
  signingAt?: number;
  signedAt?: number;
  completedAt?: number;
  waited?: number;
  claim: "ok" | "failed" | "none";
  renews: number;
  failed: boolean;
  notificationFailed: boolean;
  mailboxFailed: boolean;
  asked: boolean;
}

interface Click {
  readonly start: number;
  readonly cold: boolean;
  readonly steps: string[];
}

function gap(from: number | undefined, to: number | undefined): number | undefined {
  return from === undefined || to === undefined ? undefined : to - from;
}

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  if (map.size >= TRACKED_MAX) {
    const [oldest] = map.keys();
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export class WorkerTimeline {
  private readonly runs = new Map<string, Run>();
  private readonly byJob = new Map<string, Run>();
  private readonly deferred = new Map<string, number>();
  private readonly clicks = new Map<string, Click>();
  private kind = "unknown";
  private job: string | undefined;
  private first = true;

  constructor(
    private readonly observer: Observer,
    private readonly now: () => number,
    private readonly boot: number,
  ) {}

  /** SW の起動後、最初のイベントだけ冷たい起動。 */
  private cold(): boolean {
    const { first } = this;
    this.first = false;
    return first;
  }

  pushReceived(data: unknown): void {
    const record = data !== null && typeof data === "object" ? data : {};
    this.kind = pushKindOf("type" in record ? record.type : undefined);
    this.job = this.kind === "job" && "job_id" in record ? String(record.job_id) : undefined;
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
    };
    remember(this.runs, id, run);
    if (jobId !== undefined) remember(this.byJob, jobId, run);
    return run;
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
    if (run !== undefined && this.runs.has(run.id)) this.finish(run, "released");
  }

  diagnostic(event: WorkerEvent, attempt: string): void {
    if (event === "push") this.push(attempt);
    else if (event === "click") this.click(attempt);
    else if (event.startsWith("click-")) this.clickStep(event, attempt);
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
    if (this.kind === "job") this.begin(attempt, "legacy", "push", cold, this.job);
    this.kind = "unknown";
    this.job = undefined;
  }

  private legacyStep(event: WorkerEvent, attempt: string): void {
    const run = this.runs.get(attempt);
    if (run === undefined) return;
    const at = this.now();
    if (JOB_END.has(event)) this.finish(run, event);
    else if (event === "claim") this.claimed(run, at);
    else if (event === "ask" || event === "pending") this.asked(run, at);
    else if (event === "claim-failed") run.claim = "failed";
    else if (event === "lease-renew") run.renews += 1;
    else if (event === "decide") run.decideAt = at;
    else if (event === "notification-failed") run.notificationFailed = true;
    else if (event === "mailbox-failed") run.mailboxFailed = true;
  }

  /** 署名器の段階の通知。push から始まった処理にも、再開・巡回（push なし）の処理にも使う。 */
  stage(stage: JobStage, jobId: string): void {
    const at = this.now();
    let run = this.byJob.get(jobId);
    if (run === undefined || !this.runs.has(run.id)) {
      run = this.begin(crypto.randomUUID(), "shared", "resume", false, jobId);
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

  private click(attempt: string): void {
    const cold = this.cold();
    const at = this.now();
    remember(this.clicks, attempt, { start: at, cold, steps: ["click"] });
    this.observer.emit("click.received", { attempt, cold, since_boot_ms: at - this.boot });
  }

  private clickStep(event: WorkerEvent, attempt: string): void {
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
