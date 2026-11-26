import { expect, it, vi } from "vite-plus/test";
import { subscribePush, syncPushOnStartup, unsubscribePush } from "./index.ts";
import type { PushDependencies } from "./index.ts";

const path = "/v1/devices/self/push";
const publicKey = new Uint8Array(65).fill(42);
publicKey[0] = 4;
const info = {
  vapid_public_key: btoa(String.fromCodePoint(...publicKey))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, ""),
};
const payload = {
  endpoint: "https://web.push.apple.com/capability",
  keys: { p256dh: "test-public", auth: "test-auth" },
};

function subscription(key = publicKey) {
  return {
    options: { applicationServerKey: key.buffer, userVisibleOnly: true },
    toJSON: () => ({ ...payload, expirationTime: null }),
    unsubscribe: vi.fn<() => Promise<boolean>>().mockResolvedValue(true),
  };
}

function fixture(permission: NotificationPermission) {
  return {
    pushManager: {
      getSubscription: vi
        .fn<PushDependencies["pushManager"]["getSubscription"]>()
        .mockResolvedValue(null),
      subscribe: vi
        .fn<PushDependencies["pushManager"]["subscribe"]>()
        .mockResolvedValue(subscription()),
    },
    notification: {
      permission,
      requestPermission: vi
        .fn<() => Promise<NotificationPermission>>()
        .mockResolvedValue("granted"),
    },
    request: vi.fn<PushDependencies["request"]>().mockImplementation(() => Promise.resolve()),
  } satisfies PushDependencies;
}

it("asks permission only from the explicit subscribe flow and sends a signed PUT", async () => {
  const deps = fixture("default");
  await expect(syncPushOnStartup(info, deps)).resolves.toBe("default");
  expect(deps.notification.requestPermission).not.toHaveBeenCalled();
  expect(deps.request).not.toHaveBeenCalled();

  await expect(subscribePush(info, deps)).resolves.toBe("granted");
  expect(deps.pushManager.subscribe).toHaveBeenCalledWith({
    userVisibleOnly: true,
    applicationServerKey: publicKey,
  });
  expect(deps.request).toHaveBeenCalledWith({
    method: "PUT",
    path,
    body: { subscription: payload },
  });
});

it("re-registers the current subscription at every startup", async () => {
  const deps = fixture("granted");
  deps.pushManager.getSubscription.mockResolvedValue(subscription());
  await syncPushOnStartup(info, deps);
  await syncPushOnStartup(info, deps);
  expect(deps.pushManager.getSubscription).toHaveBeenCalledTimes(2);
  expect(deps.pushManager.subscribe).not.toHaveBeenCalled();
  expect(deps.request).toHaveBeenCalledTimes(2);
  expect(deps.request).toHaveBeenLastCalledWith({
    method: "PUT",
    path,
    body: { subscription: payload },
  });
});

it("replaces a subscription bound to a previous VAPID key", async () => {
  const deps = fixture("granted");
  const old = subscription(new Uint8Array(65));
  deps.pushManager.getSubscription.mockResolvedValue(old);
  await syncPushOnStartup(info, deps);
  expect(old.unsubscribe).toHaveBeenCalledBefore(deps.pushManager.subscribe);
  expect(deps.pushManager.subscribe).toHaveBeenCalledBefore(deps.request);
});

it("leaves a denied subscription alone and sends DELETE before unsubscribing", async () => {
  const deps = fixture("denied");
  const current = subscription();
  deps.pushManager.getSubscription.mockResolvedValue(current);
  await expect(syncPushOnStartup(info, deps)).resolves.toBe("denied");
  expect(deps.pushManager.getSubscription).not.toHaveBeenCalled();
  deps.request.mockRejectedValueOnce(new Error("offline"));
  await expect(unsubscribePush(deps)).rejects.toThrow("offline");
  expect(current.unsubscribe).not.toHaveBeenCalled();
  await unsubscribePush(deps);
  expect(deps.request).toHaveBeenLastCalledWith({ method: "DELETE", path });
  expect(deps.request).toHaveBeenCalledBefore(current.unsubscribe);
});
