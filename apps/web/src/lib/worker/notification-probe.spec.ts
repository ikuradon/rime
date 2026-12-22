import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  declarativeProbePayload,
  parseProbe,
  probeFromTitle,
  runProbe,
} from "./notification-probe.ts";
import { NOTICE_SHARED_JOB } from "./notice.ts";
import type { Diagnostic } from "./diagnostics.ts";
import type { DiagnosticProbeVariant } from "../storage/index.ts";

const reservation_id = "b5529ad7-c06f-46c8-8db4-3f4779c1321c";
const origin = "https://rime.example";
const tag = `rime-probe:${reservation_id}`;

function setup() {
  const close = vi.fn<() => void>();
  const showNotification = vi.fn<(title: string, options?: NotificationOptions) => Promise<void>>(
    () => Promise.resolve(),
  );
  const getNotifications = vi.fn<
    (filter?: GetNotificationOptions) => Promise<Pick<Notification, "title" | "close">[]>
  >(() => Promise.resolve([{ title: showNotification.mock.calls[0]?.[0] ?? "", close }]));
  const trace = vi.fn<(event: Diagnostic["event"], count?: number) => void>();
  const run = (variant: DiagnosticProbeVariant) =>
    runProbe(
      { showNotification, getNotifications },
      {
        type: "notification_probe",
        reservation_id,
        variant,
      },
      origin,
      trace,
    );
  return { close, getNotifications, run, showNotification, trace };
}

afterEach(() => {
  vi.useRealTimers();
});

it.each([
  ["v0", [[]]],
  ["v1", [[{ requireInteraction: true }]]],
  ["v2", [[{ tag }], [{ tag }]]],
  ["v3", [[], [{ tag }]]],
  ["v6", [[{ navigate: `${origin}/diagnostics?tap=1&variant=v6&probe=${reservation_id}` }]]],
  ["v7", [[{ navigate: `${origin}/diagnostics?tap=1&variant=v7&probe=${reservation_id}` }]]],
] as const)("uses the specified notification options for %s", async (variant, expected) => {
  const { run, showNotification } = setup();
  await run(variant);
  expect(showNotification.mock.calls.map(([, ...options]) => options)).toEqual(expected);
});

it.each(["v4", "v8"] as const)("uses the shared approval option shape for %s", async (variant) => {
  vi.useFakeTimers();
  const { run, showNotification } = setup();
  await run(variant);
  expect(showNotification).toHaveBeenCalledExactlyOnceWith(
    `Rime 試験通知 / ${variant} / ${reservation_id}`,
    {
      body: "試験",
      tag,
      requireInteraction: true,
      renotify: false,
      data: {
        url: "/diagnostics?tap=1",
        approvalFence: 1,
        instance: reservation_id,
        shownAt: Date.now(),
      },
    },
  );
});

it("records closing between the two V3 display attempts", async () => {
  const { close, run, showNotification, trace } = setup();
  await run("v3");
  expect(close).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledAfter(showNotification);
  expect(trace.mock.calls).toEqual([
    ["probe-showing"],
    ["probe-shown"],
    ["probe-close"],
    ["probe-showing"],
    ["probe-shown"],
  ]);
});

it.each([
  ["v5_1", 1000],
  ["v5_3", 3000],
  ["v5_5", 5000],
] as const)("delays exactly %s before calling showNotification", async (variant, ms) => {
  vi.useFakeTimers();
  const { run, showNotification, trace } = setup();
  const done = run(variant);
  await vi.advanceTimersByTimeAsync(ms - 1);
  expect(showNotification).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await done;
  expect(showNotification).toHaveBeenCalledExactlyOnceWith(
    `Rime 試験通知 / ${variant} / ${reservation_id}`,
  );
  expect(trace.mock.calls).toEqual([["probe-showing"], ["probe-shown"]]);
});

it.each([
  ["f2", 1000, 1],
  ["f2_5", 5000, 0],
  ["f2_10", 10_000, 0],
] as const)(
  "runs %s without an approval display and counts each stage",
  async (variant, ms, count) => {
    vi.useFakeTimers();
    const { close, getNotifications, run, showNotification, trace } = setup();
    const title = `Rime 試験通知 / ${variant} / ${reservation_id}`;
    close.mockImplementation(() => {
      getNotifications.mockResolvedValue(Array.from({ length: count }, () => ({ title, close })));
    });
    const done = run(variant);
    await vi.advanceTimersByTimeAsync(ms - 1);
    const notificationTag = `rime-job:${"0".repeat(64)}:${reservation_id.replaceAll("-", "").padEnd(64, "0")}`;
    expect(showNotification).toHaveBeenCalledExactlyOnceWith(title, {
      body: NOTICE_SHARED_JOB,
      tag: notificationTag,
      requireInteraction: false,
      renotify: false,
    });
    expect(probeFromTitle(title)?.variant).toBe(variant);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(499);
    expect(trace).toHaveBeenLastCalledWith("probe-count-closed", count);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(showNotification).toHaveBeenCalledOnce();
    expect(getNotifications.mock.calls).toEqual(
      Array.from({ length: 4 }, () => [{ tag: notificationTag }]),
    );
    expect(trace.mock.calls).toEqual([
      ["probe-showing"],
      ["probe-shown"],
      ["probe-count-shown", 1],
      ["probe-close"],
      ["probe-count-closed", count],
      ["probe-count-end", count],
    ]);
  },
);

it("ignores unlisted variants, malformed IDs and unapproved declarative destinations", () => {
  const type = "notification_probe";
  expect(parseProbe({ type, reservation_id, variant: "v9" })).toBeNull();
  expect(parseProbe({ type, reservation_id, variant: "f2" })).toBeNull();
  expect(parseProbe({ type, reservation_id: "other", variant: "v0" })).toBeNull();
  expect(
    declarativeProbePayload(
      {
        web_push: 8030,
        mutable: true,
        notification: { title: `Rime 試験通知 / v7 / ${reservation_id}`, navigate: origin },
      },
      origin,
    ),
  ).toBeNull();
});
