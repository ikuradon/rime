import type { AppendSyncReply, SyncHead } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import { firstLocalLog, readLatest, sameHead, type Reader } from "./read.ts";
import { rotate } from "./rotate.ts";
import { LogStore, type LocalLog } from "./store.ts";
import type { PermissionLogOptions } from "./log.ts";
import { restore, scope } from "./recovery.ts";
import { invariant, u64 } from "./wire.ts";

/** A future-epoch record at this exact head can never be appended. If another
 * publisher reaches that epoch first, the probe's base is already stale. */
async function membership({ wasm, api, key, accountId }: Reader, row: LocalLog): Promise<number> {
  const keys = wasm.EpochKeys.generate(accountId, BigInt(row.epoch + 1));
  try {
    const reply = await api.request<AppendSyncReply>("POST", "/v1/sync/records", {
      op_id: wasm.newCandidate(),
      record: wasm.sealRecord(
        key,
        keys,
        {
          after: row.head,
          created_at: api.now(),
          unique_tags: [],
        },
        new Uint8Array([0]),
      ),
    });
    if (reply.result === "behind") throw new ApiFailure("conflict");
    invariant(reply.result === "rotation_required" && u64(reply.member_version));
    return reply.member_version;
  } finally {
    keys.free();
  }
}

/** Publish the current membership. With a staged transfer, K must already be revoked. */
export async function publishMembership(
  options: PermissionLogOptions,
): Promise<{ head: SyncHead; members: readonly string[] }> {
  const store = new LogStore(scope(options));
  await store.assertActive();
  const previous = await store.read();
  const row = previous ?? firstLocalLog(options.wasm, options.anchor);
  const before = row.head;
  const capsule = await store.readRecovery();
  await readLatest(options, row, 0);
  let grant: Uint8Array | undefined;
  if (capsule && sameHead(row.head, capsule.head) && row.state === undefined) {
    row.state = restore(capsule);
    grant = capsule.grant;
  }
  invariant(row.state !== undefined);
  const version = await membership(options, row);
  if (row.memberVersion !== version) {
    const result = await rotate(options, store, row, version, grant);
    if (result.result !== "published") throw new ApiFailure("conflict");
    await readLatest(options, row, result.head.seq);
  }
  invariant(
    row.state !== undefined &&
      row.wrap !== undefined &&
      row.members !== undefined &&
      row.memberVersion === version,
  );
  if (!(await store.save(previous === undefined ? undefined : before, row))) {
    throw new ApiFailure("conflict");
  }
  if (capsule) await store.clearRecovery();
  return { head: row.head, members: row.members };
}
