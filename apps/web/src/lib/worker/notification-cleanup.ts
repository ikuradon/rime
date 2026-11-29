// oxlint-disable eslint/max-lines -- scoped reservations and cleanup share a single Cache
import { noticeNavigation, type NoticeSpec } from "./notice.ts";

export const CLEANUP_NOTIFICATIONS = "rime.cleanup-notifications";
const CACHE = "rime-notification-cleanup";
const KEEP_UNDISPLAYED_MS = 120_000;
const KEEP_JOB_SNAPSHOT_MS = 48 * 60 * 60 * 1000;
// WebKit の本番の最短表示時間は 30 秒。表示要求とブラウザ内部の作成時刻の差も見込む。
const MINIMUM_AGE_MS = 31_000;
const JOB_TAG = /^(rime-job:[0-9a-f]{64}:[0-9a-f]{64})(?::temporary)?$/u;

interface JobInstances {
  visible: string[];
  pending?: string;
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
    fence:
      "approvalFence" in data && typeof data.approvalFence === "number"
        ? data.approvalFence
        : undefined,
    automatic: "automatic" in data && data.automatic === true,
    approvalReplacement: "approvalReplacement" in data && data.approvalReplacement === true,
  };
}

/** 片付ける通知の個体を記録する。次の push や画面の表示で、十分古い個体だけを閉じる。 */
export class NotificationCleanup {
  private sweep: { at: number; timer: ReturnType<typeof setTimeout> } | undefined;
  private readonly jobWrites = new Map<string, Promise<unknown>>();

  constructor(
    private readonly registration: Registration,
    private readonly storage: CleanupStorage,
    private readonly origin: string,
    private readonly scheduleCleanup = false,
    private readonly traceClose?: (instance: string, tag: string) => void,
    private readonly slotAvailable?: (tag: string) => Promise<void>,
  ) {}

  show = (notice: NoticeSpec, instance: string = crypto.randomUUID()): Promise<void> => {
    const { title, options } = notice;
    const data: unknown = options.data;
    const display = {
      ...options,
      navigate: noticeNavigation(notice, this.origin),
      data: {
        ...(typeof data === "object" && data !== null ? data : {}),
        instance,
        shownAt: Date.now(),
      },
    };
    return this.registration.showNotification(title, display);
  };

  current(tag?: string): Promise<readonly Displayed[]> {
    return this.registration.getNotifications(tag === undefined ? undefined : { tag });
  }

  observeJob(tag: string, shown: readonly Displayed[]): Promise<boolean> {
    return this.updateJob(tag, (old) => {
      const visible = shown.map((notice) => notificationStamp(notice)?.instance ?? "");
      const pending = old?.pending;
      return pending !== undefined && !visible.includes(pending)
        ? { visible, pending }
        : { visible };
    }).then((entry) => entry?.pending === undefined);
  }

  async knownJobInstances(tag: string): Promise<string[] | undefined> {
    const cache = await this.storage.open(CACHE);
    return (await this.readJob(cache, tag))?.visible;
  }

  async beginJobDisplay(tag: string, instance: string): Promise<boolean> {
    const saved = await this.updateJob(tag, (old) =>
      old === undefined || old.pending !== undefined || old.visible.length >= 2
        ? undefined
        : { ...old, pending: instance },
    );
    return saved?.pending === instance;
  }

  async finishJobDisplay(tag: string, instance: string, shown: boolean): Promise<void> {
    await this.updateJob(tag, (old) =>
      old?.pending === instance
        ? { visible: shown ? [...old.visible, instance] : old.visible }
        : undefined,
    );
  }

  private async readJob(cache: CleanupCache, tag: string): Promise<JobInstances | undefined> {
    const marker = await cache.match(this.jobKey(tag));
    if (marker === undefined) return undefined;
    const data: unknown = await marker.json();
    if (this.isInstances(data)) return { visible: data };
    if (
      data !== null &&
      typeof data === "object" &&
      "visible" in data &&
      this.isInstances(data.visible)
    ) {
      const pending = "pending" in data ? data.pending : undefined;
      if (pending === undefined) return { visible: data.visible };
      if (typeof pending === "string") return { visible: data.visible, pending };
    }
    throw new Error("Invalid job notification snapshot");
  }

  private isInstances(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((entry) => typeof entry === "string");
  }

  private updateJob(
    tag: string,
    change: (old: JobInstances | undefined) => JobInstances | undefined,
  ) {
    const operation = (this.jobWrites.get(tag) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        const cache = await this.storage.open(CACHE);
        const snapshot = change(await this.readJob(cache, tag));
        if (snapshot !== undefined) {
          await cache.put(
            this.jobKey(tag),
            new Response(JSON.stringify(snapshot), {
              headers: { "x-rime-keep-until": String(Date.now() + KEEP_JOB_SNAPSHOT_MS) },
            }),
          );
        }
        return snapshot;
      })
      .finally(() => {
        if (this.jobWrites.get(tag) === operation) this.jobWrites.delete(tag);
      });
    this.jobWrites.set(tag, operation);
    return operation;
  }

  async closeAccount(account: string): Promise<void> {
    const displayed = await this.registration.getNotifications();
    await Promise.all(
      displayed
        .filter(({ tag }) => tag.startsWith(`rime-job:${account}:`))
        .map((notification) => this.dismiss(notification)),
    );
  }

  close = async (tag: string, instance: string): Promise<void> => {
    const notifications = await this.registration.getNotifications({ tag });
    const target = notifications.find(
      (notification) => notificationStamp(notification)?.instance === instance,
    );
    if (target === undefined) {
      // 確認通知の表示が進行中でも、push の存続中にこの個体を予約しておく。
      await this.reserve(instance);
    } else {
      await this.dismiss(target);
    }
  };

  async dismiss(notification: Displayed, resume = true): Promise<void> {
    const entry = notificationStamp(notification);
    if (entry === null) {
      // 更新前の通知は後で照合できないので、このオブジェクトだけを閉じる。
      notification.close();
      return;
    }
    await this.reserve(entry.instance);
    if (Date.now() - entry.shownAt >= MINIMUM_AGE_MS) {
      await this.closeObserved(notification, entry.instance, resume);
    }
  }

  async collect(): Promise<void> {
    if (!(await this.storage.has(CACHE))) return;
    const cache = await this.storage.open(CACHE);
    const pending = await cache.keys();
    const displayed = new Map<
      string,
      { notification: Displayed; shownAt: number; instance: string }
    >();
    const listed =
      this.slotAvailable === undefined
        ? await this.registration.getNotifications()
        : await this.lookup();
    if (listed === null) return;
    for (const notification of listed) {
      const entry = notificationStamp(notification);
      if (entry !== null)
        displayed.set(this.key(entry.instance), {
          notification,
          shownAt: entry.shownAt,
          instance: entry.instance,
        });
    }
    const now = Date.now();
    await Promise.all(
      pending.map(async ({ url }) => {
        const entry = displayed.get(url);
        if (entry !== undefined) {
          const due = entry.shownAt + MINIMUM_AGE_MS;
          if (now >= due) {
            await this.closeObserved(entry.notification, entry.instance);
          } else this.schedule(due);
          return;
        }
        const marker = await cache.match(url);
        const expires = Number(marker?.headers.get("x-rime-keep-until"));
        if (expires <= now) await cache.delete(url);
        else if (!url.startsWith(this.jobKey(""))) {
          const due = expires - KEEP_UNDISPLAYED_MS + MINIMUM_AGE_MS;
          if (due > now) this.schedule(due);
        }
      }),
    );
  }

  private async closeObserved(
    notification: Displayed,
    instance: string,
    resume = true,
  ): Promise<void> {
    notification.close();
    this.traceClose?.(instance, notification.tag);
    const tag = JOB_TAG.exec(notification.tag)?.[1];
    if (tag === undefined || this.slotAvailable === undefined) return;
    const shown = await this.lookup(notification.tag);
    if (shown === null || shown.some((notice) => notificationStamp(notice)?.instance === instance))
      return;
    const saved = await this.updateJob(tag, (old) => {
      if (old === undefined) return old;
      const visible = old.visible.filter((id) => id !== instance);
      if (old.pending === instance) return { visible };
      return visible.length === old.visible.length ? undefined : { ...old, visible };
    });
    if (saved !== undefined && resume) await this.slotAvailable(tag);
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

  async reserve(instance: string): Promise<void> {
    const cache = await this.storage.open(CACHE);
    const now = Date.now();
    const expires = String(now + KEEP_UNDISPLAYED_MS);
    await cache.put(
      this.key(instance),
      new Response(null, { headers: { "x-rime-keep-until": expires } }),
    );
    this.schedule(now + MINIMUM_AGE_MS);
  }

  private schedule(at: number): void {
    if (!this.scheduleCleanup || (this.sweep !== undefined && this.sweep.at <= at)) return;
    clearTimeout(this.sweep?.timer);
    const timer = setTimeout(
      () => {
        this.sweep = undefined;
        void this.collect().catch(() => {});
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
}
