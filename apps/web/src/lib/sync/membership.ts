import {
  currentSyncRules,
  type AppendSyncReply,
  type DeviceList,
  type SyncHead,
} from "@rime/api-types";
import { devices } from "../account/devices.ts";
import { ApiFailure } from "../api/index.ts";
import { writableCheckpointVersion } from "./checkpoint.ts";
import {
  firstLocalLog,
  firstReadLog,
  markRepair,
  readLatest,
  sameHead,
  type Reader,
} from "./read.ts";
import { memberRoles, rotate } from "./rotate.ts";
import { LogStore, type LocalLog } from "./store.ts";
import type { PermissionLogOptions } from "./log.ts";
import { anchorEpoch, repairOfAnchor, restore, scope } from "./recovery.ts";
import { invariant, u64 } from "./wire.ts";

// The roster has no member_version. Recheck even if the visible roster has
// not changed, so an invisible version change (e.g. restoration) can recover.
const MEMBERSHIP_RECHECK_SEC = 5 * 60;

/** A future-epoch record at this exact head can never be appended. If another
 * publisher reaches that epoch first, the probe's base is already stale. */
async function membership({ wasm, api, key, accountId }: Reader, row: LocalLog): Promise<number> {
  const rules = currentSyncRules();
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
          ...(api.protocol === rules.api_protocol ? { rules_id: rules.rules_id } : {}),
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

/**
 * 保存済みの行が無いときの最初の行。4.7 の受け手は下で capsule から ID を採る。ほか（通常の追加で入った端末）は、アンカーが
 * 公開済みの復旧の H+1 ならその ID を持つ（L150。`firstReadLog`）。
 */
function firstRow(
  options: PermissionLogOptions,
  capsule: Awaited<ReturnType<LogStore["readRecovery"]>>,
) {
  return capsule === undefined
    ? firstReadLog(options, options.anchor)
    : Promise.resolve(firstLocalLog(options.wasm, options.anchor));
}

/**
 * 4.7 の受け手の行に、キットが越えた復旧の ID を置く（`publishMembership` の 4.7 の受け手の注記）。受け取ったアンカーがその H+1
 * （`repairOfAnchor` はアンカーの位置の ID だけを返す）なので、新しい端末やキットに渡すアンカーにもする。
 */
async function capsuleRepair(
  options: PermissionLogOptions,
  row: LocalLog,
  capsule: NonNullable<Awaited<ReturnType<LogStore["readRecovery"]>>>,
): Promise<void> {
  const repair = await repairOfAnchor(options, capsule);
  invariant(repair !== null);
  if (repair === undefined || row.repair !== undefined) return;
  markRepair(options.wasm, row, options.anchor);
  invariant(row.repair !== undefined && sameHead(row.repair, repair));
}

/** Publish the current membership. With a staged transfer, K must already be revoked. */
export async function publishMembership(
  options: PermissionLogOptions & { roster?: DeviceList },
): Promise<{ head: SyncHead; members: readonly string[]; rotated: boolean }> {
  const store = new LogStore(scope(options));
  await store.assertActive();
  const previous = await store.read();
  const capsule = await store.readRecovery();
  const row = previous ?? (await firstRow(options, capsule));
  const before = row.head;
  await readLatest(options, row, 0);
  // 4.7 の受け手: キットが越えた復旧の H+1（認証済みの offer で受け取ったアンカーと照合した capsule の値）を、この端末の
  // 最新の復旧の ID にする。古い state を戻すかに関わらない（公開が確定した後に行の保存だけが失敗し、確定済みの
  // checkpoint の読み直しから完了する再開でも、ID を保存してから capsule を消す）。自分で越えた、より新しい復旧は残す。
  if (capsule) await capsuleRepair(options, row, capsule);
  let grant: Uint8Array | undefined;
  if (capsule && sameHead(row.head, capsule.head) && row.state === undefined) {
    await anchorEpoch(options, row);
    row.state = restore(capsule, options);
    grant = capsule.grant;
  }
  invariant(row.state !== undefined);
  writableCheckpointVersion(options.api.protocol, row);
  const known = currentVersion(options, row);
  const probe = known === undefined ? await confirmMembership(options, row) : undefined;
  const version = known ?? probe?.version;
  invariant(version !== undefined);
  const rotated = row.memberVersion !== version;
  if (rotated) {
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
  if (probe !== undefined) row.membershipProbe = probe;
  if (!(await store.save(previous === undefined ? undefined : before, row))) {
    throw new ApiFailure("conflict");
  }
  if (capsule) await store.clearRecovery(capsule);
  return { head: row.head, members: row.members, rotated };
}

async function confirmMembership(options: Reader & { roster?: DeviceList }, row: LocalLog) {
  // Observe the roster before checking the version. A concurrent addition or
  // revocation after this observation remains visible on the next poll.
  const roster = options.roster ?? (await devices(options.api));
  invariant(roster.account_id === options.accountId);
  const at = options.api.now();
  return { version: await membership(options, row), roster: rosterSnapshot(roster), at };
}

function rosterSnapshot(roster: DeviceList): string {
  // Revoked rows are evidence of an intermediate membership even when the
  // live keys have returned to the checkpoint's set.
  return JSON.stringify(
    roster.devices
      .toSorted((a, b) => a.device_key.localeCompare(b.device_key))
      .map(({ device_key, kind, state, revocation_at }) => [
        device_key,
        kind,
        state,
        revocation_at,
      ]),
  );
}

function currentVersion(
  { accountId, api, roster }: Reader & { roster?: DeviceList },
  row: LocalLog,
): number | undefined {
  const now = api.now();
  const probe = row.membershipProbe;
  if (
    roster?.account_id !== accountId ||
    row.wrap === undefined ||
    row.members === undefined ||
    probe === undefined ||
    probe.version !== row.memberVersion ||
    now < probe.at ||
    now - probe.at >= MEMBERSHIP_RECHECK_SEC ||
    probe.roster !== rosterSnapshot(roster)
  )
    return undefined;
  const { publishers, recoverers } = memberRoles(roster, now);
  const live = new Set([...publishers, ...recoverers]);
  if (live.size === row.members.length && row.members.every((key) => live.has(key)))
    return probe.version;
  return undefined;
}
