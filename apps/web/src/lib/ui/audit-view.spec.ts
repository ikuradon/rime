import type { SecurityChange } from "@rime/api-types";
import { expect, test } from "vite-plus/test";
import { dayLabel, groupRows, isoTime, RETENTION_SECONDS, whenText } from "./audit-text.ts";
import { auditRows, heldFromPolicy, NO_HELD, type HeldFact } from "./audit-view.ts";
import { emptyPolicyState } from "../sync/policy-record.ts";

const id = (n: number): string => n.toString(16).padStart(64, "0");
const SELF = id(0xa1);
const OTHER = id(0xa2);
const NOW = 1_790_000_000;
const fact = (
  seq: number,
  event: "device_added" | "device_revoked" | "key_imported" | "transfer_in" | "transfer_out",
  extra: Partial<Extract<SecurityChange, { kind: "fact" }>> = {},
): SecurityChange => ({
  kind: "fact",
  seq,
  source_id: id(0x1000 + seq),
  event_kind: event,
  occurred_at: NOW - seq * 60,
  actor: SELF,
  target: id(0xb0 + seq),
  ...extra,
});
const gap = (from: number, through: number, reason: "retention" | "unresolved_restore") =>
  ({ kind: "gap", from_seq: from, through_seq: through, reason }) as const;
const held = (seq: number, extra: Partial<HeldFact> = {}): HeldFact => ({
  sourceId: id(0x1000 + seq),
  seq,
  kind: "device_added",
  actor: SELF,
  target: id(0xb0 + seq),
  occurredAt: NOW - seq * 60,
  ...extra,
});
const gapRows = (rows: ReturnType<typeof auditRows>) => rows.filter((row) => row.kind === "gap");

test("writes each kind of event as a plain sentence with the acting device", () => {
  const names = new Map([[id(0xb1), "仕事用の MacBook"]]);
  const rows = auditRows(
    [
      fact(1, "device_added"),
      fact(2, "device_revoked", { actor: OTHER }),
      fact(3, "key_imported", { actor: null }),
      fact(4, "transfer_in"),
      fact(5, "transfer_out"),
    ],
    NO_HELD,
    { self: SELF, names },
  );
  expect(rows.map((row) => row.title)).toEqual([
    "鍵が別のアカウントに移りました（出）",
    "鍵を別のアカウントから移しました（入）",
    "nsec を取り込みました",
    "端末を失効しました",
    "端末を追加しました",
  ]);
  const added = rows.at(-1);
  expect(added?.detail).toBe(
    `仕事用の MacBook（${id(0xb1).slice(0, 8)}…${id(0xb1).slice(-6)}） · 操作した端末: この端末`,
  );
  expect(rows[3]?.detail).toContain("操作した端末: 端末 ");
  expect(rows[2]?.detail).toContain("自動の処理（システム）");
  expect(rows[0]?.tone).toBe("danger");
  expect(rows[0]?.detail).toContain("心当たりがなければ");
});

test("shows only short keys, never a full key, a source id or any request content", () => {
  const rows = auditRows([fact(1, "key_imported"), fact(2, "device_added")], NO_HELD, {
    self: SELF,
  });
  const shown = JSON.stringify(rows.map(({ title, detail }) => ({ title, detail })));
  expect(shown).not.toMatch(/[0-9a-f]{20}/u);
  const keys = ["at", "detail", "icon", "id", "kind", "origin", "seq", "title", "tone"];
  expect(rows.map((row) => Object.keys(row).toSorted())).toEqual([keys, keys]);
});

test("a device name is cleaned up before it is shown", () => {
  const names = new Map([[id(0xb1), "Phone‮\u0007"]]);
  const [row] = auditRows([fact(1, "device_added")], NO_HELD, { names });
  expect(row?.detail).toContain("Phone（");
  expect(row?.detail).not.toContain("‮");
});

test("a retention gap is not shown over a fact the device already holds", () => {
  // サーバは 30 日を過ぎた 1〜5 を保持切れの欠落として返す。端末は 2 と 4 をすでに持っている。
  const rows = auditRows(
    [gap(1, 5, "retention")],
    { facts: [held(2), held(4)], gaps: [] },
    { self: SELF },
  );
  expect(rows.filter((row) => row.kind === "fact").map((row) => row.seq)).toEqual([4, 2]);
  expect(gapRows(rows).map((row) => row.id)).toEqual([
    "gap:5-5:retention",
    "gap:3-3:retention",
    "gap:1-1:retention",
  ]);
  expect(rows.map((row) => row.seq)).toEqual([5, 4, 3, 2, 1]);
});

test("a retention gap that is fully covered by held facts disappears", () => {
  const rows = auditRows(
    [gap(1, 3, "retention")],
    { facts: [held(1), held(2), held(3)], gaps: [] },
    { self: SELF },
  );
  expect(gapRows(rows)).toEqual([]);
  expect(rows.map((row) => row.title)).toEqual([
    "端末を追加しました",
    "端末を追加しました",
    "端末を追加しました",
  ]);
});

test("the same gap from the device log and the feed is shown once", () => {
  const rows = auditRows(
    [gap(1, 3, "retention")],
    { facts: [], gaps: [{ from: 1, through: 3, reason: "retention" }] },
    {},
  );
  expect(gapRows(rows)).toHaveLength(1);
  expect(gapRows(rows)[0]?.detail).toContain("最大 3 件");
});

test("a gap whose range is not proven by the restore is not hidden by a held fact", () => {
  const rows = auditRows([gap(1, 3, "unresolved_restore")], { facts: [held(2)], gaps: [] }, {});
  expect(gapRows(rows).map((row) => row.id)).toEqual(["gap:1-3:unresolved_restore"]);
  expect(gapRows(rows)[0]?.detail).toContain("復元");
});

test("adjacent ranges with the same reason merge, different reasons stay apart", () => {
  const rows = auditRows(
    [gap(1, 2, "retention"), gap(3, 4, "retention"), gap(5, 6, "unresolved_restore")],
    NO_HELD,
    {},
  );
  expect(gapRows(rows).map((row) => row.id)).toEqual([
    "gap:5-6:unresolved_restore",
    "gap:1-4:retention",
  ]);
});

test("a retention gap is explained as the 30-day limit", () => {
  const [row] = auditRows([gap(7, 7, "retention")], NO_HELD, {});
  expect(row?.title).toBe("この期間の記録は表示できません");
  expect(row?.detail).toBe("保持期間（30 日）を過ぎたため、表示できない出来事があります（1 件）。");
  expect(row?.at).toBeUndefined();
});

test("the same fact in the feed and the device log is shown once, and a mismatch is flagged", () => {
  const same = auditRows([fact(1, "device_added")], { facts: [held(1)], gaps: [] }, {});
  expect(same).toHaveLength(1);
  expect(same[0]?.mismatch).toBeUndefined();
  const differ = auditRows(
    [fact(1, "device_added")],
    { facts: [held(1, { kind: "device_revoked" })], gaps: [] },
    {},
  );
  expect(differ).toHaveLength(1);
  // 端末が検証して残した記録のほうを出し、食い違いを知らせる。
  expect(differ[0]?.title).toBe("端末を失効しました");
  expect(differ[0]?.mismatch).toBe(true);
});

test("held facts older than the feed's retention are still shown", () => {
  const old = held(1, { occurredAt: NOW - RETENTION_SECONDS - 5 * 86_400 });
  const rows = auditRows([], { facts: [old], gaps: [] }, {});
  expect(rows).toHaveLength(1);
  expect(groupRows(rows, NOW).map((group) => group.label)).toEqual(["30 日より前"]);
});

test("reads held facts and gaps out of the device log state without changing it", () => {
  const policy = emptyPolicyState();
  policy.audit.set(id(0x1001), {
    record: {
      kind: "security_event",
      source: { sourceId: id(0x1001), cursor: 1 },
      event: { kind: "key_imported", actor: null, target: id(2) },
      occurredAt: 123,
    },
    originSeq: 9,
    author: id(5),
    createdAt: 124,
  });
  policy.gaps.push({ kind: "security_gap", fromCursor: 2, throughCursor: 4, reason: "retention" });
  expect(heldFromPolicy(policy)).toEqual({
    facts: [
      {
        sourceId: id(0x1001),
        seq: 1,
        kind: "key_imported",
        actor: null,
        target: id(2),
        occurredAt: 123,
      },
    ],
    gaps: [{ from: 2, through: 4, reason: "retention" }],
  });
  expect(policy.audit.size).toBe(1);
  expect(heldFromPolicy()).toBe(NO_HELD);
});

test("groups rows by day; a gap joins the group of the row just newer than it", () => {
  const day = 86_400;
  const rows = auditRows(
    [
      fact(10, "device_added", { occurred_at: NOW - 60 }),
      fact(9, "device_revoked", { occurred_at: NOW - day - 60 }),
      gap(5, 8, "unresolved_restore"),
      fact(4, "key_imported", { occurred_at: NOW - 10 * day }),
      gap(1, 3, "retention"),
    ],
    NO_HELD,
    {},
  );
  const groups = groupRows(rows, NOW);
  expect(groups.map((group) => [group.label, group.rows.map((row) => row.kind)])).toEqual([
    ["きょう", ["fact"]],
    ["きのう", ["fact", "gap"]],
    ["過去 30 日", ["fact", "gap"]],
  ]);
});

test("labels days and times in the viewer's local time", () => {
  const today = new Date(NOW * 1000);
  today.setHours(0, 5, 0, 0);
  const midnight = Math.floor(today.getTime() / 1000) - 5 * 60;
  expect(dayLabel(midnight + 600, midnight + 3600)).toBe("きょう");
  expect(dayLabel(midnight - 3600, midnight + 3600)).toBe("きのう");
  expect(dayLabel(midnight - 5 * 86_400, midnight + 3600)).toBe("過去 30 日");
  expect(dayLabel(midnight - 40 * 86_400, midnight + 3600)).toBe("30 日より前");
  const at = new Date(2026, 10, 24, 18, 20).getTime() / 1000;
  const later = new Date(2026, 10, 29, 9, 0).getTime() / 1000;
  expect(whenText(at, later)).toBe("2026-11-24");
  expect(whenText(later - 60, later)).toBe("08:59");
  expect(whenText(later - 86_400, later)).toBe("きのう 09:00");
  const yearEnd = new Date(2026, 11, 31, 23, 58).getTime() / 1000;
  expect(whenText(yearEnd, yearEnd + 180)).toBe("2026-12-31");
});

test("F1: groups carry their own keys, so the same day can appear twice without a clash", () => {
  const rows = auditRows(
    [
      fact(1, "device_added", { occurred_at: NOW - 60 }),
      fact(2, "device_revoked", { occurred_at: NOW - 86_400 }),
      fact(3, "key_imported", { occurred_at: NOW - 30 }),
    ],
    NO_HELD,
    {},
  );
  const groups = groupRows(rows, NOW);
  expect(groups.map((group) => group.label)).toEqual(["きょう", "きのう", "きょう"]);
  expect(new Set(groups.map((group) => group.key)).size).toBe(3);
  expect(groups.map((group) => group.rows.length)).toEqual([1, 1, 1]);
});

test("F2: a time that cannot be shown reads 不明 and gets its own group, without throwing", () => {
  expect(whenText(9e15, NOW)).toBe("不明");
  expect(whenText(Number.NaN, NOW)).toBe("不明");
  expect(isoTime(9e15)).toBeUndefined();
  expect(isoTime(0)).toBe("1970-01-01T00:00:00.000Z");
  expect(dayLabel(9e15, NOW)).toBe("日時不明");
  const rows = auditRows([], { facts: [held(1, { occurredAt: 9e15 })], gaps: [] }, {});
  expect(groupRows(rows, NOW).map((group) => group.label)).toEqual(["日時不明"]);
});

test("F3: when the device log is unknown, a gap is not called the device's own gap", () => {
  const [unknown] = auditRows([gap(1, 3, "retention")], NO_HELD, { heldKnown: false });
  expect(unknown?.title).toBe("サーバでは、この期間の記録を表示できません");
  expect(unknown?.detail).toContain("端末にあるかどうかは分かりません");
  const [known] = auditRows([gap(1, 3, "retention")], NO_HELD, { heldKnown: true });
  expect(known?.title).toBe("この期間の記録は表示できません");
});
