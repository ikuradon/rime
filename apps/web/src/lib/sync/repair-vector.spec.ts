import { readFileSync } from "node:fs";
import { assert, expect, test } from "vite-plus/test";
import { currentSyncRules, type SyncRecord } from "@rime/api-types";
import { present } from "../storage/wasm-support.ts";
import { validAppend, validateFold } from "./append-record.ts";
import { initSyncWasm } from "./signed-record-support.ts";
import { applyRecord, emptyState, recordTags } from "./state.ts";
import type { Checkpoint, RepairRangeInput, RepairRound } from "./wasm.ts";
import { readVersionedLogRecord } from "./wire.ts";

interface Vector {
  accountId: string;
  priorKey: string;
  targetKey: string;
  previous: string;
  initial: Checkpoint;
  legacy: SyncRecord;
  accepted: SyncRecord;
  older: SyncRecord;
  unknown: SyncRecord;
  relabelled: SyncRecord;
  range: RepairRangeInput;
  grant: string;
  legacyGrant: string;
  checkpoint: Checkpoint;
  round: RepairRound;
}

const fixture = new URL(
  "../../../../../crates/rime-core/src/tests/sync-repair-vector.json",
  import.meta.url,
);
// oxlint-disable-next-line typescript/no-unsafe-assignment -- native-generated test vector
const vector: Vector = JSON.parse(readFileSync(fixture, "utf8"));

test.skipIf(!present)(
  "legacy and same-series marked records keep the same accepted fold and tags",
  async () => {
    const wasm = await initSyncWasm();
    const device = wasm.DeviceKey.open(Uint8Array.fromHex(vector.priorKey));
    const anchor = wasm.TrustAnchor.fromBytes(Uint8Array.fromHex(vector.previous));
    const wrap = vector.initial.wraps.find((entry) => entry.recipient_key === device.publicKey);
    assert(wrap !== undefined);
    const keys = wasm.openWrap(device, vector.accountId, wrap);
    try {
      for (const record of [vector.legacy, vector.accepted]) {
        const opened = wasm.openRecord(keys, anchor.head, [device.publicKey], record);
        try {
          const plain = opened.plaintext;
          const size = plain.byteLength;
          const { record: decision, version } = readVersionedLogRecord(plain);
          const state = emptyState();
          const { seq, created_at, author_key, rules_id } = record.header;
          expect(recordTags(keys, decision)).toEqual(record.header.unique_tags);
          expect(validAppend(state, decision, size, false, rules_id)).toBe(true);
          validateFold(state, decision, seq, created_at, author_key, version, rules_id);
          applyRecord(state, decision, seq, created_at, author_key, version);
          expect([...state.secrets]).toEqual(["ff".repeat(32)]);
          expect(() => validAppend(state, decision, size, false, "ff".repeat(32))).toThrow(
            "decision",
          );
          expect(() => {
            validateFold(state, decision, seq, created_at, author_key, version, "ff".repeat(32));
          }).toThrow("decision");
        } finally {
          opened.free();
        }
      }
    } finally {
      keys.free();
      anchor.free();
      device.free();
    }
  },
);

test.skipIf(!present)(
  "WASM rejects fake rules, signature relabelling and a substituted range",
  async () => {
    const wasm = await initSyncWasm();
    const anchor = wasm.TrustAnchor.fromBytes(Uint8Array.fromHex(vector.previous));
    const { boundary, registrations, entries } = vector.range;
    try {
      expect(() => anchor.extend([vector.relabelled.header])).toThrow(/signature/iu);
      expect(() => anchor.extend([vector.unknown.header])).toThrow(/unknown sync rules/u);
      expect(() =>
        wasm.checkRepairRange(anchor, { boundary, registrations, entries: entries.slice(1) }),
      ).toThrow(/record does not follow the head/u);
      const shortened = wasm.checkRepairRange(anchor, {
        boundary: { ...boundary, head: boundary.failed },
        entries: [{ kind: "record", record: vector.older }],
        registrations: [],
      });
      const grant = wasm.RecoveryGrant.fromBytes(Uint8Array.fromHex(vector.grant));
      const full = wasm.checkRepairRange(anchor, vector.range);
      const rebound = Uint8Array.fromHex(vector.grant);
      const legacy = Uint8Array.fromHex(vector.legacyGrant);
      rebound.set(legacy.subarray(-64), legacy.length - 64);
      const attached = wasm.RecoveryGrant.fromBytes(rebound);
      try {
        expect(() => {
          shortened.checkGrant(grant);
        }).toThrow(/verified range/u);
        expect(() => {
          full.checkGrant(attached);
        }).toThrow(/recovery grant signature/u);
      } finally {
        full.free();
        attached.free();
        grant.free();
        shortened.free();
      }
    } finally {
      anchor.free();
    }
  },
);

test.skipIf(!present)("the grant authenticates the repaired checkpoint and round", async () => {
  const wasm = await initSyncWasm();
  const anchor = wasm.TrustAnchor.fromBytes(Uint8Array.fromHex(vector.previous));
  const range = wasm.checkRepairRange(anchor, vector.range);
  const grant = wasm.RecoveryGrant.fromBytes(Uint8Array.fromHex(vector.grant));
  const device = wasm.DeviceKey.open(Uint8Array.fromHex(vector.targetKey));
  try {
    expect(range.rules).toEqual(currentSyncRules());
    expect(range.rules).toEqual(wasm.currentSyncRules());
    expect(range.previous).toEqual(anchor.head);
    expect(range.failed).toEqual(vector.range.boundary.failed);
    expect(range.head).toEqual(vector.range.boundary.head);
    expect(range.authors).toEqual([vector.older.header.author_key]);
    expect(range.descendants).toEqual(
      vector.range.registrations.map((entry) => entry.recipient).toSorted(),
    );
    range.checkGrant(grant);
    expect(() => range.open(device, vector.checkpoint, { ...vector.round, generation: 2 })).toThrow(
      /round/u,
    );
    const restored = range.open(device, vector.checkpoint, vector.round);
    try {
      expect(new TextDecoder().decode(restored.state)).toBe(
        '{"version":2,"clients":[],"requests":[],"secrets":[]}',
      );
      expect(restored.members).toEqual([device.publicKey]);
    } finally {
      restored.free();
    }
  } finally {
    device.free();
    grant.free();
    range.free();
    anchor.free();
  }
});
