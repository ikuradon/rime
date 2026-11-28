import type { SecurityChange, SecurityEventKind, SecurityGapReason } from "@rime/api-types";
import type { PolicyState } from "../sync/shared-types.ts";
import {
  describeFact,
  describeGap,
  type AuditContext,
  type AuditRow,
  type GapRange,
} from "./audit-text.ts";

/**
 * セキュリティの出来事の行の組み立て（フィードと端末の記録の突き合わせ）（設計 5.8）。表示だけで、判断・付与には使わない。
 * 入力は、サーバのフィード（`audit-feed.ts` で確かめ済み）と、端末が暗号化ログにすでに持っている事実・欠落。
 * 文はすべて固定の平易な文で、鍵・名前は値として差し込む（テキストノードで描画する）。秘密・要求の中身は持たない。
 */

export interface HeldFact {
  sourceId: string;
  seq: number;
  kind: SecurityEventKind;
  actor: string | null;
  target: string;
  occurredAt: number;
}

export interface HeldGap {
  from: number;
  through: number;
  reason: SecurityGapReason;
}

/** 端末の暗号化ログがすでに取り込んでいる、セキュリティの事実と欠落。 */
export interface HeldSecurity {
  facts: readonly HeldFact[];
  gaps: readonly HeldGap[];
}

export const NO_HELD: HeldSecurity = { facts: [], gaps: [] };

/** 暗号化ログの状態から、端末がすでに持つ事実・欠落を取り出す（読むだけ）。 */
export function heldFromPolicy(policy?: PolicyState): HeldSecurity {
  if (policy === undefined) return NO_HELD;
  return {
    facts: [...policy.audit.values()].map(({ record }) => ({
      sourceId: record.source.sourceId,
      seq: record.source.cursor,
      kind: record.event.kind,
      actor: record.event.actor,
      target: record.event.target,
      occurredAt: record.occurredAt,
    })),
    gaps: policy.gaps.map((gap) => ({
      from: gap.fromCursor,
      through: gap.throughCursor,
      reason: gap.reason,
    })),
  };
}

type Range = GapRange;

/** 範囲から、点（端末がすでに持つ事実の連番）を取り除く。 */
function subtract(range: Range, points: readonly number[]): Range[] {
  const inside = points
    .filter((seq) => seq >= range.from && seq <= range.through)
    .toSorted((a, b) => a - b);
  const result: Range[] = [];
  let from = range.from;
  for (const seq of inside) {
    if (seq > from) result.push({ ...range, from, through: seq - 1 });
    from = seq + 1;
  }
  if (from <= range.through) result.push({ ...range, from });
  return result;
}

/** 重なる・連続する、同じ理由の範囲を一つにまとめる（理由が違う範囲は混ぜない）。 */
function merge(ranges: readonly Range[]): Range[] {
  const merged: Range[] = [];
  for (const reason of ["unresolved_restore", "retention"] as const) {
    let current: Range | undefined;
    const same = ranges
      .filter((range) => range.reason === reason)
      .toSorted((a, b) => a.from - b.from || a.through - b.through);
    for (const range of same) {
      if (current !== undefined && range.from <= current.through + 1) {
        current.through = Math.max(current.through, range.through);
      } else {
        current = { ...range };
        merged.push(current);
      }
    }
  }
  return merged;
}

const sameContent = (held: HeldFact, fact: Extract<SecurityChange, { kind: "fact" }>): boolean =>
  held.kind === fact.event_kind &&
  held.actor === fact.actor &&
  held.target === fact.target &&
  held.occurredAt === fact.occurred_at;

type MergedFact = HeldFact & { mismatch?: boolean };

/** 同じ事実（`source_id`）は一度だけ。端末の記録を使い、内容が違えば `mismatch` を付ける。入力は変えない。 */
function mergeEntries(
  entries: readonly SecurityChange[],
  held: HeldSecurity,
): { facts: Map<string, MergedFact>; ranges: Range[] } {
  const facts = new Map<string, MergedFact>();
  for (const fact of held.facts) facts.set(fact.sourceId, { ...fact });
  const ranges: Range[] = held.gaps.map((gap) => ({ ...gap }));
  for (const entry of entries) {
    if (entry.kind === "gap") {
      ranges.push({ from: entry.from_seq, through: entry.through_seq, reason: entry.reason });
      continue;
    }
    const known = facts.get(entry.source_id);
    if (known === undefined) {
      facts.set(entry.source_id, {
        sourceId: entry.source_id,
        seq: entry.seq,
        kind: entry.event_kind,
        actor: entry.actor,
        target: entry.target,
        occurredAt: entry.occurred_at,
      });
    } else if (!sameContent(known, entry)) {
      known.mismatch = true;
    }
  }
  return { facts, ranges };
}

/**
 * フィードと端末の記録を合わせて、新しい順の行にする。
 * - 同じ事実は一度だけ（`mergeEntries`）。
 * - 端末がすでに持つ事実の上には、保持切れ（`retention`）の欠落を出さない。30 日を過ぎて再読したとき、
 *   フィードが保持切れの欠落として返す範囲に、端末が持つ事実があれば、その事実を表示し、欠落はその前後だけにする。
 *   復元で確かめられなかった（`unresolved_restore`）範囲は、端末の事実で隠さない。
 */
export function auditRows(
  entries: readonly SecurityChange[],
  held: HeldSecurity,
  context: AuditContext = {},
): AuditRow[] {
  const { facts, ranges } = mergeEntries(entries, held);
  const heldSeqs = [...facts.values()].map((fact) => fact.seq);
  const shown = merge(
    ranges.flatMap((range) => (range.reason === "retention" ? subtract(range, heldSeqs) : [range])),
  );
  const rows: AuditRow[] = [];
  for (const fact of facts.values()) {
    rows.push({
      id: `fact:${fact.sourceId}`,
      seq: fact.seq,
      kind: "fact",
      at: fact.occurredAt,
      origin: "server",
      ...describeFact(fact.kind, fact.actor, fact.target, context),
      ...(fact.mismatch === true ? { mismatch: true } : {}),
    });
  }
  for (const range of shown) {
    rows.push({
      id: `gap:${range.from}-${range.through}:${range.reason}`,
      seq: range.through,
      kind: "gap",
      ...describeGap(range, context),
    });
  }
  return rows.toSorted((a, b) => b.seq - a.seq);
}

export type { AuditContext, AuditRow } from "./audit-text.ts";
