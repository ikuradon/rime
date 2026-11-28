import type { NoticeSpec } from "./notice.ts";

export const CLEANUP_NOTIFICATIONS = "rime.cleanup-notifications";
const CACHE = "rime-notification-cleanup";
const KEEP_UNDISPLAYED_MS = 120_000;
const KEEP_JOB_SNAPSHOT_MS = 48 * 60 * 60 * 1000;
// WebKit の本番の最短表示時間は 30 秒。表示要求とブラウザ内部の作成時刻の差も見込む。
const MINIMUM_AGE_MS = 31_000;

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
  };
}

/** 片付ける通知の個体を記録する。次の push や画面の表示で、十分古い個体だけを閉じる。 */
export class NotificationCleanup {
  private sweep: { at: number; timer: ReturnType<typeof setTimeout> } | undefined;
  private readonly jobInstances = new Map<string, string[]>();

  constructor(
    private readonly registration: Registration,
    private readonly storage: CleanupStorage,
    private readonly origin: string,
    private readonly scheduleCleanup = false,
    private readonly traceClose?: (instance: string, tag: string) => void,
  ) {}

  show = (
    { title, options }: NoticeSpec,
    instance: string = crypto.randomUUID(),
  ): Promise<void> => {
    const data: unknown = options.data;
    return this.registration.showNotification(title, {
      ...options,
      data: {
        ...(typeof data === "object" && data !== null ? data : {}),
        instance,
        shownAt: Date.now(),
      },
    });
  };

  current(tag?: string): Promise<readonly Displayed[]> {
    return this.registration.getNotifications(tag === undefined ? undefined : { tag });
  }

  observeJob(tag: string, shown: readonly Displayed[]): void {
    this.jobInstances.set(
      tag,
      shown.map((notice) => notificationStamp(notice)?.instance ?? ""),
    );
  }

  async knownJobInstances(tag: string): Promise<string[]> {
    const observed = this.jobInstances.get(tag);
    if (observed !== undefined) return observed;
    const cache = await this.storage.open(CACHE);
    const marker = await cache.match(this.jobKey(tag));
    if (marker === undefined) return [];
    const data: unknown = await marker.json();
    if (Array.isArray(data) && data.every((entry): entry is string => typeof entry === "string"))
      return data;
    throw new Error("Invalid job notification snapshot");
  }

  async recordJobInstances(tag: string, instances: string[]): Promise<void> {
    // Keep the last known count in this worker even if the cache is momentarily unavailable.
    this.jobInstances.set(tag, instances);
    const cache = await this.storage.open(CACHE);
    await cache.put(
      this.jobKey(tag),
      new Response(JSON.stringify(instances), {
        headers: { "x-rime-keep-until": String(Date.now() + KEEP_JOB_SNAPSHOT_MS) },
      }),
    );
    if (this.jobInstances.get(tag) === instances) this.jobInstances.delete(tag);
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

  async dismiss(notification: Displayed): Promise<void> {
    const entry = notificationStamp(notification);
    if (entry === null) {
      // 更新前の通知は後で照合できないので、このオブジェクトだけを閉じる。
      notification.close();
      return;
    }
    await this.reserve(entry.instance);
    if (Date.now() - entry.shownAt >= MINIMUM_AGE_MS) {
      notification.close();
      this.traceClose?.(entry.instance, notification.tag);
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
    for (const notification of await this.registration.getNotifications()) {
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
            entry.notification.close();
            this.traceClose?.(entry.instance, entry.notification.tag);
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
