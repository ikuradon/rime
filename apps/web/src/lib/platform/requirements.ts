// oxlint-disable eslint/max-lines -- 機能の一覧（唯一の場所）と、それで決まる案内・Safari のタブで開ける画面を一か所に置く
import { hasIndexedDb } from "../storage/connection.ts";

/**
 * Rime が前提にしているブラウザ機能の一覧（唯一の場所）。足りなければ先へ進まない。
 * 最低は iOS / iPadOS 18.5（Safari 18.5）。版が分からなければ通知の navigate を確認する。
 */
export const MIN_IOS = "18.5";

export type Scope = "page" | "worker";

export interface Requirement {
  /** 利用者には見せない識別名（試験・診断用）。 */
  readonly id: string;
  /** 前提にしているコードの場所。 */
  readonly where: string;
  readonly scopes: readonly Scope[];
  /**
   * `"push"`: iOS の Safari ではホーム画面に追加したアプリ（standalone）でだけ使える機能。
   * タブで開いたときに欠けるのは版の問題ではないので、案内を分ける。
   */
  readonly group?: "push";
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
    id: "Notification.navigate",
    where: "worker/notification-cleanup.ts",
    scopes: ["page", "worker"],
    has: supportsNotificationNavigation,
  },
  {
    id: "IndexedDB",
    where: "storage/db.ts, storage/connection.ts",
    scopes: ["page", "worker"],
    has: hasIndexedDb,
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
    group: "push",
    where: "push/index.ts:56,65（購読の確認・解除）",
    scopes: ["page"],
    has: (g) => proto(g, "PushManager", "getSubscription"),
  },
  {
    id: "PushManager.subscribe",
    group: "push",
    where: "push/index.ts:73（購読）",
    scopes: ["page"],
    has: (g) => proto(g, "PushManager", "subscribe"),
  },
  {
    id: "PushSubscription.toJSON",
    group: "push",
    where: "push/index.ts:74（購読のサーバーへの送信）",
    scopes: ["page"],
    has: (g) => proto(g, "PushSubscription", "toJSON"),
  },
  {
    id: "PushSubscription.unsubscribe",
    group: "push",
    where: "push/index.ts:57,70（購読の解除・鍵の更新）",
    scopes: ["page"],
    has: (g) => proto(g, "PushSubscription", "unsubscribe"),
  },
  {
    id: "Notification.requestPermission",
    group: "push",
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

/** ページで足りないときの理由。`install` はホーム画面に追加していないだけ、`version` は版が古い（またはほかの不足）。 */
export type UnsupportedReason = "install" | "version";

/** 読み取りで例外が出たことを表す印（値が無いこととは区別する）。 */
const UNREADABLE = Symbol("unreadable");

/** プロパティの読み取りで例外を投げるホスト環境でも落ちない読み取り。例外なら UNREADABLE。 */
const read = (value: unknown, key: string): unknown => {
  try {
    return member(value, key);
  } catch {
    return UNREADABLE;
  }
};

/** iOS の navigator.standalone または display-mode でホーム画面からの起動を判定する。 */
export function standaloneState(g: object): "yes" | "no" | "unknown" {
  if (!isBag(g)) return "unknown";
  const flag = read(read(g, "navigator"), "standalone");
  if (flag === true) return "yes";
  let media: "yes" | "no" | "unknown" = "unknown";
  const match = read(g, "matchMedia");
  if (typeof match === "function") {
    try {
      const matches = read(Reflect.apply(match, g, ["(display-mode: standalone)"]), "matches");
      if (matches === true) media = "yes";
      else if (matches === false) media = "no";
    } catch {
      media = "unknown";
    }
  }
  if (media === "yes") return "yes";
  if (flag === false || media === "no") return "no";
  return "unknown";
}

/** ホーム画面に追加したアプリとして開いていると確かめられたか。 */
export function isStandalone(g: object): boolean {
  return standaloneState(g) === "yes";
}

/**
 * iOS / iPadOS か（ホーム画面に追加する手順が使える環境か）。iPhone・iPad・iPod の UA と、デスクトップ表示の
 * iPad（UA が Macintosh でタッチ点が 2 以上）。判定できなければ false（版の案内に戻す）。
 */
export function isAppleMobile(g: object): boolean {
  const navigator = read(g, "navigator");
  const agent = read(navigator, "userAgent");
  if (typeof agent !== "string") return false;
  if (/\b(iPhone|iPad|iPod)\b/u.test(agent)) return true;
  const touch = read(navigator, "maxTouchPoints");
  return agent.includes("Macintosh") && typeof touch === "number" && touch > 1;
}

/**
 * iPhone・iPad のホーム画面に追加したアプリか。別オリジンのリンクはアプリの上に重なって開き、アプリと行き来できない
 * （重なったページを閉じると、その中の作業も消える）。
 */
export function isAppleHomeScreenApp(g: object): boolean {
  return isAppleMobile(g) && isStandalone(g);
}

const [minMajor = 0, minMinor = 0] = MIN_IOS.split(".").map(Number);

function supportsNotificationNavigation(g: Bag): boolean {
  const prototype = read(read(g, "Notification"), "prototype");
  const exposed = isBag(prototype) && "navigate" in prototype;
  const agent = read(read(g, "navigator"), "userAgent");
  if (typeof agent !== "string") return exposed;

  const mobile = isAppleMobile(g);
  // These engines can use the existing notificationclick route.
  if (!mobile && /\b(?:Chromium|(?:Headless)?Chrome|Firefox)\//u.test(agent)) return true;
  if (!mobile && !/\bSafari\//u.test(agent)) return exposed;

  // A known version decides first: the property can exist below the minimum.
  // When the UA omits the version, use the exposed property.
  const version =
    /\bVersion\/(\d+)\.(\d+)/u.exec(agent) ?? (mobile ? /\bOS (\d+)_(\d+)/u.exec(agent) : null);
  if (version === null) return exposed;
  const major = Number(version[1]);
  return major > minMajor || (major === minMajor && Number(version[2]) >= minMinor);
}

/** Push API が無い Safari のタブでは、他の要件を満たす場合だけ追加を案内する。 */
export function unsupportedReason(g: object): UnsupportedReason | null {
  const missing = missingFeatures(g, "page");
  if (missing.length === 0) return null;
  const push = new Set(REQUIREMENTS.filter((r) => r.group === "push").map((r) => r.id));
  const pushAbsent = isBag(g) && read(g, "PushManager") === undefined;
  const onlyPush = missing.every((id) => push.has(id));
  if (pushAbsent && onlyPush && isAppleMobile(g) && standaloneState(g) === "no") return "install";
  return "version";
}

/**
 * Safari のタブ（`unsupportedReason` が `"install"`）でも開ける画面。キットで復旧したタブ（端末 N）が、復旧・新しい
 * キット・端末の管理だけを行う（docs/iphone-rime.md）。ほかの画面は追加の案内を出す。パスは完全一致で比べる。
 */
export const SAFARI_TAB_ROUTES: readonly string[] = ["/recover", "/devices"];

/** `pathname` が Safari のタブでも開ける画面か（完全一致）。 */
export function allowedInSafariTab(pathname: string): boolean {
  return SAFARI_TAB_ROUTES.includes(pathname);
}

/** 利用者向けの文言（平易に。秘密・要求の中身は入れない）。 */
export const INSTALL_TITLE = "ホーム画面に追加してから開いてください";
export const INSTALL_BODY =
  "Rime の通知は、ホーム画面に追加したアイコンから開いたときに使えます。Safari の共有ボタンから「ホーム画面に追加」を選び、ホーム画面の Rime のアイコンから開き直してください。";
export const UNSUPPORTED_TITLE = "この iOS では使えません";
export const UNSUPPORTED_BODY = `Rime は iOS / iPadOS ${MIN_IOS} 以降（Safari ${MIN_IOS} 以降）が必要です。iOS が ${MIN_IOS} より前のときは、iOS を更新してください。${MIN_IOS} 以降のときは、Safari で開いて「ホーム画面に追加」したアイコンから開き直してください。`;
export const UNSUPPORTED_NOTICE = `この iOS では使えません。iOS ${MIN_IOS} 以降に更新してください`;
/** Safari のタブの「端末」の画面に出す案内（L73: 事実だけ。通知が届くとは言わない）。 */
export const SAFARI_TAB_NOTICE =
  "この Safari のタブでは、署名と通知は使えません。残りの手順は「復旧の続き」で一つずつ進められます。";
