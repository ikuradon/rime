import type { DeviceList, SyncHead, SyncKeyWraps, SyncRecords } from "@rime/api-types";
import type { ResharedPair, ReshareSource } from "../account/reshare.ts";
import {
  checkpointState,
  checkpointVersionForProtocol,
  readCheckpoint,
  writableCheckpointVersion,
} from "./checkpoint.ts";
import {
  fetchCheckpoint,
  firstLocalLog,
  readLatest,
  sameHead,
  type CrossedRepair,
  type Reader,
} from "./read.ts";
import { emptyState, provisionalId } from "./state.ts";
import { LogStore, type LocalLog } from "./store.ts";
import type { PermissionLogOptions } from "./log.ts";
import type { RecoveryWasm, TrustAnchor } from "./wasm.ts";
import { encodeLogRecord, invariant, u64, updateRequired } from "./wire.ts";
import type { RecoveryCapsule } from "./recovery-capsule.ts";

/**
 * No epoch keys or kit credentials leave this reader. The kit reads from its creation anchor every time and crosses
 * published repairs with its own observation of each X (docs/i6-log-repair.md R-c). `crossed` receives each H+1.
 */
export async function readKitLog(
  options: Reader,
  anchor: Uint8Array,
  requiredHead?: SyncHead,
  crossed?: CrossedRepair[],
): Promise<LocalLog> {
  const row = firstLocalLog(options.wasm, anchor);
  const trace = { crossed: crossed ?? [] };
  await readLatest(options, row, 0, undefined, requiredHead, trace);
  invariant(row.state !== undefined && row.wrap !== undefined && row.epoch > 0);
  const own = await options.api.request<SyncKeyWraps>("GET", "/v1/sync/keys/self");
  invariant(Array.isArray(own.wraps));
  const wrap = row.wrap;
  invariant(
    own.wraps.some(
      (item) =>
        item.epoch === wrap.epoch &&
        item.recipient_key === wrap.recipient_key &&
        item.sender_key === wrap.sender_key &&
        item.sealed === wrap.sealed,
    ),
  );
  return row;
}

// oxlint-disable-next-line eslint/max-lines-per-function -- keeps the WASM ownership paths paired
export async function exportRecovery(
  reader: Reader & { wasm: RecoveryWasm },
  kit: ReshareSource,
  list: DeviceList,
  offers: { user: ResharedPair; signer: ResharedPair },
  requiredHead?: SyncHead,
): Promise<RecoveryCapsule> {
  const crossed: CrossedRepair[] = [];
  const row = await readKitLog(reader, kit.anchor, requiredHead, crossed);
  invariant(row.state !== undefined);
  // 4.7 の offer に封入したアンカー（最後に越えた H+1）が復旧であること。受け手はアンカーとの一致を確かめる。
  const repair = crossed.at(-1)?.head;
  const checkpointVersion = writableCheckpointVersion(reader.api.protocol, row);
  const anchor = reader.wasm.TrustAnchor.fromBytes(row.anchor);
  try {
    const user = await kit.share("user", list);
    try {
      const signer = await kit.share("signer", list);
      try {
        const grant = reader.wasm.grantRecovery(
          kit.key,
          anchor,
          user,
          signer,
          offers.user.context,
          offers.signer.context,
          offers.user.pairId,
          offers.signer.pairId,
        );
        try {
          return {
            kitKey: kit.key.publicKey,
            head: row.head,
            state: checkpointState(row.state, [...row.state.requests.values()], checkpointVersion),
            pending: [...row.state.pending.values()].map(({ originSeq, record, version }) => ({
              seq: originSeq,
              id: provisionalId(record),
              content: encodeLogRecord(record, version),
            })),
            grant: grant.toBytes(),
            ...(repair === undefined ? {} : { repair: { ...repair } }),
          };
        } finally {
          grant.free();
        }
      } finally {
        signer.free();
      }
    } finally {
      user.free();
    }
  } finally {
    anchor.free();
  }
}

export function restore(
  capsule: RecoveryCapsule,
  { api, signerKey }: Pick<Reader, "api" | "signerKey">,
): NonNullable<LocalLog["state"]> {
  return readCheckpoint(
    {
      state: capsule.state.slice(),
      provisionalCount: capsule.pending.length,
      provisionalAt(i) {
        const piece = capsule.pending[i];
        return (
          piece && {
            originSeq: BigInt(piece.seq),
            jobId: piece.id,
            content: piece.content.slice(),
            free() {},
          }
        );
      },
    },
    capsule.head,
    signerKey,
    checkpointVersionForProtocol(api.protocol),
  );
}

/** Verify the public chain and the grant before acknowledging the transfer. */
export async function stageRecoveredLog(
  options: PermissionLogOptions,
  kitKey: string,
  capsule: RecoveryCapsule,
): Promise<void> {
  invariant(capsule.kitKey === kitKey);
  const { wasm } = options;
  const store = new LogStore(scope(options));
  const row = (await store.read()) ?? firstLocalLog(wasm, options.anchor);
  invariant(options.signerKey !== undefined);
  await readLatest(options, row, 0, capsule.head);
  await anchorEpoch(options, row);
  invariant(row.epoch > 0);
  if (row.state !== undefined) writableCheckpointVersion(options.api.protocol, row);
  // Following an epoch without a wrap drops its state but retains already read versions.
  else if ((row.plaintextVersion ?? 1) > options.api.protocol) throw updateRequired;
  const state = restore(capsule, options);
  writableCheckpointVersion(options.api.protocol, { state });
  verifyGrant(options, row, capsule.grant);
  invariant((await repairOfAnchor(options, capsule)) !== null);
  await store.stageRecovery(capsule);
}

/**
 * 4.7 の受け手の最新の復旧の ID（R-c の H+1）。capsule の欄（キットが越えた H+1）があれば、認証済みの 4.7 の offer で
 * 受け取ったアンカーと位置・hash が一致するときだけ採る（食い違えば null）。欄が無ければ（L149: アンカーの後から読む
 * キット、たとえば復旧の後に 4.7 で受けた端末が作ったキットや、欄の無い旧い版のキット画面）、アンカーの位置の
 * checkpoint をサーバから取り、core の `repairAtHead` で検証して復旧版ならその H+1、普通の checkpoint なら undefined。
 * 検証できない（通信の失敗・公開の検証の失敗）ときは例外で止まり、ID を補わずに完了もしない（確かめ直せる）。
 */
export async function repairOfAnchor(
  { wasm, anchor, api }: Pick<PermissionLogOptions, "wasm" | "anchor" | "api">,
  capsule: RecoveryCapsule,
): Promise<SyncHead | undefined | null> {
  const { repair } = capsule;
  const trusted = wasm.TrustAnchor.fromBytes(anchor);
  try {
    if (repair !== undefined) return sameHead(trusted.head, repair) ? { ...repair } : null;
    return await anchorRepair({ wasm, api }, trusted);
  } finally {
    trusted.free();
  }
}

/** アンカーの位置の checkpoint が公開済みの復旧版（H+1）か。位置 0（最初の端末のアンカー）は checkpoint が無い。 */
async function anchorRepair(
  { wasm, api }: Pick<PermissionLogOptions, "wasm" | "api">,
  anchor: TrustAnchor,
): Promise<SyncHead | undefined> {
  const { head } = anchor;
  if (head.seq === 0) return undefined;
  const page = await api.request<SyncRecords>("GET", `/v1/sync/records/after/${head.seq - 1}`);
  invariant(Array.isArray(page.records));
  const entry = page.records[0];
  invariant(entry?.kind === "checkpoint" && entry.header.seq === head.seq);
  wasm.checkCheckpointInfo(entry.checkpoint);
  const checkpoint = await fetchCheckpoint(api, entry.header, entry.checkpoint);
  const repaired = anchor.repairAtHead(checkpoint);
  return repaired === undefined ? undefined : { seq: repaired.seq, hash: repaired.hash };
}

/**
 * 4.7 の受け手のアンカーが、後に何も無い checkpoint（キットが越えた過去の復旧の H+1。docs/i6-log-repair.md の R-c）の
 * とき、公開鎖の次の記録からは世代が分からない。アンカーの位置の checkpoint のヘッダから世代を採る。この値は grant の
 * 検査（`verifyGrant` の次の世代の follow）と最初の世代の公開の読取りで、core がアンカーの次の世代であることを照合する
 * （違えば止まり、保存しない）。
 */
export async function anchorEpoch({ api }: Pick<Reader, "api">, row: LocalLog): Promise<void> {
  if (row.epoch !== -1 || row.head.seq === 0) return;
  const page = await api.request<SyncRecords>("GET", `/v1/sync/records/after/${row.head.seq - 1}`);
  invariant(Array.isArray(page.records));
  const entry = page.records[0];
  invariant(
    entry?.kind === "checkpoint" &&
      entry.header.seq === row.head.seq &&
      u64(entry.header.epoch) &&
      entry.header.epoch > 0 &&
      entry.header.epoch === entry.checkpoint.epoch,
  );
  row.epoch = entry.header.epoch;
}

function verifyGrant({ wasm, key, api, accountId }: Reader, row: LocalLog, bytes: Uint8Array) {
  // Exercise WASM's checkpoint authority verifier without publishing anything.
  // The draft has no permission data. The actual rotation uses the live membership.
  const anchor = wasm.TrustAnchor.fromBytes(row.anchor);
  try {
    const grant = wasm.RecoveryGrant.fromBytes(bytes);
    const sealed = wasm.sealCheckpoint(
      key,
      wasm.EpochKeys.generate(accountId, BigInt(row.epoch + 1)),
      {
        member_version: (row.memberVersion ?? 0) + 1,
        members: [key.publicKey],
        publishers: [key.publicKey],
        recoverers: [],
        base: row.head,
        candidate: wasm.newCandidate(),
        created_at: api.now(),
        carried_tags: [],
      },
      checkpointState(emptyState(), []),
      [],
      grant,
    );
    try {
      const publish = sealed.publish(wasm.newCandidate());
      anchor
        .follow({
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
        })
        .free();
    } finally {
      sealed.free();
    }
  } finally {
    anchor.free();
  }
}

export function scope({ api, db, accountId, key, current }: PermissionLogOptions) {
  return {
    origin: api.origin,
    db,
    accountId,
    deviceKey: key.publicKey,
    ...(current === undefined ? {} : { current }),
  };
}
