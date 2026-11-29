import type { PushProbeVariant } from "@rime/api-types";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { declarativeProbePayload, parseProbe, runProbe } from "./notification-probe.ts";
import type { Diagnostic } from "./diagnostics.ts";

const reservation_id = "b5529ad7-c06f-46c8-8db4-3f4779c1321c";
const origin = "https://rime.example";
const tag = `rime-probe:${reservation_id}`;

function setup() {
  const close = vi.fn<() => void>();
  const showNotification = vi.fn<(title: string, options?: NotificationOptions) => Promise<void>>(
    () => Promise.resolve(),
  );
  const getNotifications = () =>
    Promise.resolve([{ title: showNotification.mock.calls[0]?.[0] ?? "", close }]);
  const trace = vi.fn<(event: Diagnostic["event"], count?: number) => void>();
  const run = (variant: PushProbeVariant) =>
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
  return { close, run, showNotification, trace };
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

it("ignores unlisted variants, malformed IDs and unapproved declarative destinations", () => {
  const type = "notification_probe";
  expect(parseProbe({ type, reservation_id, variant: "v9" })).toBeNull();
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
