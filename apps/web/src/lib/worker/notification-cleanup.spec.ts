import { afterEach, expect, it, vi } from "vite-plus/test";
import { NotificationCleanup } from "./notification-cleanup.ts";
import { jobNotice, updateNotice } from "./notice.ts";

const spec = jobNotice("a".repeat(64), "b".repeat(64), 2000, false);
const tag = spec.options.tag ?? "";

function fixture(closeByTag = false) {
  const displayed = new Map<string, Pick<Notification, "data" | "tag" | "close">>();
  const closed: unknown[] = [];
  const journal = new Map<string, Response>();
  const cache = {
    keys: () => Promise.resolve([...journal.keys()].map((url) => new Request(url))),
    match: (url: string) => Promise.resolve(journal.get(url)),
    put: (url: string, response: Response) => {
      journal.set(url, response);
      return Promise.resolve();
    },
    delete: (url: string) => Promise.resolve(journal.delete(url)),
  };
  const optionsShown: NotificationOptions[] = [];
  const registration = {
    getNotifications: vi.fn((filter?: GetNotificationOptions) =>
      Promise.resolve(
        [...displayed.values()].filter(
          (notification) => !filter || filter.tag === notification.tag,
        ),
      ),
    ),
    showNotification: (_title: string, options?: NotificationOptions) => {
      if (options !== undefined) optionsShown.push(options);
      const data: unknown = options?.data;
      const notification = {
        tag: options?.tag ?? "",
        data,
        close: () => {
          closed.push(data);
          if (closeByTag || displayed.get(notification.tag) === notification)
            displayed.delete(notification.tag);
        },
      };
      displayed.set(notification.tag, notification);
      return Promise.resolve();
    },
  };
  const make = (scheduleCleanup = false) =>
    new NotificationCleanup(
      registration,
      {
        has: () => Promise.resolve(journal.size > 0),
        open: () => Promise.resolve(cache),
      },
      "https://rime.example",
      scheduleCleanup,
    );
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  return { make, closed, journal, optionsShown, registration, current: () => displayed.get(tag) };
}

afterEach(() => {
  vi.useRealTimers();
});

it("uses a fragment for the legacy approval and the origin root for general notifications", async () => {
  const { make, optionsShown } = fixture();
  const account = "a".repeat(64);
  const job = "b".repeat(64);
  const worker = make();
  await worker.show(jobNotice(account, job, 2000, true));
  await worker.show(jobNotice(account, job, 2000, false));
  await worker.show(updateNotice());
  const params = `account=${account}&job=${job}&deadline=2000`;
  expect(optionsShown).toMatchObject([
    { navigate: `https://rime.example/#approve&${params}`, data: { url: `/confirm?${params}` } },
    { navigate: "https://rime.example/", data: { url: `/confirm?${params}` } },
    { navigate: "https://rime.example/", data: { url: "/" } },
  ]);
});

it("keeps the notification visible, then cleans the recorded instance on the next eligible event after a worker restart", async () => {
  const env = fixture();
  const worker = env.make();
  await worker.show(spec, "first");
  await worker.close(tag, "first");
  const restarted = env.make();
  vi.setSystemTime(31_000);
  await restarted.collect();
  expect(env.current()).toBeDefined();
  expect(env.closed).toEqual([]);
  vi.setSystemTime(32_000);
  await restarted.collect();
  expect(env.closed).toMatchObject([{ instance: "first" }]);
  expect(env.current()).toBeUndefined();
});

it("does not close a replacement with the same tag on redelivery or late cleanup", async () => {
  const env = fixture();
  const worker = env.make();
  await worker.show(spec, "old");
  await worker.close(tag, "old");
  vi.setSystemTime(31_000);
  await worker.show(spec, "redelivered");
  await worker.close(tag, "old");
  vi.setSystemTime(200_000);
  await worker.collect();
  expect(env.closed).toEqual([]);
  expect(env.current()?.data).toMatchObject({ instance: "redelivered" });
  expect(env.journal.size).toBe(0);
});

it("remembers an ask notice whose display is still pending when the job finishes", async () => {
  const env = fixture();
  const worker = env.make();
  await worker.close(tag, "late-ask");
  await worker.collect();
  vi.setSystemTime(2_000);
  await worker.show(spec, "late-ask");
  vi.setSystemTime(33_000);
  await worker.collect();
  expect(env.closed).toMatchObject([{ instance: "late-ask" }]);
});

it("close scopes cleanup to the individual and closeAccount scopes it to the account", async () => {
  const env = fixture();
  const worker = env.make();
  const account = "a".repeat(64);
  await worker.show(spec, "current");
  await worker.show(jobNotice(account, "c".repeat(64), 2000, false), "other-job");
  await worker.show(jobNotice("d".repeat(64), "b".repeat(64), 2000, false), "other-account");
  vi.setSystemTime(32_000);
  await worker.close(tag, "current");
  expect(env.closed).toMatchObject([{ instance: "current" }]);
  await worker.closeAccount(account);
  expect(env.closed).toMatchObject([{ instance: "current" }, { instance: "other-job" }]);
});

it.each([
  { enabled: false, count: 0, closed: [] },
  { enabled: true, count: 1, closed: [{ instance: "scheduled" }] },
])(
  "schedules the 31-second cleanup only when enabled ($enabled)",
  async ({ enabled, count, closed }) => {
    const env = fixture();
    const worker = env.make(enabled);
    await worker.show(spec, "scheduled");
    await worker.close(tag, "scheduled");
    expect(vi.getTimerCount()).toBe(count);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(env.closed).toMatchObject(closed);
  },
);

it("retries a scheduled sweep when an automatic-off push was displayed after reserving cleanup", async () => {
  const env = fixture();
  const worker = env.make(true);
  await worker.reserve("automatic-off");
  await vi.advanceTimersByTimeAsync(500);
  await worker.show(spec, "automatic-off");
  await vi.advanceTimersByTimeAsync(30_500);
  expect(env.current()?.data).toMatchObject({ instance: "automatic-off" });
  await vi.advanceTimersByTimeAsync(500);
  expect(env.closed).toMatchObject([{ instance: "automatic-off" }]);
  expect(env.current()).toBeUndefined();
});

it.each(["close", "dismiss", "closeAccount", "collect"] as const)(
  "%s preserves an approval replacing a listed instance in the same worker",
  async (route) => {
    const env = fixture(true);
    const worker = env.make();
    await worker.show(spec, "listed");
    await worker.reserve("listed");
    const [listed] = await worker.current(tag);
    if (listed === undefined) throw new Error("missing seeded notification");
    vi.setSystemTime(32_000);
    const approval = jobNotice("a".repeat(64), "b".repeat(64), 2000, true);
    const lookup = env.registration.getNotifications.getMockImplementation()!;
    let replacement: Promise<void> | undefined;
    env.registration.getNotifications.mockImplementationOnce((filter) => {
      const snapshot = lookup(filter);
      replacement = worker.show(approval, "approval");
      return snapshot;
    });
    switch (route) {
      case "close":
        await worker.close(tag, "listed");
        break;
      case "dismiss":
        await worker.show(approval, "approval");
        await worker.dismiss(listed);
        break;
      case "closeAccount":
        await worker.closeAccount("a".repeat(64));
        break;
      case "collect":
        await worker.collect();
        break;
    }
    await replacement;
    expect(env.current()?.data).toMatchObject({ instance: "approval" });
  },
);
