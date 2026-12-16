import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { Connection } from "../../lib/storage/connection.ts";
import { localProbeVariant } from "../../lib/worker/notification-probe.ts";
import { STORES } from "../../lib/storage/schema.ts";
import { diagnosticsDatabase, freshFactory, rawPut } from "../../lib/storage/test-support.ts";

const page = vi.hoisted(() => ({
  url: new URL("https://rime.example/diagnostics?tap=1"),
  state: { preserved: true },
}));
const replaceState = vi.hoisted(() => vi.fn<(url: string, state: typeof page.state) => void>());
const { app, request, withRequestTimeout } = vi.hoisted(() => {
  const send = vi.fn<(method: string, path: string, body?: unknown) => Promise<unknown>>();
  const timed = vi.fn<() => { request: typeof send }>(() => ({ request: send }));
  const state: { account?: { api: { withRequestTimeout: typeof timed } } } = {};
  return { app: state, request: send, withRequestTimeout: timed };
});
vi.mock("$app/state", () => ({ page }));
vi.mock("$app/navigation", () => ({ replaceState }));
vi.mock("$app/paths", () => ({ resolve: (url: string) => url }));
vi.mock("../../lib/ui/app.svelte.ts", () => ({ app }));

const showNotification = vi.fn<(title: string, options?: NotificationOptions) => Promise<void>>(
  () => Promise.resolve(),
);

beforeEach(() => {
  showNotification.mockClear();
  request.mockReset();
  replaceState.mockClear();
  page.url = new URL("https://rime.example/diagnostics?tap=1");
  delete app.account;
  vi.stubGlobal("indexedDB", freshFactory());
  vi.stubGlobal("Notification", { permission: "granted" });
  const worker = Object.assign(new EventTarget(), {
    controller: null,
    getRegistrations: () => Promise.resolve([]),
    getRegistration: () => Promise.resolve({ active: {}, showNotification }),
  });
  vi.stubGlobal("navigator", { serviceWorker: worker });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("the default diagnostics page ignores the probe query and has no probe controls", async () => {
  const { default: Diagnostics } = await import("./+page.svelte");
  render(Diagnostics);
  await screen.findByText(/registrations 0/u);
  expect(screen.queryByRole("button", { name: "試験通知を出す" })).toBeNull();
  expect(screen.queryByRole("button", { name: /試験通知を送る/u })).toBeNull();
  expect(screen.queryByText("試験通知から開きました。")).toBeNull();
  expect(showNotification).not.toHaveBeenCalled();
});

test("the probe build shows the landing marker and posts the fixed test notification", async () => {
  vi.stubGlobal("RIME_NOTIFICATION_PROBE", true);
  const { default: Diagnostics } = await import("./+page.svelte");
  render(Diagnostics);
  const button = await screen.findByRole("button", { name: "試験通知を出す" });
  expect(screen.getByText("試験通知から開きました。")).toBeTruthy();
  await fireEvent.click(button);
  expect(showNotification).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/^Rime 試験通知 \/ v0 \/ [0-9a-f-]+$/u),
  );
  await waitFor(() => {
    expect(screen.getByText(/probe-shown/u)).toBeTruthy();
  });
});

test.each(["v6", "v7"])(
  "clears %s landing parameters after recording, so reload does not duplicate it",
  async (variant) => {
    vi.stubGlobal("RIME_NOTIFICATION_PROBE", true);
    const id = "b5529ad7-c06f-46c8-8db4-3f4779c1321c";
    const clean = new URL("https://rime.example/diagnostics?tap=1&other=1#kept");
    page.url = new URL(clean);
    page.url.searchParams.set("variant", variant);
    page.url.searchParams.set("probe", id);
    const { default: Diagnostics } = await import("./+page.svelte");
    render(Diagnostics);
    const line = new RegExp(`${id} probe-landed variant=${variant.toUpperCase()}`, "u");
    await screen.findByText(line);
    expect(replaceState).toHaveBeenCalledExactlyOnceWith(
      clean.pathname + clean.search + clean.hash,
      page.state,
    );

    cleanup();
    page.url = clean;
    render(Diagnostics);
    const log = await screen.findByText(line);
    expect(log.textContent?.match(/probe-landed/gu)).toEqual(["probe-landed"]);
    expect(replaceState).toHaveBeenCalledTimes(1);
  },
);

test("schedules the selected variant and delay, shows its ID, and cancels it", async () => {
  vi.stubGlobal("RIME_NOTIFICATION_PROBE", true);
  app.account = { api: { withRequestTimeout } };
  const reservation = {
    reservation_id: "b5529ad7-c06f-46c8-8db4-3f4779c1321c",
    variant: "v7",
    reserved_at: 1_790_000_000,
    send_at: 1_790_000_300,
    expires_at: 1_790_000_600,
  };
  request.mockResolvedValue({}).mockResolvedValueOnce({}).mockResolvedValueOnce(reservation);
  const { default: Diagnostics } = await import("./+page.svelte");
  render(Diagnostics);
  const schedule = await screen.findByRole<HTMLButtonElement>("button", {
    name: /分後に試験通知を送る/u,
  });
  await waitFor(() => {
    expect(schedule.disabled).toBe(false);
  });
  await fireEvent.change(screen.getByLabelText("変種"), { target: { value: "v7" } });
  await fireEvent.change(screen.getByLabelText("送信までの時間"), { target: { value: "5" } });
  await fireEvent.click(schedule);
  expect(request).toHaveBeenCalledWith("PUT", "/v1/devices/self/push/probe", {
    variant: "v7",
    delay_minutes: 5,
  });
  await screen.findByText(/予約中 V7/u);
  await screen.findByText(/probe-reserved variant=V7/u);
  const cancel = screen.getByRole<HTMLButtonElement>("button", { name: "予約を取り消す" });
  await waitFor(() => {
    expect(cancel.disabled).toBe(false);
  });
  await fireEvent.click(cancel);
  expect(request).toHaveBeenCalledWith("DELETE", "/v1/devices/self/push/probe");
  await screen.findByText("予約を取り消しました。");
});

test.each([
  ["f2", "F2（1 秒）"],
  ["f2_5", "F2（5 秒）"],
  ["f2_10", "F2（10 秒）"],
] as const)("remembers %s only for the V3 push with its reservation ID", async (variant, label) => {
  vi.stubGlobal("RIME_NOTIFICATION_PROBE", true);
  app.account = { api: { withRequestTimeout } };
  const reservation = {
    reservation_id: crypto.randomUUID(),
    variant: "v3",
    reserved_at: 1_790_000_000,
    send_at: 1_790_000_060,
    expires_at: 1_790_000_360,
  } as const;
  request.mockResolvedValueOnce({}).mockResolvedValue(reservation);
  const { default: Diagnostics } = await import("./+page.svelte");
  render(Diagnostics);
  const schedule = await screen.findByRole<HTMLButtonElement>("button", {
    name: /分後に試験通知を送る/u,
  });
  await fireEvent.change(screen.getByLabelText("変種"), { target: { value: variant } });
  expect(schedule.disabled).toBe(true);
  await fireEvent.change(screen.getByLabelText("送信までの時間"), { target: { value: "1" } });
  await fireEvent.click(schedule);
  expect(request).toHaveBeenCalledWith("PUT", "/v1/devices/self/push/probe", {
    variant: "v3",
    delay_minutes: 1,
  });
  await screen.findByText(new RegExp(`予約中 ${label}`, "u"));
  const workerDb = new Connection();
  try {
    expect(await localProbeVariant(workerDb, reservation)).toBe(variant);
    expect(await localProbeVariant(workerDb, { ...reservation, variant: "v0" })).toBe("v0");
    expect(
      await localProbeVariant(workerDb, { ...reservation, reservation_id: crypto.randomUUID() }),
    ).toBe("v3");
  } finally {
    workerDb.close();
  }
});

test("shows the ring write failure count in the copied diagnostic record", async () => {
  const db = new Connection();
  try {
    await rawPut(diagnosticsDatabase(db), STORES.workerDiagnostics, "write-failures", 3);
    const { default: Diagnostics } = await import("./+page.svelte");
    render(Diagnostics);
    const record = await screen.findByLabelText("サービスワーカーの記録");
    // B1: the SW lines are shown first; the count follows once the ring is read.
    await vi.waitFor(() => {
      expect(record.textContent).toContain("診断の書き込み失敗 3 件");
    });
  } finally {
    db.close();
  }
});
