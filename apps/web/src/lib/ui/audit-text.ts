import type { SecurityEventKind, SecurityGapReason } from "@rime/api-types";
import { sanitizeName, shortKey } from "./client-meta.ts";
import type { IconName } from "./icons.ts";

/**
 * セキュリティの出来事の文言と時刻の表示（設計 5.8）。表示だけで、判断・付与には使わない。
 * 文はすべて固定の平易な文で、鍵・名前は値として差し込む（テキストノードで描画する）。秘密・要求の中身は持たない。
 */

/** 保持期間。サーバは発生から 30 日で本文を読めなくし、その範囲を `retention` の欠落として返す。 */
export const RETENTION_SECONDS = 30 * 24 * 60 * 60;

export type RowTone = "info" | "warn" | "danger";

export interface AuditRow {
  id: string;
  /** 並び順（新しい順）の鍵。事実は連番、欠落は範囲の終わり。 */
  seq: number;
  kind: "fact" | "gap";
  tone: RowTone;
  icon: IconName;
  title: string;
  /** 補足の文。 */
  detail: string;
  /** 事実の時刻（Unix 秒）。欠落にはない。 */
  at?: number;
  /** 出どころの表示。いまはサーバの状態に由来する事実だけ。 */
  origin?: "server";
  /** サーバの記録と端末の記録で、同じ事実の内容が食い違う。端末の記録を出し、注意を添える。 */
  mismatch?: boolean;
}

export interface AuditContext {
  /** この端末の公開鍵。操作した端末の表示に使う。 */
  self?: string | undefined;
  /** 端末の公開鍵 → 端末の名前（名簿から）。 */
  names?: ReadonlyMap<string, string>;
  /** false: この端末の記録を読めていない。サーバの欠落を、端末にとっての欠落と言い切らない。 */
  heldKnown?: boolean;
}

/** 欠落の範囲（両端を含む連番）。 */
export interface GapRange {
  from: number;
  through: number;
  reason: SecurityGapReason;
}

function deviceLabel(key: string, context: AuditContext): string {
  const name = context.names?.get(key);
  const clean = name === undefined ? null : sanitizeName(name);
  return clean === null ? `端末 ${shortKey(key)}` : `${clean}（${shortKey(key)}）`;
}

type FactText = Pick<AuditRow, "title" | "detail" | "tone" | "icon">;

const FACT_TEXT: Record<
  SecurityEventKind,
  (target: string, by: string, context: AuditContext) => FactText
> = {
  device_added: (target, by, context) => ({
    title: "端末を追加しました",
    detail: `${deviceLabel(target, context)} · 操作した端末: ${by}`,
    tone: "info",
    icon: "phone",
  }),
  device_revoked: (target, by, context) => ({
    title: "端末を失効しました",
    detail: `${deviceLabel(target, context)} · 操作した端末: ${by}`,
    tone: "warn",
    icon: "unlink",
  }),
  key_imported: (target, by) => ({
    title: "nsec を取り込みました",
    detail: `公開鍵 ${shortKey(target)} · 操作した端末: ${by}`,
    tone: "info",
    icon: "key",
  }),
  transfer_in: (target) => ({
    title: "鍵を別のアカウントから移しました（入）",
    detail: `公開鍵 ${shortKey(target)}。この鍵は、このアカウントのものになりました。`,
    tone: "info",
    icon: "swap",
  }),
  transfer_out: (target) => ({
    title: "鍵が別のアカウントに移りました（出）",
    detail: `公開鍵 ${shortKey(target)}。この鍵は、このアカウントのものではなくなりました。心当たりがなければ、nsec が漏れている可能性があります。`,
    tone: "danger",
    icon: "swap",
  }),
};

export function describeFact(
  kind: SecurityEventKind,
  actor: string | null,
  target: string,
  context: AuditContext,
): FactText {
  let by = "自動の処理（システム）";
  if (actor !== null) by = actor === context.self ? "この端末" : deviceLabel(actor, context);
  return FACT_TEXT[kind](target, by, context);
}

export function describeGap(
  range: GapRange,
  context: AuditContext = {},
): Pick<AuditRow, "title" | "detail" | "tone" | "icon"> {
  const count = range.through - range.from + 1;
  const amount = count === 1 ? "1 件" : `最大 ${count} 件`;
  if (context.heldKnown === false) {
    return {
      title: "サーバでは、この期間の記録を表示できません",
      detail: `この端末の記録を読めていないので、端末にあるかどうかは分かりません（${amount}）。`,
      tone: "warn",
      icon: "warn",
    };
  }
  return {
    title: "この期間の記録は表示できません",
    detail:
      range.reason === "retention"
        ? `保持期間（30 日）を過ぎたため、表示できない出来事があります（${amount}）。`
        : `サーバの復元などで、確かめられなかった出来事があります（${amount}）。`,
    tone: "warn",
    icon: "warn",
  };
}

export interface AuditGroup {
  /** 見出しの文字。同じ見出しが離れて現れることがある（復元で連番と時刻の順が食い違うため）。 */
  label: string;
  /** グループの一意なキー（先頭の行の ID）。見出しの文字をキーにしない。 */
  key: string;
  rows: AuditRow[];
}

function dayStart(seconds: number, dayOffset = 0): number {
  const date = new Date(seconds * 1000);
  if (dayOffset !== 0) date.setDate(date.getDate() + dayOffset);
  date.setHours(0, 0, 0, 0);
  return date.getTime() / 1000;
}

/** `Date` で表せる時刻か（範囲外・非数は「不明」と表示する）。 */
export function showableTime(at: number): boolean {
  return Number.isFinite(at) && Math.abs(at) <= 8_640_000_000_000;
}

/** `<time datetime>` に入れる ISO 文字列。表せなければ undefined。 */
export function isoTime(at: number): string | undefined {
  return showableTime(at) ? new Date(at * 1000).toISOString() : undefined;
}

/** 「きょう」「きのう」「過去 30 日」「30 日より前」。時刻が表せなければ「日時不明」。 */
export function dayLabel(at: number, now: number): string {
  if (!showableTime(at)) return "日時不明";
  const today = dayStart(now);
  if (at >= today) return "きょう";
  if (at >= dayStart(now, -1)) return "きのう";
  if (at >= now - RETENTION_SECONDS) return "過去 30 日";
  return "30 日より前";
}

/** 日ごとのまとまりにする。時刻のない欠落の行は、すぐ新しい側の行と同じまとまりに入れる。 */
export function groupRows(rows: readonly AuditRow[], now: number): AuditGroup[] {
  const groups: AuditGroup[] = [];
  let label: string | undefined;
  rows.forEach((row, index) => {
    if (row.at !== undefined) label = dayLabel(row.at, now);
    else if (label === undefined) {
      const next = rows.slice(index + 1).find((later) => later.at !== undefined);
      label = next?.at === undefined ? "記録の欠落" : dayLabel(next.at, now);
    }
    const current = groups.at(-1);
    if (current?.label === label) current.rows.push(row);
    else groups.push({ label, key: row.id, rows: [row] });
  });
  return groups;
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** 「21:02」（きょう）、「きのう 18:20」、「2026-11-24」（それより前か別の年）。 */
export function whenText(at: number, now: number): string {
  if (!showableTime(at)) return "不明";
  const date = new Date(at * 1000);
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.getFullYear() === new Date(now * 1000).getFullYear()) {
    if (at >= dayStart(now)) return time;
    if (at >= dayStart(now, -1)) return `きのう ${time}`;
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
