/**
 * Rime が前提にしているブラウザ機能の一覧（唯一の場所）。足りなければ先へ進まない。
 * 最低は iOS / iPadOS 17.4（Safari 17.4）。理由: Promise.withResolvers・AbortSignal.any は
 * Safari 17.4 で追加された。コードの前提の場所は各 `where` を参照。
 */
export const MIN_IOS = "17.4";

export type Scope = "page" | "worker";

export interface Requirement {
  /** 利用者には見せない識別名（試験・診断用）。 */
  readonly id: string;
  /** 前提にしているコードの場所。 */
  readonly where: string;
  readonly scopes: readonly Scope[];
  readonly has: (g: Bag) => boolean;
}

type Bag = Record<string, unknown>;
const fn = (value: unknown): boolean => typeof value === "function";
const isBag = (value: unknown): value is Bag =>
  (typeof value === "object" && value !== null) || typeof value === "function";
const member = (value: unknown, key: string): unknown => (isBag(value) ? value[key] : undefined);
const proto = (g: Bag, name: string, method: string): boolean =>
  fn(member(member(g[name], "prototype"), method));
const nav = (g: Bag): unknown => g["navigator"];

export const REQUIREMENTS: readonly Requirement[] = [
  {
    id: "Promise.withResolvers",
    where:
      "worker/handler.ts, worker/tenure.ts, worker/shared-worker.ts, storage/db.ts, account/kit.ts, account/recovery-channel.ts, signer/approval.ts",
    scopes: ["page", "worker"],
    has: (g) => fn(member(g["Promise"], "withResolvers")),
  },
  {
    id: "AbortSignal.any",
    where: "api/client.ts",
    scopes: ["page", "worker"],
    has: (g) => fn(member(g["AbortSignal"], "any")),
  },
  {
    id: "AbortSignal.timeout",
    where:
      "worker/clock-sync.ts, worker/diagnostics.ts, worker/handler.ts, ui/shared-navigation.ts",
    scopes: ["page", "worker"],
    has: (g) => fn(member(g["AbortSignal"], "timeout")),
  },
  {
    id: "Array.toSorted",
    where: "ui/clients.ts, sync/read.ts, worker/shared-worker.ts ほか多数",
    scopes: ["page", "worker"],
    has: (g) => proto(g, "Array", "toSorted"),
  },
  {
    id: "String.isWellFormed",
    where: "ui/client-meta.ts",
    scopes: ["page", "worker"],
    has: (g) => proto(g, "String", "isWellFormed"),
  },
  {
    id: "AbortSignal.throwIfAborted",
    where: "storage/db.ts, storage/connection.ts, worker/shared-worker.ts ほか多数",
    scopes: ["page", "worker"],
    has: (g) => proto(g, "AbortSignal", "throwIfAborted"),
  },
  {
    id: "Service Worker",
    where: "service-worker/index.ts, ui/push.ts",
    scopes: ["page"],
    has: (g) => {
      return fn(member(member(nav(g), "serviceWorker"), "register"));
    },
  },
  {
    id: "showNotification",
    where: "worker/notification-cleanup.ts, worker/handler.ts",
    scopes: ["worker"],
    has: (g) => fn(member(g["registration"], "showNotification")),
  },
  {
    id: "IndexedDB",
    where: "storage/db.ts, storage/connection.ts",
    scopes: ["page", "worker"],
    has: (g) => fn(member(g["indexedDB"], "open")),
  },
  {
    id: "Web Locks",
    where: "worker/handler.ts, worker/shared-worker.ts, ui/runtime.ts",
    scopes: ["page", "worker"],
    has: (g) => fn(member(member(nav(g), "locks"), "request")),
  },
  {
    id: "BroadcastChannel",
    where: "service-worker/index.ts, ui/account-channel.ts, account/recovery-channel.ts",
    scopes: ["page", "worker"],
    has: (g) => fn(g["BroadcastChannel"]),
  },
  {
    id: "PushManager.getSubscription",
    where: "push/index.ts:56,65（購読の確認・解除）",
    scopes: ["page"],
    has: (g) => proto(g, "PushManager", "getSubscription"),
  },
  {
    id: "PushManager.subscribe",
    where: "push/index.ts:73（購読）",
    scopes: ["page"],
    has: (g) => proto(g, "PushManager", "subscribe"),
  },
  {
    id: "PushSubscription.toJSON",
    where: "push/index.ts:74（購読のサーバーへの送信）",
    scopes: ["page"],
    has: (g) => proto(g, "PushSubscription", "toJSON"),
  },
  {
    id: "PushSubscription.unsubscribe",
    where: "push/index.ts:57,70（購読の解除・鍵の更新）",
    scopes: ["page"],
    has: (g) => proto(g, "PushSubscription", "unsubscribe"),
  },
  {
    id: "Notification.requestPermission",
    where: "push/index.ts:44（通知の許可）",
    scopes: ["page"],
    has: (g) => fn(member(g["Notification"], "requestPermission")),
  },
  {
    id: "structuredClone",
    where: "sync/log.ts, sync/state.ts, sync/reconcile.ts, sync/append-record.ts",
    scopes: ["page", "worker"],
    has: (g) => fn(g["structuredClone"]),
  },
  {
    id: "crypto.getRandomValues",
    where: "api/client.ts:23（操作 ID）",
    scopes: ["page", "worker"],
    has: (g) => fn(member(g["crypto"], "getRandomValues")),
  },
  {
    id: "crypto.randomUUID",
    where:
      "worker/handler.ts, worker/approvals.ts, worker/notification-*.ts, worker/shared-worker.ts, service-worker/main.ts ほか（12 か所）",
    scopes: ["page", "worker"],
    has: (g) => fn(member(g["crypto"], "randomUUID")),
  },
  {
    id: "crypto.subtle.digest",
    where: "api/durable.ts:46, signer/request.ts:168",
    scopes: ["page", "worker"],
    has: (g) => fn(member(member(g["crypto"], "subtle"), "digest")),
  },
  {
    id: "WebAssembly.instantiate",
    where: "rime-wasm の生成物（pkg/*.js の WebAssembly.instantiate／instantiateStreaming）",
    scopes: ["page", "worker"],
    has: (g) => fn(member(g["WebAssembly"], "instantiate")),
  },
  {
    id: "WebAssembly.Module",
    where: "rime-wasm の生成物（pkg/*.js）",
    scopes: ["page", "worker"],
    has: (g) => fn(member(g["WebAssembly"], "Module")),
  },
  {
    id: "WebAssembly.Instance",
    where: "rime-wasm の生成物（pkg/*.js）",
    scopes: ["page", "worker"],
    has: (g) => fn(member(g["WebAssembly"], "Instance")),
  },
];

/** 足りない機能の識別名。空なら全部そろっている。 */
export function missingFeatures(g: object, scope: Scope): string[] {
  if (!isBag(g)) return REQUIREMENTS.filter((r) => r.scopes.includes(scope)).map((r) => r.id);
  return REQUIREMENTS.filter((r) => r.scopes.includes(scope) && !safe(r, g)).map((r) => r.id);
}

function safe(r: Requirement, g: Bag): boolean {
  try {
    return r.has(g);
  } catch {
    return false;
  }
}

/** 利用者向けの文言（平易に。秘密・要求の中身は入れない）。 */
export const UNSUPPORTED_TITLE = "この iOS では使えません";
export const UNSUPPORTED_BODY = `Rime は iOS / iPadOS ${MIN_IOS} 以降（Safari ${MIN_IOS} 以降）が必要です。iOS が ${MIN_IOS} より前のときは、iOS を更新してください。${MIN_IOS} 以降のときは、Safari で開いて「ホーム画面に追加」したアイコンから開き直してください。`;
export const UNSUPPORTED_NOTICE = `この iOS では使えません。iOS ${MIN_IOS} 以降に更新してください`;
