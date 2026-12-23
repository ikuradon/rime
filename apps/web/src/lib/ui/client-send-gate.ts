/* oxlint-disable import/max-dependencies, eslint/max-lines -- The settings gate coordinates evidence, locks, and their recovery entry points. */
import type { SyncHead } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import { Jobs } from "../signer/jobs.ts";
import { settleConnections } from "../signer/settle-connections.ts";
import { clientMarkStore } from "../storage/index.ts";
import type { LogDecision, PermissionSnapshot } from "../sync/index.ts";
import { cancelMarkedApproval, continueApproval } from "./client-approval.ts";
import { loadLogouts, recoverLogout, type PendingLogout } from "./client-logout.ts";
import { loadPending } from "./client-pending.ts";
import type { ClientRow } from "./clients.ts";
import {
  classifyReply,
  effectiveClientMarks,
  markKey,
  MarksUnreadable,
  MarkUnwritable,
  OnceRefused,
  publishClientMarks,
  readMarks,
  sameMarkedDecision,
  saveClientMark,
  targetKey,
  viewMark,
  type ClientMark,
  type MarkAttempt,
  type MarkView,
  type RecheckResult,
  type MarkOutcome,
  type MarkPublication,
} from "./client-once.ts";
import { ClientDeferred, snapshotOf, type ClientSettings } from "./client-settings.ts";
import { SEND_PREFIX, type SendMarker } from "./send-gate-store.ts";
import { ApprovalStopped } from "./client-reapproval.ts";

interface TargetState extends MarkPublication {
  key: string;
  v: 1;
  generation: string | null;
  marker: SendMarker | null;
}

export interface ClientBasis {
  accountId: string;
  targets: ReadonlyMap<string, TargetState>;
  blocked: ReadonlySet<string>;
  competition?: {
    client: string;
    head: SyncHead;
    revision: string;
    row: Pick<ClientRow, "session" | "connectionSeq">;
  };
}

function lockName(accountId: string, client: string): string {
  return `client:${targetKey(accountId, client)}`;
}

function emptyState(accountId: string, client: string): TargetState {
  return { key: lockName(accountId, client), v: 1, generation: null, marker: null };
}

function stateRow(row: unknown, prefix: string): row is TargetState {
  if (
    typeof row !== "object" ||
    row === null ||
    !("key" in row) ||
    typeof row.key !== "string" ||
    !row.key.startsWith(prefix)
  )
    return false;
  if (
    !("v" in row) ||
    row.v !== 1 ||
    !("generation" in row) ||
    (row.generation !== null && typeof row.generation !== "string") ||
    !("marker" in row) ||
    (row.marker !== null &&
      (typeof row.marker !== "object" ||
        !("generation" in row.marker) ||
        typeof row.marker.generation !== "string"))
  )
    throw new MarksUnreadable();
  return true;
}

export async function clientBasis(accountId: string): Promise<ClientBasis> {
  try {
    // Generations and pre-send evidence are read in one readonly transaction.
    const prefix = lockName(accountId, "");
    const rows = await clientMarkStore.all();
    const targets = new Map(
      rows.filter((row) => stateRow(row, prefix)).map((row) => [row.key.slice(prefix.length), row]),
    );
    const blocked = new Set(effectiveClientMarks(rows, accountId).map((mark) => mark.client));
    const unreadable = rows.flatMap((row) =>
      typeof row === "object" &&
      row !== null &&
      "accountId" in row &&
      row.accountId === accountId &&
      "client" in row &&
      typeof row.client === "string" &&
      (!("attempts" in row) || !Array.isArray(row.attempts))
        ? [row.client]
        : [],
    );
    for (const client of unreadable) blocked.add(client);
    return { accountId, targets, blocked };
  } catch {
    throw new MarksUnreadable();
  }
}

function targetState(accountId: string, client: string, basis: ClientBasis): TargetState {
  return basis.targets.get(client) ?? emptyState(accountId, client);
}

function clientLocks(settings: ClientSettings): ClientSettings["locks"] {
  try {
    const locks = settings.locks ?? globalThis.navigator?.locks;
    return typeof locks?.request === "function" ? locks : undefined;
  } catch {
    return undefined;
  }
}

export function clientLocksAvailable(settings: ClientSettings): boolean {
  return clientLocks(settings) !== undefined;
}

function takeClientLock<T>(
  settings: ClientSettings,
  client: string,
  mode: LockMode,
  work: () => Promise<T>,
): Promise<T> {
  const locks = clientLocks(settings);
  if (locks === undefined) return Promise.reject(new OnceRefused("locks-unavailable", client));
  return locks.request(
    SEND_PREFIX + lockName(settings.accountId, client),
    { ifAvailable: true, mode },
    (lock) => {
      if (lock === null)
        throw new ClientDeferred(
          localSections.has(lockName(settings.accountId, client)) ? "local" : "other",
        );
      return work();
    },
  );
}

interface Evidence {
  state: TargetState;
  marks: ClientMark[];
}

function revision(state: TargetState, marks: readonly ClientMark[]): string {
  return JSON.stringify([state.generation, state.marker, marks]);
}

const localSections = new Set<string>();

export function clientSectionIsLocal(accountId: string, client: string): boolean {
  return localSections.has(lockName(accountId, client));
}

export async function clientGateStatus(settings: ClientSettings, client: string) {
  if (!clientLocksAvailable(settings)) return "locks-unavailable";
  const name = lockName(settings.accountId, client);
  if (localSections.has(name)) return "sending";
  // This is a display hint. Leave acquisition to the operation or explicit reconciliation.
  try {
    const locks = globalThis.navigator?.locks;
    const held = await locks?.query();
    if (
      held?.held?.some((lock) => lock.name === SEND_PREFIX + name && lock.mode === "exclusive") ===
      true
    )
      return "elsewhere";
    const { state, marks } = await evidence(settings.accountId, client);
    return state.marker !== null || marks.length > 0 ? "pending" : "ready";
  } catch {
    return "unreadable";
  }
}

async function evidence(accountId: string, client: string): Promise<Evidence> {
  const marks = (await readMarks(accountId)).filter((mark) => mark.client === client);
  const basis = await clientBasis(accountId);
  if (basis.blocked.has(client) && marks.length === 0) throw new MarksUnreadable();
  return {
    state: targetState(accountId, client, basis),
    marks: marks.toSorted((a, b) => a.key.localeCompare(b.key)),
  };
}

function marker(): SendMarker {
  return {
    v: 1,
    id: crypto.randomUUID(),
    at: Date.now(),
    state: "sending",
    generation: crypto.randomUUID(),
  };
}

function allowedDecision(decision: LogDecision, snapshot: PermissionSnapshot, client: string) {
  switch (decision.kind) {
    case "restrict":
    case "approve_session":
      return decision.client === client ? { decision } : null;
    case "confirm_session":
    case "cancel_session": {
      const pending = snapshot.pending.get(decision.operationId);
      if (pending?.record.kind !== "approve_session" || pending.record.client !== client)
        return null;
      return { decision, provisional: { originSeq: pending.originSeq, record: pending.record } };
    }
    case "cancel":
    case "confirm":
    case "decision":
    case "retry":
      return null;
    default:
      return null;
  }
}

class ClientSection {
  readonly marker = marker();
  readonly context: NonNullable<ClientSettings["section"]>;
  readonly settings: ClientSettings;
  private started = false;
  private mayHaveSentSession = false;
  private competing = false;
  private fixedAttemptSent = false;
  private wonFixed = false;
  private operation?: NonNullable<ClientMark["logout"]>;

  constructor(
    private readonly original: ClientSettings,
    private readonly client: string,
    private readonly before: Evidence | null,
  ) {
    this.context = {
      client,
      beforeSession: async (target) => {
        if (target !== client || this.context.fixedHead !== undefined) throw new ClientDeferred();
        if (
          !this.wonFixed &&
          this.before?.marks.some((mark) =>
            mark.attempts.some((attempt) => attempt.fixed === true),
          ) === true
        )
          throw new ClientDeferred();
        await this.start();
        this.mayHaveSentSession = true;
      },
      logout: (op) => {
        this.operation = op;
      },
      settleConnections: () => settleConnections(original.log, new Jobs(original.api), client),
    };
    this.settings = {
      ...original,
      section: this.context,
      log: new Proxy(original.log, {
        get: (log, property, receiver) => {
          if (property === "appendDecision") return this.appendDecision.bind(this);
          const value: unknown = Reflect.get(log, property, receiver);
          return typeof value === "function"
            ? (...args: unknown[]): unknown => Reflect.apply(value, log, args) as unknown
            : value;
        },
      }),
    };
  }

  async begin(
    basis: ClientBasis | undefined,
    latest?: () => Promise<ClientRow | undefined>,
    retry?: PendingLogout,
  ): Promise<void> {
    const { client, before } = this;
    if (before === null) throw new OnceRefused("unreadable", client);
    const fixed = basis?.competition;
    const canCompete =
      fixed?.client === client && fixed.revision === revision(before.state, before.marks);
    // A fixed-H retry chosen before this document checked the marks (e.g. after a reload) needs
    // 「確かめる」, not a list refresh: only the check creates the competition basis (L134 N3).
    if (!canCompete && (before.state.marker !== null || before.marks.length > 0))
      throw new OnceRefused("pending", client);
    if (retry !== undefined && !canCompete) throw new OnceRefused("stale", client);
    if (
      basis?.accountId !== this.original.accountId ||
      (!canCompete && basis.blocked.has(client)) ||
      targetState(basis.accountId, client, basis).generation !== before.state.generation ||
      (!canCompete && (basis.targets.get(client)?.marker ?? null) !== null)
    )
      throw new OnceRefused("stale", client);
    if (canCompete) {
      const row = await latest?.();
      const snapshot = await snapshotOf(this.settings.log, true);
      if (
        row?.client !== client ||
        !sameMarkedDecision(row.session, fixed.row.session) ||
        row.connectionSeq !== fixed.row.connectionSeq ||
        !sameMarkedDecision(snapshot.head, fixed.head)
      )
        throw new OnceRefused("stale", client);
      if (retry !== undefined) this.verifySelectedLogout(retry, row, before.marks, fixed.head);
      this.context.fixedHead = fixed.head;
      this.competing = true;
    }
    await this.start();
  }

  private verifySelectedLogout(
    retry: PendingLogout,
    row: ClientRow,
    marks: readonly ClientMark[],
    head: SyncHead,
  ): void {
    const saved = marks.find((mark) => mark.operationId === retry.operationId);
    if (
      retry.client !== this.client ||
      row.logoutOperation !== retry.operationId ||
      !sameMarkedDecision(retry.fixedHead, head) ||
      (saved !== undefined && !sameMarkedDecision(saved.logout, retry))
    )
      throw new OnceRefused("stale", this.client);
  }

  private async start(): Promise<void> {
    if (this.original.active?.() === false) throw new ClientDeferred();
    if (this.started) return;
    if (this.before === null) throw new MarkUnwritable(false);
    const state = this.before.state;
    try {
      const next: TargetState = {
        ...state,
        generation: state.marker?.generation ?? state.generation,
        marker: this.marker,
      };
      await clientMarkStore.put(next);
    } catch {
      throw new MarkUnwritable(false);
    }
    this.started = true;
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- The attempt and its receipt share the same section and snapshot.
  private async appendDecision(snapshot: PermissionSnapshot, input: LogDecision) {
    const { accountId, log } = this.original;
    const bound = allowedDecision(input, snapshot, this.client);
    if (bound === undefined || bound === null) throw new ApiFailure("forbidden");
    await this.start();
    const { decision } = bound;
    const key = markKey(accountId, this.client, `${decision.operationId}:${decision.kind}`);
    const stored = await evidence(accountId, this.client);
    const previous =
      stored.marks.find((mark) => mark.key === key) ??
      stored.marks.find(
        (mark) =>
          mark.operationId === decision.operationId && sameMarkedDecision(mark.decision, decision),
      );
    if (previous !== undefined && !sameMarkedDecision(previous.decision, decision))
      throw new ClientDeferred();
    const fixed = this.context.fixedHead ?? previous?.attempts.find((attempt) => attempt.fixed);
    if (
      fixed !== undefined &&
      (fixed.seq !== snapshot.head.seq || fixed.hash !== snapshot.head.hash)
    )
      throw new ClientDeferred();
    if (this.competing && this.context.fixedHead !== undefined && this.fixedAttemptSent)
      throw new ClientDeferred();
    if (
      this.context.fixedHead === undefined &&
      fixed === undefined &&
      stored.marks.some(
        (entry) =>
          entry.operationId === decision.operationId &&
          entry.attempts.some((attempt) => attempt.fixed),
      )
    )
      throw new ClientDeferred();
    const attempt: MarkAttempt = {
      ...snapshot.head,
      section: this.marker.id,
      ...(fixed === undefined ? {} : { fixed: true }),
    };
    const mark: ClientMark = {
      key: previous?.key ?? key,
      accountId,
      client: this.client,
      operationId: decision.operationId,
      ...bound,
      attempts: [...(previous?.attempts ?? []), attempt],
      ...(this.operation?.operationId === decision.operationId &&
      this.operation.client === this.client
        ? { logout: this.operation }
        : {}),
    };
    try {
      await saveClientMark(mark);
    } catch {
      throw new MarkUnwritable(stored.marks.length === 0 && !this.mayHaveSentSession);
    }
    if (this.competing && this.context.fixedHead !== undefined) this.fixedAttemptSent = true;
    const markedRevision = JSON.stringify(mark);
    if (this.original.active?.() === false) throw new ClientDeferred();
    const reply = await log.appendDecision(snapshot, decision);
    const observed = classifyReply(reply, decision);
    if (observed !== "none") {
      attempt.reply = observed;
      if (this.context.fixedHead === undefined || reply.result !== "appended")
        await saveClientMark(mark).catch(() => {});
    }
    if (this.context.fixedHead !== undefined && reply.result === "appended") {
      // H + 1 is ours. Commit that evidence before the caller can start its next stage.
      const displaced = stored.marks.filter(
        (old) =>
          old.key !== mark.key &&
          old.attempts.every((prior) => prior.seq === attempt.seq && prior.hash === attempt.hash),
      );
      try {
        const next: TargetState = { ...stored.state, generation: crypto.randomUUID() };
        await publishClientMarks(
          accountId,
          next,
          displaced,
          [{ key: mark.key, previous: markedRevision, replacement: mark }],
          this.original.active,
        );
      } catch {
        throw new MarkUnwritable(false);
      }
      delete this.context.fixedHead;
      this.wonFixed = true;
      if (
        displaced.some(
          (old) =>
            old.logout !== undefined &&
            old.attempts.every((prior) => prior.section !== undefined && prior.reply !== "landed"),
        )
      )
        this.original.onDisplacedLogout?.(this.client);
    }
    return reply;
  }

  async finish(returned: boolean): Promise<void> {
    if (!this.started || this.original.active?.() === false) return;
    const { accountId } = this.original;
    const { state, marks } = await evidence(accountId, this.client);
    if (state.marker?.id !== this.marker.id) return;
    const completed = marks.filter(
      (mark) =>
        mark.attempts.some((attempt) => attempt.section === this.marker.id) &&
        (this.wonFixed || !mark.attempts.some((attempt) => attempt.fixed)) &&
        !viewMark(mark).open,
    );
    const needsCheck =
      (this.mayHaveSentSession && !returned) || (this.before?.state.marker ?? null) !== null;
    const next: TargetState = {
      ...state,
      generation: this.marker.generation,
      marker: needsCheck ? { ...this.marker, state: "unknown" } : null,
    };
    await publishClientMarks(accountId, next, completed, [], this.original.active);
  }
}

export function withClientSection<T>(
  settings: ClientSettings,
  client: string,
  work: (
    scoped: ClientSettings,
    begin: (
      basis: ClientBasis | undefined,
      latest?: () => Promise<ClientRow | undefined>,
      retry?: PendingLogout,
    ) => Promise<void>,
  ) => Promise<T>,
): Promise<T> {
  return takeClientLock(settings, client, "exclusive", async () => {
    const name = lockName(settings.accountId, client);
    localSections.add(name);
    const before = await evidence(settings.accountId, client).catch(() => null);
    const section = new ClientSection(settings, client, before);
    let returned = false;
    try {
      const result = await work(section.settings, (basis, latest, retry) =>
        section.begin(basis, latest, retry),
      );
      returned = true;
      return result;
    } finally {
      await section.finish(returned).catch(() => {});
      localSections.delete(name);
    }
  });
}

export function withClientResumes(settings: ClientSettings): ClientSettings {
  return {
    ...settings,
    resume: (client, work) => withClientSection(settings, client, work),
  };
}

function savedApproval(settings: ClientSettings, mark: ClientMark) {
  try {
    return (
      loadPending(settings).find(
        (op) => op.operationId === mark.operationId && op.client === mark.client,
      ) ?? null
    );
  } catch {
    return null;
  }
}

function recoveryView(
  settings: ClientSettings,
  mark: ClientMark,
  snapshot: PermissionSnapshot,
): MarkView {
  const view = viewMark(mark, snapshot);
  if (
    mark.decision.kind === "cancel_session" ||
    (mark.decision.kind === "confirm_session" && savedApproval(settings, mark) === null)
  )
    view.cancelOnly = true;
  return view;
}

/**
 * 「確かめる」（docs/send-once.md §1.2 の 2・3、§3）。一つ目の鍵で印と世代を読み、鍵を放してから検証済みのログと一覧を
 * 読む。二つ目の鍵で、印と世代が一つ目から変わっていないことを確かめてから、着き得る試みが無くなった印を片付けて世代を
 * 発行する。`read` は一つ目の鍵とログの読み取りの後に呼ぶ。返す `basis` は、`read` が返した行にだけ結び付けてよい
 * （その行は、二つ目の鍵の下で発行・確認した世代より後に始めた送信を含まない）。
 */
// oxlint-disable-next-line eslint/max-lines-per-function -- The second lock must settle only the evidence verified after the first.
export async function recheckClient(
  settings: ClientSettings,
  client: string,
  read: () => Promise<ClientRow | null | undefined>,
): Promise<
  RecheckResult & {
    state?: TargetState;
    /** `read` が返した行の根拠（L131 F6）。世代を発行・確認できなかったときは無い。 */
    basis?: ClientBasis;
    competition?: ClientBasis["competition"];
    chooseBlockAgain?: true;
    publicationFailed?: true;
  }
> {
  const { accountId } = settings;
  const before = await takeClientLock(settings, client, "shared", () =>
    evidence(accountId, client),
  );
  const snapshot = await snapshotOf(settings.log);
  const row = await read();
  if (row === undefined) throw new ApiFailure("unavailable");
  const settled = before.marks.map((mark) => recoveryView(settings, mark, snapshot));
  const pending = settled.filter(
    (view) =>
      view.open &&
      (view.mark.decision.kind !== "approve_session" ||
        view.mark.attempts.some((attempt) => attempt.fixed)),
  );
  const closed = settled.filter((view) => !pending.includes(view));
  const writes = before.state.marker !== null || closed.length > 0;
  const state = await takeClientLock(
    settings,
    client,
    writes ? "exclusive" : "shared",
    async () => {
      const current = await evidence(accountId, client);
      if (revision(before.state, before.marks) !== revision(current.state, current.marks))
        throw new ClientDeferred();
      if (!writes) return before.state;
      const next = {
        ...before.state,
        generation:
          before.state.marker !== null && before.state.generation !== before.state.marker.generation
            ? before.state.marker.generation
            : crypto.randomUUID(),
        marker: null,
      } satisfies TargetState;
      try {
        await publishClientMarks(
          accountId,
          next,
          closed.map((view) => view.mark),
          [],
          settings.active,
        );
      } catch {
        return null;
      }
      return next;
    },
  );
  if (state === null) return { settled: [], pending: settled, publicationFailed: true };
  const competition = competitionFor(client, state, pending, snapshot, row);
  const chooseBlockAgain = closed.some(
    ({ mark, outcome }) =>
      outcome === "recorded" &&
      mark.decision.kind === "restrict" &&
      mark.decision.effect.kind === "block" &&
      mark.attempts.some((attempt) => attempt.fixed === true),
  );
  return {
    settled: closed.map((view) => view.outcome),
    pending,
    state,
    basis: {
      accountId,
      targets: new Map([[client, state]]),
      // Marks that may still land keep the row closed to (C) unless it competes at the same H.
      blocked: new Set(pending.length > 0 ? [client] : []),
      ...(competition === undefined ? {} : { competition }),
    },
    competition,
    ...(chooseBlockAgain ? { chooseBlockAgain: true } : {}),
  };
}

function competitionFor(
  client: string,
  state: TargetState,
  pending: MarkView[],
  snapshot: PermissionSnapshot,
  row: ClientRow | null,
): ClientBasis["competition"] {
  if (row === null || pending.length === 0) return undefined;
  const obsolete = pending.some(({ mark, resend }) => {
    const op = mark.logout;
    return (
      op !== undefined &&
      resend !== undefined &&
      (row.session?.state !== "known" ||
        row.session.generation !== op.generation ||
        row.session.updated_at !== op.updatedAt ||
        row.session.updated_by !== op.updatedBy ||
        row.connectionSeq !== op.connectionSeq)
    );
  });
  if (
    !obsolete ||
    !pending.every(
      ({ mark, resend }) =>
        resend !== undefined &&
        mark.attempts.every(
          (attempt) =>
            (attempt.fixed === true || mark.logout !== undefined) &&
            sameMarkedDecision({ seq: attempt.seq, hash: attempt.hash }, snapshot.head),
        ),
    )
  )
    return undefined;
  return {
    client,
    head: snapshot.head,
    revision: revision(
      state,
      pending.map((view) => view.mark),
    ),
    row: { session: row.session, connectionSeq: row.connectionSeq },
  };
}

// oxlint-disable-next-line eslint/max-lines-per-function -- Retry dispatch is tied to the freshly read mark.
export async function resumeClientMark(
  settings: ClientSettings,
  view: MarkView,
): Promise<{ outcome: MarkOutcome; kept: boolean } | null> {
  const { accountId } = settings;
  const { client, key } = view.mark;
  const outcome = await withClientSection(settings, client, async (current) => {
    const { marks } = await evidence(accountId, client);
    const mark = marks.find((entry) => entry.key === key);
    if (mark === undefined) throw new ClientDeferred();
    const snapshot = await snapshotOf(current.log, true);
    if (viewMark(mark, snapshot).resend === undefined) throw new ClientDeferred();
    switch (mark.decision.kind) {
      case "restrict": {
        if (mark.decision.effect.kind !== "logout") {
          const reply = await current.log.appendDecision(snapshot, mark.decision);
          const observed = classifyReply(reply, mark.decision);
          return observed === "landed" ? ("recorded" as const) : null;
        }
        const op =
          mark.logout ??
          loadLogouts(current).find(
            (entry) => entry.operationId === mark.operationId && entry.client === client,
          );
        if (op === undefined) throw new ClientDeferred();
        await recoverLogout(current, op, snapshot.head, mark.decision);
        return null;
      }
      case "cancel_session":
      case "confirm_session":
        if (mark.decision.kind === "confirm_session" && view.cancelOnly !== true) {
          const op = savedApproval(current, mark);
          if (op === null) throw new ClientDeferred();
          await continueApproval(current, op);
          return null;
        }
        if (mark.provisional === undefined) throw new ClientDeferred();
        await cancelMarkedApproval(current, client, snapshot.head, mark.provisional).catch(
          (cause: unknown) => {
            if (!(cause instanceof ApprovalStopped)) throw cause;
          },
        );
        return null;
      case "approve_session":
        throw new ClientDeferred();
      default:
        return null;
    }
  });
  if (outcome === null) return null;
  const kept = await evidence(accountId, client).then(
    ({ marks, state }) => state.marker !== null || marks.some((mark) => mark.key === key),
    () => true,
  );
  return { outcome, kept };
}
