// oxlint-disable eslint/max-lines-per-function -- the test pairs cleanup with Wasm handle ownership
import { expect, test } from "vite-plus/test";
import { present } from "../storage/wasm-support.ts";
import { checkpointState, readCheckpoint } from "./checkpoint.ts";
import { initSyncWasm } from "./signed-record-support.ts";
import { applyRecord, emptyState, recordTags } from "./state.ts";
import { encodeLogRecord, readVersionedLogRecord } from "./wire.ts";

test.skipIf(!present)(
  "opens a v3 record and v4 checkpoint with real Wasm and rejects modified ciphertext",
  async () => {
    const wasm = await initSyncWasm();
    const key = wasm.DeviceKey.generate();
    const account = "ab".repeat(32);
    const initial = wasm.TrustAnchor.first(account, key.publicKey);
    const first = wasm.TrustAnchor.fromBytes(initial.toBytes());
    initial.free();
    const state = emptyState();
    const event = {
      kind: "security_event",
      source: { sourceId: "bc".repeat(32), cursor: 7 },
      event: { kind: "device_added", actor: null, target: key.publicKey },
      occurredAt: 100,
    } as const;
    try {
      const keys = wasm.EpochKeys.generate(account, 1n);
      const original = wasm.sealRecord(
        key,
        keys,
        {
          after: first.head,
          created_at: 102,
          unique_tags: recordTags(keys, event),
        },
        encodeLogRecord(event, 3),
      );
      const corrupted = {
        ...original,
        ciphertext: original.ciphertext.slice(1) + original.ciphertext[0],
      };
      try {
        expect(() => wasm.openRecord(keys, first.head, [key.publicKey], corrupted)).toThrow(
          /ciphertext/u,
        );
        const opened = wasm.openRecord(keys, first.head, [key.publicKey], original);
        try {
          const { record, version } = readVersionedLogRecord(opened.plaintext);
          expect(record).toEqual(event);
          applyRecord(state, record, 1, 102, key.publicKey, version);
        } finally {
          opened.free();
        }
      } finally {
        keys.free();
      }
      const checkpointKeys = wasm.EpochKeys.generate(account, 1n);
      const sealed = wasm.sealCheckpoint(
        key,
        checkpointKeys,
        {
          base: first.head,
          created_at: 103,
          candidate: wasm.newCandidate(),
          member_version: 1,
          members: [key.publicKey],
          publishers: [key.publicKey],
          recoverers: [],
          carried_tags: [],
        },
        checkpointState(emptyState(), [], 4),
        [],
      );
      try {
        const publish = sealed.publish(wasm.newCandidate());
        const checkpoint = first.open(key, {
          header: publish.checkpoint,
          info: {
            epoch: publish.epoch,
            member_version: publish.member_version,
            base: publish.base,
            candidate: publish.candidate,
            part_count: publish.part_count,
            wrap_count: publish.wrap_count,
            wraps_root: publish.wraps_root,
          },
          parts: sealed.parts,
          wraps: sealed.wraps,
        });
        try {
          const decoded = readCheckpoint(checkpoint, first.head);
          expect(decoded.shared?.policy?.cursor).toBe(0);
          expect(state.shared?.policy?.audit.get(event.source.sourceId)).toMatchObject({
            record: event,
            originSeq: 1,
          });
        } finally {
          checkpoint.free();
        }
      } finally {
        sealed.free();
      }
    } finally {
      first.free();
      key.free();
    }
  },
);
