// oxlint-disable import/max-dependencies, eslint/max-lines -- durable phases share the same lock and storage scope
import type { OutboundJob } from "@rime/api-types";
import { ApiFailure, opId } from "../api/index.ts";
import {
  activeOutboundDevice,
  deleteSettledOutboundResults,
  outboundResults,
  saveOutboundResult,
  type CurrentDeviceRef,
  type OutboundResultRow,
  type OutboundSessionStatus,
} from "../storage/index.ts";
import type { PermissionLog } from "../sync/index.ts";
import { closedOutbound } from "../sync/outbound-outcome.ts";
import { outcomeRetention } from "../sync/shared-state.ts";
import type { ConversationContext } from "./conversation.ts";
import { consistentEnvelope, isApiError, Jobs } from "./jobs.ts";
import { sharedOutboundEnabled, parseUri } from "./outbound.ts";
import { outboundSession, writeSharedOutbound } from "./outbound-shared.ts";
import { NoReply } from "./request.ts";
import { isTemplate, type PermissionTemplate } from "./templates.ts";

const reservationLifetime = 120;

export type OutboundStatus =
  | { kind: "missing" | "busy" | "released" }
  | { kind: "completed"; eventId: string; deadline: number }
  | { kind: "checking" | "needs_input" | "unknown"; deadline: number };

export interface ReviewedConnection extends OutboundSessionStatus {
  client: string;
  operationId: string;
}

export class SharedOutbound {
  constructor(
    private readonly context: ConversationContext,
    private readonly log: PermissionLog,
    private readonly ref: CurrentDeviceRef | undefined,
  ) {}

  async list(): Promise<string[]> {
    const ref = this.ref;
    if (ref === undefined) throw new ApiFailure("storage_failed");
    const results = await this.results();
    const latest = new Map<string, OutboundResultRow>();
    const expired: OutboundResultRow[] = [];
    const now = this.context.jobs.api.now();
    for (const row of results) {
      const client = row.body.client_key;
      if (!latest.has(client)) latest.set(client, row);
      else if (
        (row.phase === "closed" || row.phase === "completed") &&
        now > this.deadline(row) + outcomeRetention
      )
        expired.push(row);
    }
    // Keep the newest operation for each client, including the fence on new attempts.
    await deleteSettledOutboundResults(this.context.db, ref, this.context.signerKey, expired);
    return [...latest.values()]
      .filter(
        (row) => row.phase !== "closed" && (row.phase !== "completed" || this.beforeDeadline(row)),
      )
      .map(({ body }) => body.client_key);
  }

  check(client: string, manual = false): Promise<OutboundStatus> {
    return this.lock(client, async () => {
      const [row, ...earlier] = (await this.results()).filter(
        ({ body }) => body.client_key === client,
      );
      if (row === undefined) return { kind: "missing" };
      if (manual) {
        /* oxlint-disable eslint/no-await-in-loop */
        for (const open of earlier) {
          if (
            (open.phase === "checking" || open.phase === "reserved") &&
            this.withinOutcomeRetention(open)
          )
            await this.observe(open);
        }
        /* oxlint-enable eslint/no-await-in-loop */
      }
      if (row.phase === "reserving" && this.beforeDeadline(row)) {
        const { row: saved } = await this.reserve(row);
        return this.status(saved);
      }
      if (manual || this.beforeDeadline(row)) return this.observe(row);
      return this.status(row);
    });
  }

  async review(client: string): Promise<ReviewedConnection | undefined> {
    const row = await this.latest(client);
    if (row === undefined || this.beforeDeadline(row) || row.phase === "closed") return undefined;
    return {
      ...(await outboundSession(this.guardedContext(), client)),
      client,
      operationId: row.body.op_id,
    };
  }

  connect(
    uri: string,
    template: PermissionTemplate,
    reviewed?: ReviewedConnection,
  ): Promise<OutboundStatus> {
    if (!isTemplate(template)) throw new ApiFailure("invalid_request");
    const { client } = parseUri(uri);
    return this.lock(client, async () => {
      const previous = await this.latest(client);
      const row = await this.select(client, previous, reviewed);
      if (row === undefined) {
        if (previous === undefined) throw new ApiFailure("storage_failed");
        return this.observe(previous);
      }
      const { row: reserved, job } = await this.reserve(row);
      if (job === undefined || reserved.phase !== "reserved") return this.status(reserved);
      return this.execute(reserved, job, uri, template);
    });
  }

  private async select(
    client: string,
    previous: OutboundResultRow | undefined,
    reviewed: ReviewedConnection | undefined,
  ): Promise<OutboundResultRow | undefined> {
    const ref = this.authority();
    let observed: OutboundResultRow["reviewed"];
    let replacesJobId = previous?.phase === "closed" ? previous.jobId : undefined;
    if (previous !== undefined && previous.phase !== "closed") {
      if (
        this.beforeDeadline(previous) &&
        previous.owner === ref.key &&
        (previous.phase === "reserving" || (previous.phase === "reserved" && !previous.started))
      )
        return previous;
      if (
        this.beforeDeadline(previous) ||
        reviewed?.client !== client ||
        reviewed.operationId !== previous.body.op_id
      )
        return undefined;
      const confirmed = await this.observe(previous);
      if (confirmed.kind !== "released") {
        const current = await outboundSession(this.guardedContext(), client);
        if (
          current.state === "blocked" ||
          current.state !== reviewed.state ||
          current.generation !== reviewed.generation
        )
          return undefined;
        observed = current;
      }
      if (previous.phase !== "reserving") replacesJobId = previous.jobId;
    }
    const row: OutboundResultRow = {
      body: { op_id: opId(), account_id: ref.account, client_key: client },
      owner: ref.key,
      origin: ref.origin,
      signer: this.context.signerKey,
      startedAt: Math.max(this.context.jobs.api.now() * 1000, (previous?.startedAt ?? 0) + 1),
      phase: "reserving",
      ...(observed === undefined ? {} : { reviewed: observed }),
      ...(replacesJobId === undefined ? {} : { replacesJobId }),
    };
    await this.save(undefined, row);
    return row;
  }

  private async reserve(
    row: OutboundResultRow,
  ): Promise<{ row: OutboundResultRow; job?: OutboundJob }> {
    if (row.owner !== this.authority().key) return { row };
    try {
      if (row.reviewed !== undefined) {
        const status = await outboundSession(this.guardedContext(), row.body.client_key);
        if (status.state !== row.reviewed.state || status.generation !== row.reviewed.generation)
          return { row };
      }
      const job = await this.jobs().outbound(row.body);
      if (!consistentEnvelope(job)) return { row };
      if (row.phase === "reserved" && !row.started) {
        if (
          row.jobId !== job.job_id ||
          row.fence !== job.lease.fence ||
          row.deadline !== job.deadline
        )
          return { row };
        return { row, job };
      }
      if (row.phase !== "reserving") throw new ApiFailure("storage_failed");
      const reserved = {
        ...row,
        phase: "reserved",
        started: false,
        jobId: job.job_id,
        fence: job.lease.fence,
        deadline: job.deadline,
      } as const;
      await this.save(row, reserved);
      return { row: reserved, job };
    } catch (error) {
      // A reservation while still in this phase has never sent complete.
      if (row.phase === "reserving" && isApiError(error, "job_closed")) {
        const closed = { ...row, phase: "closed" } as const;
        await this.save(row, closed);
        return { row: closed };
      }
      if (error instanceof ApiFailure && error.code !== "storage_failed") return { row };
      throw error;
    }
  }

  private async execute(
    row: Extract<OutboundResultRow, { phase: "reserved" }>,
    job: OutboundJob,
    uri: string,
    template: PermissionTemplate,
  ): Promise<OutboundStatus> {
    const { started: _started, ...reservation } = row;
    let persisted: OutboundResultRow = { ...row, started: true };
    await this.save(row, persisted);
    try {
      const context = this.guardedContext();
      const remaining = Math.floor(this.context.jobs.api.millisecondsUntil(job.lease.expires_at));
      const lease = AbortSignal.timeout(Math.max(0, Math.min(30_000, remaining)));
      await writeSharedOutbound({
        context: {
          ...context,
          jobs: new Jobs(context.jobs.api.withSignal(lease)),
        },
        log: this.log,
        job,
        uri,
        template,
        ...(row.reviewed === undefined ? {} : { observed: row.reviewed }),
        ...(row.replacesJobId === undefined ? {} : { replacesJobId: row.replacesJobId }),
        beforeComplete: async (eventId) => {
          const checking = { ...reservation, phase: "checking", eventId } as const;
          await this.save(persisted, checking);
          persisted = checking;
        },
      });
    } catch (error) {
      if (persisted.phase === "reserved") await this.jobs().release(job.job_id, job.lease);
      if (!(error instanceof ApiFailure || error instanceof NoReply)) throw error;
    }
    const status = await this.observe(persisted);
    if (status.kind === "completed" || status.kind === "released")
      await this.log.reconcileOutbound?.().catch(() => {});
    return status;
  }

  private async observe(row: OutboundResultRow): Promise<OutboundStatus> {
    if (
      row.phase === "reserving" ||
      row.phase === "completed" ||
      row.phase === "closed" ||
      !this.withinOutcomeRetention(row)
    )
      return this.status(row);
    const outcome = await this.jobs()
      .outcome(row.jobId)
      .catch((error: unknown) => {
        if (error instanceof ApiFailure) return;
        throw error;
      });
    if (closedOutbound(outcome ?? undefined)) {
      await this.save(row, { ...row, phase: "closed" });
      return { kind: "released" };
    }
    if (
      row.phase === "checking" &&
      outcome?.state === "completed" &&
      outcome.session_applied &&
      outcome.response_event_id === row.eventId &&
      outcome.response_fence === row.fence
    ) {
      await this.save(row, { ...row, phase: "completed" });
      return this.status({ ...row, phase: "completed" });
    }
    if (
      row.phase === "reserved" &&
      !row.started &&
      (outcome?.lease_expires_at === undefined ||
        this.context.jobs.api.now() >= outcome.lease_expires_at) &&
      this.beforeDeadline(row)
    )
      return { kind: "checking", deadline: row.deadline };
    return this.status(row);
  }

  private status(row: OutboundResultRow): OutboundStatus {
    if (row.phase === "closed") return { kind: "released" };
    if (row.phase === "completed")
      return { kind: "completed", eventId: row.eventId, deadline: row.deadline };
    const deadline = this.deadline(row);
    if (!this.beforeDeadline(row)) return { kind: "unknown", deadline };
    if (row.phase === "reserved" && !row.started && row.owner === this.authority().key)
      return { kind: "needs_input", deadline };
    return { kind: "checking", deadline };
  }

  private deadline(row: OutboundResultRow): number {
    if (row.phase !== "reserving" && row.deadline !== undefined) return row.deadline;
    return Math.floor(row.startedAt / 1000) + reservationLifetime;
  }

  private beforeDeadline(row: OutboundResultRow): boolean {
    return this.context.jobs.api.now() < this.deadline(row);
  }

  private withinOutcomeRetention(row: OutboundResultRow): boolean {
    return this.context.jobs.api.now() <= this.deadline(row) + outcomeRetention;
  }

  private authority(): CurrentDeviceRef & { account: string } {
    const { api } = this.context.jobs;
    const { ref } = this;
    if (
      !sharedOutboundEnabled ||
      api.protocol !== 2 ||
      ref?.account === undefined ||
      api.signer?.publicKey !== ref.key ||
      api.origin !== ref.origin
    )
      throw new ApiFailure("unavailable");
    return { ...ref, account: ref.account };
  }

  private jobs(timeout = 4000): Jobs {
    const ref = this.ref;
    const { api } = this.context.jobs;
    if (ref === undefined) throw new ApiFailure("storage_failed");
    return new Jobs(
      api.withRequestTimeout(timeout).withGuard(async () => {
        if (!(await activeOutboundDevice(this.context.db, ref)))
          throw new ApiFailure("storage_failed");
      }),
    );
  }

  private guardedContext(): ConversationContext {
    // Relay preparation includes the server's ten-second readiness window.
    return { ...this.context, jobs: this.jobs(15_000) };
  }

  private async results(): Promise<OutboundResultRow[]> {
    this.authority();
    if (this.ref === undefined) throw new ApiFailure("storage_failed");
    const results = await outboundResults(this.context.db, this.ref, this.context.signerKey);
    if (results === undefined) throw new ApiFailure("storage_failed");
    return results;
  }

  private async latest(client: string): Promise<OutboundResultRow | undefined> {
    return (await this.results()).find(({ body }) => body.client_key === client);
  }

  private async save(
    before: OutboundResultRow | undefined,
    next: OutboundResultRow,
  ): Promise<void> {
    this.authority();
    if (
      this.ref === undefined ||
      !(await saveOutboundResult(this.context.db, this.ref, before, next))
    )
      throw new ApiFailure("storage_failed");
  }

  private lock(client: string, action: () => Promise<OutboundStatus>): Promise<OutboundStatus> {
    const { origin, account } = this.authority();
    const locks = globalThis.navigator?.locks;
    if (locks === undefined) throw new ApiFailure("unavailable");
    return locks.request(
      `rime-outbound:${origin}:${account}:${this.context.signerKey}:${client}`,
      { ifAvailable: true },
      (lock) => (lock === null ? { kind: "busy" } : action()),
    );
  }
}
