// oxlint-disable import/max-dependencies -- N verifies the range, seals, uploads and stores in one place.
// F9 の N（docs/i6-log-repair.md の手順 5）。N は自分で P までの公開鎖と X〜H を読み、K の grant が同じ範囲・回・
// メンバーを拘束することを確かめてから候補を作る。端末一覧は使わない（公開まで RepairBrowser）。
import {
  currentSyncRules,
  MAX_EPOCH_WRAPS_PER_REQUEST,
  type EpochStaged,
  type SyncHead,
  type SyncRecords,
} from "@rime/api-types";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import { readCheckpoint } from "./checkpoint.ts";
import type { PermissionLogOptions } from "./log.ts";
import { firstLocalLog, readLatest, sameHead } from "./read.ts";
import type { RepairCapsule } from "./repair-capsule.ts";
import { rangeAfter, type RangeEntry } from "./repair-diagnosis.ts";
import { scope } from "./recovery.ts";
import { LogStore, type LocalLog } from "./store.ts";
import type { Checkpoint, LogRepairWasm } from "./wasm.ts";
import { invariant, u64 } from "./wire.ts";

type Options = PermissionLogOptions & { wasm: LogRepairWasm };

/**
 * L129: 公開の要求の結果を確かめられない（503・通信の途絶）。同じ公開の本文の再送だけを許し、新しい候補は作らない。
 * `retry` は同じ本文を送り直し、確定を確かめたら新しい世代を保存する。使わなくなったら `release`。
 */
export class RepairUnconfirmed extends ApiFailure {
  constructor(
    readonly retry: () => Promise<SyncHead>,
    readonly release: () => void,
  ) {
    super("unavailable");
    this.name = "RepairUnconfirmed";
  }
}

function unconfirmed(error: unknown): boolean {
  return error instanceof ApiFailure && (error.code === "unavailable" || error.code === "network");
}

/** 公開の頁を P で切って見せる読み手（P より後を読ませず、P までの公開鎖だけを検証する）。 */
function until(api: ApiClient, previous: SyncHead): ApiClient {
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- keeps the real client's clock and signer
  const bounded: ApiClient = Object.create(api);
  bounded.request = async <T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    target: string,
    body?: object,
  ) => {
    const reply = await api.request<T>(method, target, body);
    if (!target.startsWith("/v1/sync/records/after/")) return reply;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated by readLatest
    const page = reply as unknown as SyncRecords;
    const records = page.records.filter(
      (entry) => (entry.kind === "record" ? entry.record.header : entry.header).seq <= previous.seq,
    );
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same page shape
    return { records, head: page.head.seq > previous.seq ? previous : page.head } as unknown as T;
  };
  return bounded;
}

async function verifiedPrevious(options: Options, capsule: RepairCapsule): Promise<LocalLog> {
  const previous = capsule.round.range.previous;
  const row = firstLocalLog(options.wasm, options.anchor);
  // 引継ぎのアンカーはキットのファイルのもの（P の recoverer なら P 以前）。P を越えるアンカーからは始めない。
  if (row.head.seq > previous.seq) throw new ApiFailure("conflict");
  await readLatest({ ...options, api: until(options.api, previous) }, row, 0, undefined, previous);
  invariant(sameHead(row.head, previous));
  return row;
}

function lastEpoch(entries: readonly RangeEntry[]): number {
  const last = entries.at(-1);
  invariant(last !== undefined);
  return last.kind === "record" ? last.record.header.epoch : last.info.epoch;
}

type Publish = ReturnType<ReturnType<LogRepairWasm["sealRepairCheckpoint"]>["publish"]>;

async function stage(
  api: ApiClient,
  epoch: number,
  publish: Publish,
  sealed: Pick<Checkpoint, "parts" | "wraps">,
): Promise<void> {
  const endpoint = `/v1/sync/epochs/${epoch}`;
  let reply: EpochStaged | undefined;
  for (const part of sealed.parts) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- parts are staged in order and bounded
    reply = await api.request<EpochStaged>("POST", `${endpoint}/parts`, part);
  }
  for (let start = 0; start < sealed.wraps.length; start += MAX_EPOCH_WRAPS_PER_REQUEST) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- wraps are staged in bounded batches
    reply = await api.request<EpochStaged>("POST", `${endpoint}/wraps`, {
      epoch,
      candidate: publish.candidate,
      member_version: publish.member_version,
      base: publish.base,
      wraps: sealed.wraps.slice(start, start + MAX_EPOCH_WRAPS_PER_REQUEST),
    });
  }
  invariant(
    reply !== undefined &&
      reply.candidate === publish.candidate &&
      reply.parts_received === sealed.parts.length &&
      reply.wraps_received === sealed.wraps.length,
  );
}

async function post(api: ApiClient, publish: Publish): Promise<SyncHead> {
  const head = await api.request<SyncHead>("POST", "/v1/sync/epochs", publish);
  invariant(u64(head.seq) && head.seq === publish.checkpoint.seq);
  return head;
}

/** 範囲・grant を検証し、候補を作って公開し、新しい世代を開いてこのブラウザの記録として保存する。 */
// oxlint-disable-next-line eslint/max-lines-per-function -- WASM handles stay paired with their release
export async function publishRepair(
  options: Options,
  kitKey: string,
  capsule: RepairCapsule,
): Promise<SyncHead> {
  const { wasm, api, key, accountId, signerKey } = options;
  const { round } = capsule;
  invariant(capsule.kitKey === kitKey && round.account_id === accountId);
  const previous = await verifiedPrevious(options, capsule);
  const { entries, head } = await rangeAfter(api, previous.head);
  if (!sameHead(head, round.range.head)) throw new ApiFailure("conflict");
  const anchor = wasm.TrustAnchor.fromBytes(previous.anchor);
  const range = (() => {
    try {
      return wasm.checkRepairRange(anchor, {
        boundary: {
          failed: round.range.failed,
          head: round.range.head,
          registration_version: round.registration_version,
        },
        entries,
        registrations: capsule.registrations,
      });
    } finally {
      anchor.free();
    }
  })();
  const repairRound = {
    store: round.store,
    repair_id: round.repair_id,
    generation: round.generation,
  };
  let retained = false;
  try {
    const checked = wasm.RecoveryGrant.fromBytes(capsule.grant);
    try {
      range.checkGrant(checked);
    } finally {
      checked.free();
    }
    const epoch = lastEpoch(entries) + 1;
    const members = [...capsule.browsers, ...capsule.kits];
    invariant(capsule.browsers.includes(key.publicKey));
    const sealed = wasm.sealRepairCheckpoint(
      key,
      wasm.EpochKeys.generate(accountId, BigInt(epoch)),
      {
        member_version: capsule.memberVersion,
        members,
        publishers: capsule.browsers,
        recoverers: capsule.kits,
        base: round.range.head,
        candidate: wasm.newCandidate(),
        created_at: api.now(),
        carried_tags: [],
        rules_id: currentSyncRules().rules_id,
      },
      capsule.state,
      wasm.RecoveryGrant.fromBytes(capsule.grant),
      capsule.salt,
    );
    const release = () => {
      sealed.free();
      range.free();
    };
    try {
      const publish = sealed.publish(wasm.newCandidate());
      const { parts, wraps } = sealed;
      await stage(api, epoch, publish, { parts, wraps });
      const checkpoint: Checkpoint = {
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
        parts,
        wraps,
      };
      const finish = async () => {
        const published = await post(api, publish);
        await saveRepaired(options, range, checkpoint, repairRound);
        return published;
      };
      try {
        return await finish();
      } catch (error) {
        if (!unconfirmed(error)) throw error;
        retained = true;
        let released = false;
        const once = () => {
          if (released) return;
          released = true;
          release();
        };
        throw new RepairUnconfirmed(async () => {
          const confirmed = await finish();
          once();
          return confirmed;
        }, once);
      }
    } finally {
      if (!retained) sealed.free();
    }
  } finally {
    if (!retained) range.free();
  }

  async function saveRepaired(
    { db }: Options,
    verified: typeof range,
    checkpoint: Checkpoint,
    pinned: typeof repairRound,
  ): Promise<void> {
    const wrap = checkpoint.wraps.find((item) => item.recipient_key === key.publicKey);
    invariant(wrap !== undefined);
    const opened = verified.open(key, checkpoint, pinned);
    try {
      const state = readCheckpoint(opened, checkpoint.info.base, signerKey);
      const next = opened.anchor();
      try {
        const row: LocalLog = {
          anchor: next.toBytes(),
          head: next.head,
          epoch: checkpoint.info.epoch,
          memberVersion: checkpoint.info.member_version,
          checkpoint: { candidate: checkpoint.info.candidate, head: next.head },
          members: opened.members,
          wrap,
          state,
          entries: new Map([
            [
              next.head.seq,
              {
                kind: "checkpoint",
                head: next.head,
                requests: new Map(),
                approvalRecords: new Map(),
                parent: checkpoint.info.base,
              },
            ],
          ]),
          ...(state.shared === undefined
            ? {}
            : { plaintextVersion: 2, history: new Map(state.shared.history) }),
        };
        const store = new LogStore(scope({ ...options, db }));
        if (!(await store.save(undefined, row))) throw new ApiFailure("conflict");
      } finally {
        next.free();
      }
    } finally {
      opened.free();
    }
  }
}
