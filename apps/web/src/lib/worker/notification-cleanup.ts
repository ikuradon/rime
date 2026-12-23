// oxlint-disable eslint/max-lines -- scoped reservations and cleanup share a single Cache
import { currentSyncRules } from "@rime/api-types";
import { noticeKind } from "./notification-diagnostics.ts";
import type { DiagnosticFields } from "./diagnostics.ts";
import { isRecord } from "../api/error.ts";
import { noticeNavigation, type NoticeSpec, UPDATE_TAG } from "./notice.ts";

export const CLEANUP_NOTIFICATIONS = "rime.cleanup-notifications";
const CACHE = "rime-notification-cleanup";
const KEEP_UNDISPLAYED_MS = 120_000;
const KEEP_JOB_SNAPSHOT_MS = 48 * 60 * 60 * 1000;
/** The new version is announced again when a phone still runs the old one after this time. */
const KEEP_TOLD_MS = 30 * 24 * 60 * 60 * 1000;
// WebKit の本番の最短表示時間は 30 秒。表示要求とブラウザ内部の作成時刻の差も見込む。
const MINIMUM_AGE_MS = 31_000;
const JOB_TAG = /^(rime-job:[0-9a-f]{64}:[0-9a-f]{64})(?::temporary)?$/u;

interface PendingDisplay {
  instance: string;
  at: number;
}

interface JobInstances {
  visible: string[];
  legacy?: PendingDisplay;
}

export type NoticeReason =
  | "legacy"
  | "replacement"
  | "general"
  | "approval"
  | "automatic"
  | "update"
  | "new-version"
  | "common"
  | "storage-unavailable"
  | "prior-pending"
  | "lookup-unavailable"
  | "no-slot";

interface RequestDetails {
  attempt?: string;
  reason?: NoticeReason;
  temporary?: boolean;
  signal?: AbortSignal | undefined;
  beforeIssue?: () => void;
}

interface CloseOptions {
  minimumAge?: boolean;
  resume?: boolean;
  signal?: AbortSignal | undefined;
}

type Displayed = Pick<Notification, "data" | "tag" | "close">;
type Registration = {
  getNotifications(filter?: GetNotificationOptions): Promise<readonly Displayed[]>;
  showNotification(title: string, options?: NotificationOptions): Promise<void>;
};
interface CleanupCache {
  keys(): Promise<readonly Request[]>;
  match(url: string): Promise<Response | undefined>;
  put(url: string, response: Response): Promise<void>;
  delete(url: string): Promise<boolean>;
}
type CleanupStorage = {
  has(name: string): Promise<boolean>;
  open(name: string): Promise<CleanupCache>;
};

export function notificationStamp(notification: Displayed) {
  const data: unknown = notification.data;
  if (
    data === null ||
    typeof data !== "object" ||
    !("instance" in data) ||
    typeof data.instance !== "string" ||
    !("shownAt" in data) ||
    typeof data.shownAt !== "number"
  )
    return null;
  return {
    instance: data.instance,
    shownAt: data.shownAt,
    attempt: "attempt" in data && typeof data.attempt === "string" ? data.attempt : undefined,
    fence:
      "approvalFence" in data && typeof data.approvalFence === "number"
        ? data.approvalFence
        : undefined,
    automatic: "automatic" in data && data.automatic === true,
    /** The notice of a new version stays until a worker with other rules runs: then the user has opened Rime. */
    outdated:
      "rules" in data &&
      typeof data.rules === "string" &&
      data.rules !== currentSyncRules().rules_id,
    approvalReplacement: "approvalReplacement" in data && data.approvalReplacement === true,
    temporary:
      "reason" in data &&
      (data.reason === "general" ||
        data.reason === "update" ||
        data.reason === "common" ||
        data.reason === "lookup-unavailable" ||
        data.reason === "storage-unavailable" ||
        data.reason === "prior-pending" ||
        data.reason === "no-slot"),
  };
}

function passing(notice: Displayed): boolean {
  const stamp = notificationStamp(notice);
  return stamp?.temporary === true || stamp?.outdated === true;
}

/** 片付ける通知の個体を記録する。次の push や画面の表示で、十分古い個体だけを閉じる。 */
export class NotificationCleanup {
  private sweep: { at: number; timer: ReturnType<typeof setTimeout> } | undefined;
  private readonly turns = new Map<string, Promise<unknown>>();
  private readonly collecting = new Map<string, Promise<void>>();
  private commonGeneration = 0;
  private readonly issued = new Map<
    string,
    Map<string, { expires: number; timer: ReturnType<typeof setTimeout> }>
  >();
  private readonly jobWrites = new Map<string, Promise<unknown>>();

  constructor(
    private readonly registration: Registration,
    private readonly storage: CleanupStorage,
    private readonly origin: string,
    private readonly scheduleCleanup = false,
    private readonly traceClose?: (instance: string, tag: string) => void,
    private readonly slotAvailable?: (tag: string) => Promise<void>,
    private readonly traceIssue?: (
      attempt: string,
      instance: string,
      tag: string,
      kind: NonNullable<DiagnosticFields["notice"]>,
    ) => void,
  ) {}

  // oxlint-disable-next-line eslint/max-lines-per-function -- keep the display reservation and its cleanup in the same scope
  show = async (
    notice: NoticeSpec,
    instance: string = crypto.randomUUID(),
    details: RequestDetails = {},
  ): Promise<void> => {
    const tag = notice.options.tag ?? "";
    const issue = () => {
      details.signal?.throwIfAborted();
      details.beforeIssue?.();
      if (details.temporary === true) void this.reserve(instance).catch(() => {});
      const { title, options } = notice;
      const data: unknown = options.data;
      const display = {
        ...options,
        navigate: noticeNavigation(notice, this.origin),
        data: {
          ...(typeof data === "object" && data !== null ? data : {}),
          instance,
          shownAt: Date.now(),
          attempt: details.attempt ?? instance,
          reason: details.reason ?? this.defaultReason(notice),
        },
      };
      const pending =
        this.issued.get(tag) ??
        new Map<string, { expires: number; timer: ReturnType<typeof setTimeout> }>();
      const settled = () => {
        this.releaseIssued(tag, instance);
      };
      pending.set(instance, {
        expires: Date.now() + KEEP_UNDISPLAYED_MS,
        timer: setTimeout(settled, KEEP_UNDISPLAYED_MS),
      });
      this.issued.set(tag, pending);
      try {
        if (tag === UPDATE_TAG) this.commonGeneration++;
        this.traceIssue?.(
          display.data.attempt,
          instance,
          tag,
          noticeKind(display.data, tag, notice.approval === true),
        );
        return { result: this.registration.showNotification(title, display).finally(settled) };
      } catch (error) {
        settled();
        throw error;
      }
    };
    // A10: U remains available while cleanup is querying the OS.
    const { result } = tag === UPDATE_TAG ? issue() : await this.inOrder(tag, issue);
    await result;
  };

  private defaultReason(notice: NoticeSpec): NoticeReason {
    if (notice.approval === true) return "approval";
    return this.scheduleCleanup && notice.options.tag === UPDATE_TAG ? "update" : "legacy";
  }

  private releaseIssued(tag: string, instance: string): void {
    const pending = this.issued.get(tag);
    if (pending === undefined) return;
    clearTimeout(pending.get(instance)?.timer);
    pending.delete(instance);
    if (pending.size === 0) this.issued.delete(tag);
  }

  private hasIssued(tag: string): boolean {
    for (const [instance, { expires }] of this.issued.get(tag) ?? []) {
      if (expires <= Date.now()) this.releaseIssued(tag, instance);
    }
    return this.issued.has(tag);
  }

  private inOrder<T>(tag: string, action: () => T | Promise<T>): Promise<T> {
    const turn = (this.turns.get(tag) ?? Promise.resolve())
      .catch(() => {})
      .then(action)
      .finally(() => {
        if (this.turns.get(tag) === turn) this.turns.delete(tag);
      });
    this.turns.set(tag, turn);
    return turn;
  }

  current(tag?: string): Promise<readonly Displayed[]> {
    return this.registration.getNotifications(tag === undefined ? undefined : { tag });
  }

  observeJob(tag: string, shown: readonly Displayed[]): Promise<boolean> {
    for (const notice of shown) {
      const stamp = notificationStamp(notice);
      if (stamp !== null) this.releaseIssued(notice.tag, stamp.instance);
    }
    return this.withJobCache(tag, async (cache) => {
      const visible = shown.map((notice) => notificationStamp(notice)?.instance ?? "");
      const [{ legacy } = {}, pending] = await Promise.all([
        this.readJob(cache, tag),
        this.readPending(cache, tag),
      ]);
      const observed = pending.filter(({ instance }) => visible.includes(instance));
      const remaining = pending.length - observed.length;
      await Promise.all([
        this.writeJob(cache, tag, {
          visible,
          ...(legacy !== undefined && !visible.includes(legacy.instance) && { legacy }),
        }),
        ...observed.map(({ instance }) => cache.delete(this.pendingKey(tag, instance))),
      ]);
      return remaining === 0 && (legacy === undefined || visible.includes(legacy.instance));
    });
  }

  async knownJobInstances(tag: string): Promise<string[] | undefined> {
    const cache = await this.storage.open(CACHE);
    return (await this.readJob(cache, tag))?.visible;
  }

  beginJobDisplay(tag: string, instance: string): Promise<boolean> {
    return this.withJobCache(tag, async (cache) => {
      const [old, pending] = await Promise.all([
        this.readJob(cache, tag),
        this.readPending(cache, tag),
      ]);
      if (
        old === undefined ||
        old.legacy !== undefined ||
        pending.length > 0 ||
        old.visible.length >= 2 ||
        this.hasIssued(tag)
      )
        return false;
      const at = Date.now();
      await cache.put(
        this.pendingKey(tag, instance),
        new Response(JSON.stringify({ instance, at }), {
          headers: { "x-rime-keep-until": String(at + KEEP_UNDISPLAYED_MS) },
        }),
      );
      return true;
    });
  }

  async finishJobDisplay(tag: string, instance: string, shown: boolean): Promise<void> {
    await this.withJobCache(tag, async (cache) => {
      const key = this.pendingKey(tag, instance);
      const marker = await cache.match(key);
      if (marker === undefined) return;
      if (shown && Number(marker.headers.get("x-rime-keep-until")) > Date.now()) {
        const old = await this.readJob(cache, tag);
        if (old !== undefined && !old.visible.includes(instance))
          await this.writeJob(cache, tag, { ...old, visible: [...old.visible, instance] });
      }
      await cache.delete(key);
    });
  }

  private async readJob(cache: CleanupCache, tag: string): Promise<JobInstances | undefined> {
    const marker = await cache.match(this.jobKey(tag));
    if (marker === undefined) return undefined;
    const data: unknown = await marker.json();
    if (this.isInstances(data)) return { visible: data };
    if (isRecord(data) && this.isInstances(data["visible"])) {
      const legacy = data["pending"];
      if (legacy === undefined) return { visible: data["visible"] };
      if (typeof legacy === "string") {
        // The old writer stamped the snapshot at reservation time. An undated
        // legacy reservation cannot block a new worker.
        const at = Number(marker.headers.get("x-rime-keep-until")) - KEEP_JOB_SNAPSHOT_MS;
        return Date.now() - at < KEEP_UNDISPLAYED_MS
          ? { visible: data["visible"], legacy: { instance: legacy, at } }
          : { visible: data["visible"] };
      }
    }
    throw new Error("Invalid job notification snapshot");
  }

  private async readPending(cache: CleanupCache, tag: string): Promise<PendingDisplay[]> {
    const prefix = this.pendingKey(tag, "");
    const keys = (await cache.keys()).filter(({ url }) => url.startsWith(prefix));
    const entries = await Promise.all(
      keys.map(async ({ url }) => {
        const marker = await cache.match(url);
        const entry: unknown = await marker?.json();
        return entry;
      }),
    );
    return entries.filter(
      (entry): entry is PendingDisplay =>
        isRecord(entry) &&
        typeof entry["instance"] === "string" &&
        typeof entry["at"] === "number" &&
        Date.now() - entry["at"] < KEEP_UNDISPLAYED_MS,
    );
  }

  private isInstances(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((entry) => typeof entry === "string");
  }

  private withJobCache<T>(tag: string, action: (cache: CleanupCache) => Promise<T>): Promise<T> {
    const operation = (this.jobWrites.get(tag) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => action(await this.storage.open(CACHE)))
      .finally(() => {
        if (this.jobWrites.get(tag) === operation) this.jobWrites.delete(tag);
      });
    this.jobWrites.set(tag, operation);
    return operation;
  }

  private writeJob(cache: CleanupCache, tag: string, { visible, legacy }: JobInstances) {
    // Rollback readers still read and rewrite this key. Each live reservation
    // has its own key, so callbacks can delete only their own instance.
    return cache.put(
      this.jobKey(tag),
      new Response(
        JSON.stringify(legacy === undefined ? { visible } : { visible, pending: legacy.instance }),
        {
          headers: {
            "x-rime-keep-until": String((legacy?.at ?? Date.now()) + KEEP_JOB_SNAPSHOT_MS),
          },
        },
      ),
    );
  }

  async closeAccount(account: string): Promise<void> {
    const through = Date.now();
    const displayed = await this.lookup();
    if (displayed !== null) {
      await this.closeAccountNotices(account, through, displayed, true);
      return;
    }
    const cache = await this.storage.open(CACHE);
    await cache.put(
      `${this.revocationPrefix()}${encodeURIComponent(account)}/${through}`,
      new Response(null, {
        headers: { "x-rime-keep-until": String(through + KEEP_JOB_SNAPSHOT_MS) },
      }),
    );
    this.schedule(Date.now() + MINIMUM_AGE_MS);
  }

  private async closeAccountNotices(
    account: string,
    through: number,
    displayed: readonly Displayed[],
    includeLegacy: boolean,
  ): Promise<void> {
    await Promise.all(
      displayed
        .filter(({ tag }) => tag.startsWith(`rime-job:${account}:`))
        .map(async (notice) => {
          const stamp = notificationStamp(notice);
          if (stamp === null) {
            if (includeLegacy) await this.dismiss(notice);
          } else if (stamp.shownAt <= through) {
            await this.collectInstance(notice, stamp.instance);
          }
        }),
    );
  }

  close = async (tag: string, instance: string): Promise<void> => {
    await this.closeInstance(tag, instance, { minimumAge: true, resume: true });
  };

  async dismiss(notification: Displayed, resume = true): Promise<void> {
    await this.retire(notification, { minimumAge: true, resume });
  }

  /** A slot check may ask the OS to close early. The OS can refuse. */
  async retire(notification: Displayed, options: CloseOptions = {}): Promise<void> {
    const entry = notificationStamp(notification);
    if (entry === null) {
      // Legacy notifications have no identity to recheck.
      await this.inOrder(notification.tag, () => {
        options.signal?.throwIfAborted();
        notification.close();
      });
      return;
    }
    await this.closeInstance(notification.tag, entry.instance, options);
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- close and its verification have different turn boundaries
  private async closeInstance(
    tag: string,
    instance: string,
    { minimumAge = false, resume = false, signal }: CloseOptions,
  ): Promise<void> {
    const closed = await this.inOrder(tag, async () => {
      signal?.throwIfAborted();
      this.hasIssued(tag);
      // An OS callback can settle after the list is captured. Keep the
      // in-flight IDs from the start of the lookup until we see them in it.
      const pending = new Set(this.issued.get(tag)?.keys());
      const generation = this.commonGeneration;
      const notifications = await this.lookup(tag);
      signal?.throwIfAborted();
      if (notifications === null || (tag === UPDATE_TAG && generation !== this.commonGeneration))
        return false;
      const target = notifications.find(
        (notice) => notice.tag === tag && notificationStamp(notice)?.instance === instance,
      );
      for (const notice of notifications) {
        const stamp = notificationStamp(notice);
        if (notice.tag !== tag || stamp === null) continue;
        pending.delete(stamp.instance);
        this.releaseIssued(tag, stamp.instance);
      }
      if (target === undefined || pending.size > 0) return false;
      const stamp = notificationStamp(target);
      if (minimumAge && stamp !== null && Date.now() - stamp.shownAt < MINIMUM_AGE_MS) return false;
      try {
        target.close();
        return true;
      } catch {
        return false;
      }
    });
    if (!closed) {
      if (minimumAge) await this.reserve(instance);
      else void this.reserve(instance).catch(() => {});
      return;
    }
    this.traceClose?.(instance, tag);
    const jobTag = JOB_TAG.exec(tag)?.[1];
    if (jobTag === undefined || this.slotAvailable === undefined || !minimumAge) return;
    const shown = await this.lookup(tag);
    if (shown === null || shown.some((notice) => notificationStamp(notice)?.instance === instance))
      return;
    const removed = await this.withJobCache(jobTag, async (cache) => {
      const old = await this.readJob(cache, jobTag);
      if (old === undefined || !old.visible.includes(instance)) return false;
      await this.writeJob(cache, jobTag, {
        ...old,
        visible: old.visible.filter((id) => id !== instance),
      });
      return true;
    });
    if (removed && resume) await this.slotAvailable(jobTag);
  }

  private collectInstance(notification: Displayed, instance: string): Promise<void> {
    const key = JSON.stringify([notification.tag, instance]);
    const existing = this.collecting.get(key);
    if (existing !== undefined) return existing;
    const work = this.dismiss(notification).finally(() => {
      this.collecting.delete(key);
    });
    this.collecting.set(key, work);
    return work;
  }

  /** `timer`: the sweep timer runs it, outside any SW event. */
  // oxlint-disable-next-line eslint/max-lines-per-function -- one sweep over the shown notices and the cleanup marks
  async collect(timer = false): Promise<void> {
    // B1 (t443): closing a job notice here can resume its job, and the resume writes the main database. No event holds
    // the timer's work (also not one that happens to be in flight: it may end first), so the timer leaves those
    // notices (and revocations, which close job notices) to the next event's sweep. The older notice stays meanwhile.
    const deferJobs = timer && this.slotAvailable !== undefined;
    const exists = await this.storage.has(CACHE);
    if (!exists && !this.scheduleCleanup) return;
    const listed = await this.lookup();
    if (listed === null) return;
    if (!exists && !listed.some((notice) => passing(notice))) return;
    const cache = await this.storage.open(CACHE);
    const pending = await cache.keys();
    const now = Date.now();
    const displayed = new Set<string>();
    await Promise.all(
      listed.map(async (notification) => {
        const entry = notificationStamp(notification);
        if (entry === null) return;
        this.releaseIssued(notification.tag, entry.instance);
        const key = this.key(entry.instance);
        displayed.add(key);
        const marker = await cache.match(key);
        if (
          passing(notification) &&
          (marker === undefined || Number(marker.headers.get("x-rime-keep-until")) <= now)
        ) {
          // Its mark is gone because Rime did not run for a while. Waiting again would keep it until an app stays
          // open that long, so an old notice closes at the first chance.
          const due = entry.shownAt + MINIMUM_AGE_MS;
          if (now < due) await this.reserve(entry.instance, due);
          else if (!deferJobs || !JOB_TAG.test(notification.tag))
            await this.collectInstance(notification, entry.instance);
          return;
        }
        if (marker === undefined) return;
        const due = Math.max(
          entry.shownAt + MINIMUM_AGE_MS,
          Number(marker.headers.get("x-rime-close-after")),
        );
        if (now < due) this.schedule(due);
        else if (!deferJobs || !JOB_TAG.test(notification.tag))
          await this.collectInstance(notification, entry.instance);
      }),
    );
    await Promise.all(
      pending.map(async ({ url }) => {
        if (displayed.has(url)) return;
        const marker = await cache.match(url);
        const expires = Number(marker?.headers.get("x-rime-keep-until"));
        if (expires <= now) await cache.delete(url);
        else if (url.startsWith(this.revocationPrefix())) {
          if (!deferJobs) await this.collectRevocation(cache, url, listed);
        } else if (!url.startsWith(this.jobKey(""))) {
          const due = expires - KEEP_UNDISPLAYED_MS + MINIMUM_AGE_MS;
          if (due > now) this.schedule(due);
        }
      }),
    );
  }

  private async collectRevocation(cache: CleanupCache, url: string, listed: readonly Displayed[]) {
    const [account, cutoff] = url.slice(this.revocationPrefix().length).split("/");
    const through = Number(cutoff);
    if (account !== undefined && Number.isFinite(through))
      await this.closeAccountNotices(decodeURIComponent(account), through, listed, false);
    await cache.delete(url);
  }

  /** Whether this version has already told the user that opening Rime ends the update. */
  async toldNewVersion(): Promise<boolean> {
    const mark = await (await this.storage.open(CACHE)).match(this.toldKey());
    return Number(mark?.headers.get("x-rime-keep-until")) > Date.now();
  }

  async markNewVersionTold(): Promise<void> {
    const cache = await this.storage.open(CACHE);
    const headers = { "x-rime-keep-until": String(Date.now() + KEEP_TOLD_MS) };
    await cache.put(this.toldKey(), new Response(null, { headers }));
  }

  private toldKey(): string {
    return `${this.jobKey("")}told/${currentSyncRules().rules_id}`;
  }

  private revocationPrefix(): string {
    return `${this.jobKey("")}revoked/`;
  }

  private async lookup(tag?: string): Promise<readonly Displayed[] | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        resolve(null);
      }, 250);
    });
    try {
      return await Promise.race([this.current(tag), limit]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async reserve(instance: string, closeAfter?: number): Promise<void> {
    const cache = await this.storage.open(CACHE);
    const now = Date.now();
    const expires = String(now + KEEP_UNDISPLAYED_MS);
    await cache.put(
      this.key(instance),
      new Response(null, {
        headers: {
          "x-rime-keep-until": expires,
          ...(closeAfter === undefined ? {} : { "x-rime-close-after": String(closeAfter) }),
        },
      }),
    );
    this.schedule(now + MINIMUM_AGE_MS);
  }

  private schedule(at: number): void {
    if (!this.scheduleCleanup || (this.sweep !== undefined && this.sweep.at <= at)) return;
    clearTimeout(this.sweep?.timer);
    const timer = setTimeout(
      () => {
        this.sweep = undefined;
        void this.collect(true).catch(() => {});
      },
      Math.max(0, at - Date.now()),
    );
    this.sweep = { at, timer };
  }

  private key(instance: string): string {
    return `${this.origin}/.rime-notification-cleanup/${encodeURIComponent(instance)}`;
  }

  private jobKey(tag: string): string {
    return `${this.origin}/.rime-notification-cleanup/job/${encodeURIComponent(tag)}`;
  }
  private pendingKey(tag: string, instance: string): string {
    return `${this.jobKey(tag)}/pending/${encodeURIComponent(instance)}`;
  }
}
