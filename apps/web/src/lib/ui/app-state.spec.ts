import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordAppState } from "./app-state.ts";

const endpoint = "https://push.example.com/subscription-1";
const getSubscription = vi.fn(async () => ({ endpoint }));
const localAcknowledged = vi.fn(async (_event: string, _fields?: object) => true);
const stored = new Map<string, string>();
const notification = { permission: "default" };

beforeEach(() => {
  stored.clear();
  vi.clearAllMocks();
  vi.stubGlobal("Notification", notification);
  vi.stubGlobal("navigator", {
    serviceWorker: { getRegistration: async () => ({ pushManager: { getSubscription } }) },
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
  expect(localAcknowledged.mock.lastCall).toEqual([
    "app-state",
    expect.not.objectContaining({ subscription: expect.anything() }),
  ]);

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
