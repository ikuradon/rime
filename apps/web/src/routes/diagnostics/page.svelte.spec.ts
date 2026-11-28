import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { freshFactory } from "../../lib/storage/test-support.ts";

const page = vi.hoisted(() => ({ url: new URL("https://rime.example/diagnostics?tap=1") }));
vi.mock("$app/state", () => ({ page }));

const showNotification = vi.fn<(title: string, options: NotificationOptions) => Promise<void>>(() =>
  Promise.resolve(),
);

beforeEach(() => {
  showNotification.mockClear();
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
    "Rime 通知テスト",
    expect.objectContaining({
      tag: "rime-diagnostics-probe",
      data: { url: "/diagnostics?tap=1" },
    }),
  );
  await waitFor(() => {
    expect(screen.getByText(/probe-shown/u)).toBeTruthy();
  });
});
