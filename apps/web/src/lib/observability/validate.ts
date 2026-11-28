// 許可リスト（schema.ts）に対する検証。値は列挙・真偽・UUID・上限つきの数値だけを通す。
import {
  CLICK_STEPS,
  ERROR_CODES,
  ERROR_TYPES,
  FIELDS,
  MAX_COUNT,
  MAX_MS,
  PUSH_KINDS,
  ROUTES,
  UUID,
  WHERES,
  allowed,
  isFieldName,
  levelOf,
  type Context,
  type EventName,
  type FieldName,
  type FieldValue,
  type Level,
  type Spec,
} from "./schema.ts";

/** 検証済みの記録。Sentry へ渡す前の、これ以上は何も持たない形。 */
export interface ObsRecord {
  readonly name: EventName;
  readonly level: Level;
  readonly context: Context;
  readonly tags: Readonly<Record<string, string>>;
  readonly numbers: Readonly<Record<string, number>>;
  /** エラーのイベントだけ。スタックは SDK 側で解析してから除去する。 */
  readonly error?: { readonly where: string; readonly stack: string | undefined };
}

function numberValue(spec: "ms" | "count", value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.min(Math.round(value), spec === "ms" ? MAX_MS : MAX_COUNT);
}

function stepsValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const steps = value.split(">");
  const known: readonly string[] = CLICK_STEPS;
  return steps.length <= CLICK_STEPS.length * 2 && steps.every((step) => known.includes(step))
    ? value
    : undefined;
}

function checked(spec: Spec, value: unknown): string | number | boolean | undefined {
  switch (spec.type) {
    case "enum":
      return typeof value === "string" && spec.values.includes(value) ? value : undefined;
    case "bool":
      return typeof value === "boolean" ? value : undefined;
    case "uuid":
      return typeof value === "string" && UUID.test(value) ? value : undefined;
    case "steps":
      return stepsValue(value);
    case "ms":
    case "count":
      return numberValue(spec.type, value);
    default:
      return undefined;
  }
}

/** 一つのフィールドの値を検証する。許可のない名前・型・値は undefined（捨てる）。 */
export function validField(name: EventName, field: string, value: unknown): FieldValue | undefined {
  if (!isFieldName(field) || !allowed(name, field)) return undefined;
  return checked(FIELDS[field], value);
}

/** タグは文字列で運ぶので、真偽値は "true" / "false" で受ける。 */
export function validTag(name: EventName, field: string, value: unknown): string | undefined {
  if (!isFieldName(field) || !allowed(name, field) || fieldIsNumber(field)) return undefined;
  if (FIELDS[field].type === "bool")
    return value === "true" || value === "false" ? value : undefined;
  const checkedValue = validField(name, field, value);
  return checkedValue === undefined ? undefined : String(checkedValue);
}

export function fieldIsNumber(field: FieldName): boolean {
  const { type } = FIELDS[field];
  return type === "ms" || type === "count";
}

/**
 * フィールドの辞書を許可リストに通す。許可のない名前と値は捨てる（例外も投げない）。
 * 数値は contexts.rime、それ以外は tags に分ける。
 */
export function makeRecord(
  name: EventName,
  context: Context,
  fields: Readonly<Record<string, unknown>>,
  error?: ObsRecord["error"],
): ObsRecord {
  const tags: Record<string, string> = { ctx: context };
  const numbers: Record<string, number> = {};
  for (const [field, raw] of Object.entries(fields)) {
    const value = validField(name, field, raw);
    if (value === undefined || !isFieldName(field)) continue;
    if (typeof value === "number") numbers[field] = value;
    else tags[field] = String(value);
  }
  return {
    name,
    level: levelOf(name),
    context,
    tags,
    numbers,
    ...(error === undefined ? {} : { error }),
  };
}

const ERROR_NAMES: ReadonlySet<string> = new Set(ERROR_TYPES);
const WHERE_NAMES: ReadonlySet<string> = new Set(WHERES);
const CODE_NAMES: ReadonlySet<string> = new Set(ERROR_CODES);

/** 例外の `name`（許可リストにあるものだけ）。メッセージや値は読まない。 */
export function errorType(error: unknown): (typeof ERROR_TYPES)[number] {
  const name =
    error !== null && typeof error === "object" && "name" in error ? error.name : undefined;
  return typeof name === "string" && ERROR_NAMES.has(name)
    ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- membership in ERROR_NAMES was just checked
      (name as (typeof ERROR_TYPES)[number])
    : "other";
}

/** `ApiFailure.code` のような、許可リストにあるエラーコード。なければ undefined。 */
export function errorCode(error: unknown): string | undefined {
  const code =
    error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
  return typeof code === "string" && CODE_NAMES.has(code) ? code : undefined;
}

export function whereOf(where: unknown): (typeof WHERES)[number] {
  return typeof where === "string" && WHERE_NAMES.has(where)
    ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- membership in WHERE_NAMES was just checked
      (where as (typeof WHERES)[number])
    : "other";
}

export function routeOf(id: unknown): (typeof ROUTES)[number] {
  const known: readonly unknown[] = ROUTES;
  return known.includes(id)
    ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- membership in ROUTES was just checked
      (id as (typeof ROUTES)[number])
    : "other";
}

export function pushKindOf(type: unknown): (typeof PUSH_KINDS)[number] {
  const known: readonly unknown[] = PUSH_KINDS;
  return known.includes(type)
    ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- membership in PUSH_KINDS was just checked
      (type as (typeof PUSH_KINDS)[number])
    : "unknown";
}
