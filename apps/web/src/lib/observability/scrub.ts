// Sentry へ渡す直前の除去（beforeSend）。受け取ったイベントを加工せず、許可リストにあるものだけから
// 新しいイベントを組み立て直す。メッセージ・例外の値・パンくず・タグ・コンテキスト・リクエスト・URL・
// ユーザー・スタックの変数・追加データは、入力に何があっても出力に引き継がない。
import type { ErrorEvent, Event, StackFrame } from "@sentry/browser";
import { ERROR_EVENTS, isEventName, isFieldName, levelOf, type EventName } from "./schema.ts";
import { errorType, fieldIsNumber, validField, validTag } from "./validate.ts";

const EVENT_ID = /^[0-9a-f]{32}$/u;
const SDK_NAME = /^sentry\.javascript\.[a-z]+$/u;
const SDK_VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}(?:-[a-z0-9.]{1,16})?$/u;
const ENVIRONMENT = /^[a-z0-9._-]{1,32}$/u;
export const MAX_FRAMES = 20;

/**
 * 鍵・秘密・URL・長いトークンの形をした文字列。許可リストを通ったあとの最後の網で、
 * 該当するものは出力から落とす（イベントごと捨てる）。
 */
const SECRET_SHAPES: readonly RegExp[] = [
  /nsec1/iu,
  /npub1/iu,
  /nostr(?:connect)?:\/\//iu,
  /bunker:\/\//iu,
  /rime-pair:/iu,
  /\bsecret\b/iu,
  /\bBearer\b/iu,
  /\bNostr\s+[A-Za-z0-9+/=]{16,}/u,
  /[a-z][a-z0-9+.-]*:\/\//iu,
  /[0-9a-f]{40,}/iu,
  /[A-Za-z0-9_-]{40,}/u,
  /[?#]\w+=/u,
];

export function looksSecret(text: string): boolean {
  return SECRET_SHAPES.some((shape) => shape.test(text));
}

/**
 * スタックのフレームに残してよいファイル名。`known` はビルドで確定した自アプリのファイル名の集合
 * （実行時に集めた URL からは作らない）。`other` は、集合にないファイル名の代わりに置く固定の文字列で、
 * なければファイル名を持たないフレームにする。
 */
export interface KnownFiles {
  readonly known: () => ReadonlySet<string>;
  readonly other?: string;
}

/**
 * URL・パスのクエリ・フラグメントとディレクトリを落としたファイル名が、**自アプリのファイルとして
 * 既知のもの**に一致するときだけ返す。スタックの文面は自由に作れるので、形が合うだけでは通さない。
 * 一致しない（ファイル名がない場合を含む）ときは固定の `other`（なければ undefined）。
 */
export function frameFile(value: unknown, files: KnownFiles): string | undefined {
  if (typeof value !== "string") return files.other;
  const [withoutQuery = ""] = value.split(/[?#]/u);
  const base = withoutQuery.slice(withoutQuery.lastIndexOf("/") + 1);
  return files.known().has(base) ? base : files.other;
}

function uint(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value < 10_000_000
    ? value
    : undefined;
}

/**
 * 呼び出し位置だけ（既知のファイル名・行・列）。関数名・変数・前後のソース・絶対パスは持たない。
 * 行と列は上限つきの整数なので、文字列を運べない。
 */
export function cleanFrames(frames: unknown, files: KnownFiles): StackFrame[] {
  if (!Array.isArray(frames)) return [];
  const out: StackFrame[] = [];
  const list: unknown[] = frames;
  for (const item of list.slice(-MAX_FRAMES)) {
    const raw = plain(item);
    const frame: StackFrame = {};
    const file = frameFile(raw["filename"], files);
    const line = uint(raw["lineno"]);
    const column = uint(raw["colno"]);
    if (file !== undefined) frame.filename = file;
    if (line !== undefined) frame.lineno = line;
    if (column !== undefined) frame.colno = column;
    if (Object.keys(frame).length > 0) out.push(frame);
  }
  return out;
}

function plain(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
}

function nameOf(event: Event): EventName | undefined {
  if (isEventName(event.message)) return event.message;
  return undefined;
}

function cleanTags(name: EventName, raw: unknown): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const [key, value] of Object.entries(plain(raw))) {
    if (key === "ctx") {
      if (value === "page" || value === "sw") tags[key] = value;
      continue;
    }
    const tag = validTag(name, key, value);
    if (tag !== undefined) tags[key] = tag;
  }
  return tags;
}

function cleanNumbers(name: EventName, raw: unknown): Record<string, number> {
  const numbers: Record<string, number> = {};
  for (const [key, value] of Object.entries(plain(raw))) {
    const checked = validField(name, key, value);
    if (isFieldName(key) && fieldIsNumber(key) && typeof checked === "number") {
      numbers[key] = checked;
    }
  }
  return numbers;
}

function firstException(event: Event): Record<string, unknown> {
  const values: unknown = event.exception?.values;
  return Array.isArray(values) ? plain(values[0]) : {};
}

function cleanException(
  name: EventName,
  event: Event,
  tags: Record<string, string>,
  files: KnownFiles,
): NonNullable<Event["exception"]> {
  const source = firstException(event);
  const where = validField(name, "where", tags["where"]);
  const stack = plain(source["stacktrace"]);
  return {
    values: [
      {
        type: errorType({ name: source["type"] }),
        // 値は固定の列挙（発生場所）。例外のメッセージは引き継がない。
        value: typeof where === "string" ? where : "other",
        mechanism: { type: "generic", handled: true },
        stacktrace: { frames: cleanFrames(stack["frames"], files) },
      },
    ],
  };
}

function cleanSdk(raw: Event["sdk"]): NonNullable<Event["sdk"]> | undefined {
  if (raw === undefined) return undefined;
  const { name, version } = raw;
  return typeof name === "string" &&
    SDK_NAME.test(name) &&
    typeof version === "string" &&
    SDK_VERSION.test(version)
    ? { name, version }
    : undefined;
}

function assemble(event: Event, name: EventName, rawTags: unknown, files: KnownFiles): Event {
  const tags = cleanTags(name, rawTags);
  if (ERROR_EVENTS.has(name))
    tags["error_type"] = errorType({ name: firstException(event)["type"] });
  const numbers = cleanNumbers(name, plain(event.contexts)["rime"]);
  const out: Event = {
    message: name,
    level: levelOf(name),
    platform: "javascript",
    tags,
    fingerprint: [name, tags["error_type"] ?? "", tags["where"] ?? ""],
  };
  if (typeof event.event_id === "string" && EVENT_ID.test(event.event_id))
    out.event_id = event.event_id;
  if (typeof event.timestamp === "number" && Number.isFinite(event.timestamp))
    out.timestamp = event.timestamp;
  if (Object.keys(numbers).length > 0) out.contexts = { rime: numbers };
  if (typeof event.environment === "string" && ENVIRONMENT.test(event.environment))
    out.environment = event.environment;
  const sdk = cleanSdk(event.sdk);
  if (sdk !== undefined) out.sdk = sdk;
  if (ERROR_EVENTS.has(name)) out.exception = cleanException(name, event, tags, files);
  return out;
}

/** 組み立て後の全文に秘密の形が残っていないか（event_id・timestamp・SDK の版は対象外）。 */
function hasSecretShape(event: Event): boolean {
  const { event_id: _id, timestamp: _timestamp, sdk: _sdk, ...rest } = event;
  return looksSecret(JSON.stringify(rest));
}

function finish(event: Event): ErrorEvent | null {
  // 組み立てた形は ErrorEvent（type を持たない Event）。
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- assemble never sets `type`
  return hasSecretShape(event) ? null : (event as ErrorEvent);
}

/**
 * beforeSend。許可したイベント名の記録か、それに由来する例外だけを通す。
 * 想定外のイベント（SDK に直接渡された captureMessage・captureException・breadcrumb 由来など）は、
 * 名前が一致しなければ捨てる。例外のイベントは、型と場所だけの新しいイベントに作り直す。
 */
export function scrubEvent(event: Event, files: KnownFiles): ErrorEvent | null {
  const name = nameOf(event);
  if (name !== undefined) return finish(assemble(event, name, event.tags, files));
  if (event.exception === undefined) return null;
  // 直接 SDK に渡された例外: 型だけを引き継ぎ、場所は不明の固定値にする。
  const page = plain(event.tags)["ctx"] === "page";
  return finish(
    assemble(event, page ? "page.error" : "sw.error", { ctx: page ? "page" : "sw" }, files),
  );
}
