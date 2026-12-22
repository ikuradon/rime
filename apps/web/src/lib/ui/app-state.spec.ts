import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { recordAppState } from "./app-state.ts";

const endpoint = "https://push.example.com/subscription-1";
const getSubscription = vi.fn<() => Promise<object>>(() => Promise.resolve({ endpoint }));
const localAcknowledged = vi.fn<(event: string, fields?: object) => Promise<boolean>>(() =>
  Promise.resolve(true),
);
const stored = new Map<string, string>();
const notification = { permission: "default" };

beforeEach(() => {
  stored.clear();
  vi.clearAllMocks();
  vi.stubGlobal("Notification", notification);
  vi.stubGlobal("navigator", {
    serviceWorker: { getRegistration: () => Promise.resolve({ pushManager: { getSubscription } }) },
  });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
});
afterEach(() => vi.unstubAllGlobals());

it("records a change of permission or subscription once, without the endpoint, and asks only when granted", async () => {
  notification.permission = "default";
  await recordAppState({ localAcknowledged });
  expect(getSubscription).not.toHaveBeenCalled();
  expect(localAcknowledged.mock.lastCall?.[0]).toBe("app-state");
  expect(localAcknowledged.mock.lastCall?.[1]).not.toHaveProperty("subscription");

  notification.permission = "granted";
  await recordAppState({ localAcknowledged });
  await recordAppState({ localAcknowledged });
  expect(localAcknowledged).toHaveBeenCalledTimes(2);
  expect(localAcknowledged.mock.lastCall?.[1]).toMatchObject({
    permission: "granted",
    subscription: "present",
  });
  expect(JSON.stringify(localAcknowledged.mock.calls)).not.toContain("example.com");
});
