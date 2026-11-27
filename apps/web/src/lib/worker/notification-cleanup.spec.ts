import { afterEach, expect, it, vi } from "vite-plus/test";
import { NotificationCleanup } from "./notification-cleanup.ts";
import { jobNotice } from "./notice.ts";

const spec = jobNotice("a".repeat(64), "b".repeat(64), 2000, false);
const tag = spec.options.tag ?? "";

function fixture() {
  let current: Pick<Notification, "data" | "tag" | "close"> | undefined;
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
  const registration = {
    getNotifications: (filter?: GetNotificationOptions) =>
      Promise.resolve(
        current !== undefined && (!filter || filter.tag === current.tag) ? [current] : [],
      ),
    showNotification: (_title: string, options?: NotificationOptions) => {
      const data: unknown = options?.data;
      const notification = {
        tag: options?.tag ?? "",
        data,
        close: () => {
          closed.push(data);
          if (current === notification) current = undefined;
        },
      };
      current = notification;
      return Promise.resolve();
    },
  };
  const make = () =>
    new NotificationCleanup(
      registration,
      {
        has: () => Promise.resolve(journal.size > 0),
        open: () => Promise.resolve(cache),
      },
      "https://rime.example",
    );
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  return { make, closed, journal, current: () => current };
}

afterEach(() => {
  vi.useRealTimers();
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
