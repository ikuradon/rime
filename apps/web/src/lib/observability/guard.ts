// 送信口の手前の検査。SDK は beforeSend を通らない経路（event hint の添付、SDK 内部のエラーイベント、
// SDK 自身が後から付けるパッケージ情報）で封筒に物を足せる。そこで、実際に送る封筒を最後に検査し、
// 「想定した単一のイベント」と「固定の SDK のメタデータ」だけを通す。ほかはすべて送らずに捨てる。
import type { BrowserOptions } from "@sentry/browser";
import { scrubEvent, type KnownFiles } from "./scrub.ts";

type TransportFactory = NonNullable<BrowserOptions["transport"]>;
type Transport = ReturnType<TransportFactory>;
type Envelope = Parameters<Transport["send"]>[0];
type Reject = (reason: string) => void;

const EVENT_ID = /^[0-9a-f]{32}$/u;
const SENT_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
const SDK_NAME = /^sentry\.javascript\.[a-z]+$/u;
const SDK_VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}(?:-[a-z0-9.]{1,16})?$/u;
const SDK_PACKAGE = "npm:@sentry/browser";
const MAX_BYTES = 16_384;

function plain(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

/** キーの順序に依らない JSON（同じ内容の比較用）。 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(",")}]`;
  const record = plain(value);
  if (record === undefined) return JSON.stringify(value) ?? "null";
  return `{${Object.keys(record)
    .toSorted()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(",")}}`;
}

/** 固定の SDK のメタデータ（名前・版・空の統合・自身のパッケージ・IP を推定しない設定）か。 */
function fixedSdk(raw: unknown, name: string, version: string): boolean {
  const sdk = plain(raw);
  if (
    sdk === undefined ||
    !onlyKeys(sdk, ["name", "version", "integrations", "packages", "settings"])
  )
    return false;
  if (sdk["name"] !== name || sdk["version"] !== version) return false;
  const { integrations, packages, settings } = sdk;
  if (integrations !== undefined && canonical(integrations) !== "[]") return false;
  if (packages !== undefined && canonical(packages) !== canonical([{ name: SDK_PACKAGE, version }]))
    return false;
  const config = settings === undefined ? {} : plain(settings);
  return (
    config !== undefined &&
    onlyKeys(config, ["infer_ip"]) &&
    (config["infer_ip"] === undefined || config["infer_ip"] === "never")
  );
}

function headerReason(raw: unknown): { name: string; version: string } | string {
  const header = plain(raw);
  if (header === undefined || !onlyKeys(header, ["event_id", "sent_at", "sdk"]))
    return "envelope header";
  const { event_id: id, sent_at: sentAt } = header;
  if (id !== undefined && !(typeof id === "string" && EVENT_ID.test(id))) return "event id";
  if (sentAt !== undefined && !(typeof sentAt === "string" && SENT_AT.test(sentAt)))
    return "sent_at";
  const sdk = plain(header["sdk"]);
  if (sdk === undefined || !onlyKeys(sdk, ["name", "version"])) return "header sdk";
  const { name, version } = sdk;
  if (
    !(typeof name === "string" && SDK_NAME.test(name)) ||
    !(typeof version === "string" && SDK_VERSION.test(version))
  )
    return "header sdk";
  return { name, version };
}

/** 送ってよくない理由（送ってよければ undefined）。 */
export function rejectReason(envelope: unknown, files: KnownFiles): string | undefined {
  if (!Array.isArray(envelope) || envelope.length !== 2) return "envelope shape";
  const parts: unknown[] = envelope;
  const [rawHeader, items] = parts;
  if (!Array.isArray(items) || items.length !== 1) return "item count";
  const sdk = headerReason(rawHeader);
  if (typeof sdk === "string") return sdk;
  const item: unknown = items[0];
  if (!Array.isArray(item) || item.length !== 2) return "item shape";
  const itemParts: unknown[] = item;
  const [rawItemHeader, rawPayload] = itemParts;
  const itemHeader = plain(rawItemHeader);
  if (itemHeader === undefined || canonical(itemHeader) !== '{"type":"event"}') return "item type";
  const payload = plain(rawPayload);
  if (payload === undefined) return "payload";
  if (!fixedSdk(payload["sdk"], sdk.name, sdk.version)) return "payload sdk";
  const { sdk: _sdk, ...rest } = payload;
  // 許可リストから組み立て直したイベントと一致しなければ（余分な欄・値があれば）送らない。
  const expected = scrubEvent({ ...rest, sdk: { name: sdk.name, version: sdk.version } }, files);
  if (expected === null) return "event";
  const { sdk: _expectedSdk, ...expectedRest } = expected;
  if (canonical(expectedRest) !== canonical(rest)) return "event";
  return JSON.stringify(envelope).length > MAX_BYTES ? "size" : undefined;
}

/** 検査を通った封筒だけを内側の送信口へ渡す。捨てた理由は `onReject` に渡す（本文は渡さない）。 */
export function guardTransport(
  factory: TransportFactory,
  files: KnownFiles,
  onReject?: Reject,
): TransportFactory {
  return (options) => {
    const inner = factory(options);
    return {
      send: (envelope: Envelope) => {
        const reason = rejectReason(envelope, files);
        if (reason === undefined) return inner.send(envelope);
        onReject?.(reason);
        return Promise.resolve({});
      },
      flush: (timeout) => inner.flush(timeout),
    };
  };
}
