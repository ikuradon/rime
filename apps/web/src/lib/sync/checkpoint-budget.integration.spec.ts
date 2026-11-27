// oxlint-disable eslint/max-lines-per-function -- each boundary case owns its Wasm handles
import { expect, test } from "vite-plus/test";
import { present } from "../storage/wasm-support.ts";
import {
  checkpointBudget,
  checkpointFixedBytes,
  checkpointMemberBytes,
  provisionalFixedBytes,
} from "./checkpoint-capacity.ts";
import { initSyncWasm } from "./signed-record-support.ts";

test.skipIf(!present).each([
  { members: 1, pieces: [] },
  { members: 2, pieces: [] },
  { members: 2, pieces: [17, 103] },
])(
  "TS checkpoint budget matches the real Wasm body limit for $members members and $pieces",
  async ({ members, pieces }) => {
    const wasm = await initSyncWasm();
    const author = wasm.DeviceKey.generate();
    const devices = [
      author,
      ...Array.from({ length: members - 1 }, () => wasm.DeviceKey.generate()),
    ];
    const account = "aa".repeat(32);
    const limit = pieces.reduce(
      (left, size) => left - provisionalFixedBytes - size,
      checkpointBudget - checkpointFixedBytes - members * checkpointMemberBytes,
    );
    const publishers = devices.map((key) => key.publicKey);
    function seal(size: number) {
      return wasm.sealCheckpoint(
        author,
        wasm.EpochKeys.generate(account, 2n),
        {
          base: { seq: pieces.length + 1, hash: "bb".repeat(32) },
          created_at: 100,
          candidate: wasm.newCandidate(),
          member_version: 2,
          members: publishers,
          publishers,
          recoverers: [],
          carried_tags: [],
        },
        new Uint8Array(size),
        pieces.map((length, index) =>
          wasm.Provisional.create(BigInt(index + 1), wasm.newCandidate(), new Uint8Array(length)),
        ),
      );
    }
    try {
      seal(limit).free();
      expect(() => seal(limit + 1)).toThrow("checkpoint too large");
    } finally {
      for (const device of devices) device.free();
    }
  },
);
