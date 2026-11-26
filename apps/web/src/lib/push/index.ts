import type { PutPushSubscription, ServerInfo } from "@rime/api-types";

const path = "/v1/devices/self/push";

/** A device-authenticated request. Rejects on HTTP or transport failure. */
export type PushRequest = (
  request:
    | { method: "PUT"; path: typeof path; body: PutPushSubscription }
    | { method: "DELETE"; path: typeof path },
) => Promise<void>;

type Subscription = Pick<PushSubscription, "options" | "toJSON" | "unsubscribe">;

export interface PushDependencies {
  pushManager: {
    getSubscription(): Promise<Subscription | null>;
    subscribe(options: PushSubscriptionOptionsInit): Promise<Subscription>;
  };
  notification: Pick<typeof Notification, "permission" | "requestPermission">;
  request: PushRequest;
}

type VapidInfo = Pick<ServerInfo, "vapid_public_key">;

/** Call at startup with fresh server discovery; refreshes the stored subscription. */
export async function syncPushOnStartup(
  info: VapidInfo,
  dependencies: PushDependencies,
): Promise<NotificationPermission> {
  const permission = dependencies.notification.permission;
  if (permission === "granted") {
    await register(info, dependencies);
  }
  return permission;
}

/** Call from an explicit user gesture to request permission and enable push. */
export async function subscribePush(
  info: VapidInfo,
  dependencies: PushDependencies,
): Promise<NotificationPermission> {
  const current = dependencies.notification.permission;
  const permission =
    current === "default" ? await dependencies.notification.requestPermission() : current;
  if (permission === "granted") {
    await register(info, dependencies);
  }
  return permission;
}

/** Removes the server registration, then releases the browser subscription. */
export async function unsubscribePush(
  dependencies: Pick<PushDependencies, "pushManager" | "request">,
): Promise<void> {
  await dependencies.request({ method: "DELETE", path });
  const subscription = await dependencies.pushManager.getSubscription();
  await subscription?.unsubscribe();
}

async function register(
  info: VapidInfo,
  { pushManager, request }: PushDependencies,
): Promise<void> {
  const applicationServerKey = decodeVapidKey(info.vapid_public_key);
  let subscription = await pushManager.getSubscription();
  if (
    subscription !== null &&
    !sameKey(subscription.options.applicationServerKey, applicationServerKey)
  ) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
  const { endpoint, keys } = subscription.toJSON();
  const p256dh = keys?.["p256dh"] ?? "";
  const auth = keys?.["auth"] ?? "";
  if (endpoint === undefined || endpoint === "" || p256dh === "" || auth === "") {
    throw new Error("Browser returned an incomplete push subscription");
  }
  await request({
    method: "PUT",
    path,
    body: { subscription: { endpoint, keys: { p256dh, auth } } },
  });
}

function decodeVapidKey(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]{87}$/u.test(value)) {
    throw new Error("Invalid VAPID public key");
  }
  const bytes = Uint8Array.from(
    atob(value.replaceAll("-", "+").replaceAll("_", "/")),
    (char) => char.codePointAt(0) ?? 0,
  );
  if (bytes[0] !== 4) {
    throw new Error("Invalid VAPID public key");
  }
  return bytes;
}

function sameKey(stored: ArrayBuffer | null, expected: Uint8Array): boolean {
  return (
    stored !== null &&
    stored.byteLength === expected.length &&
    new Uint8Array(stored).every((byte, index) => byte === expected[index])
  );
}
