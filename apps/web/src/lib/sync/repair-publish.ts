// oxlint-disable import/max-dependencies, eslint/max-lines -- N verifies the range, seals, uploads and stores in one place.
// F9 の N（docs/i6-log-repair.md の手順 5）。N は自分で P までの公開鎖と X〜H を読み、K の grant が同じ範囲・回・
// メンバーを拘束することを確かめてから候補を作る。端末一覧は使わない（公開まで RepairBrowser）。
import {
  currentSyncRules,
  MAX_EPOCH_WRAPS_PER_REQUEST,
  type EpochStaged,
  type LogRepairRound,
  type RepairEnrollment,
  type SyncHead,
} from "@rime/api-types";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import { readCheckpoint } from "./checkpoint.ts";
import { carriedApprovalIndex } from "./state.ts";
import type { PermissionLogOptions } from "./log.ts";
import { carriedTagIndex, firstLocalLog, readLatest, sameHead } from "./read.ts";
import type { RepairCapsule } from "./repair-capsule.ts";
import { loadRepairEvidence, removeRepairEvidence, saveRepairEvidence } from "./repair-evidence.ts";
import { rangeAfter, until, type RangeEntry } from "./repair-diagnosis.ts";
import { scope } from "./recovery.ts";
import { LogStore, type LocalLog } from "./store.ts";
import type { Checkpoint, LogRepairWasm } from "./wasm.ts";
import { invariant, u64 } from "./wire.ts";

type Options = PermissionLogOptions & { wasm: LogRepairWasm };

/**
 * H+1 を保存した後、回の証拠を消す前に行う後片付け（N の登録の完了）。何度行っても同じ結果になる書込みにする。
 * 証拠は最後に消す。途中で止まっても（期限・リースの終わり）証拠が残り、開き直しの `resumeRepair` が同じ順で
 * 後片付けを終えてから証拠を消す（t387 の高）。
 */
export type RepairSettle = () => Promise<void>;

/** 公開した回と候補。 */
export interface RepairPublished {
  round: LogRepairRound;
  candidate: string;
}

/**
 * L129: 公開の要求の結果を確かめられない（503・通信の途絶）。同じ公開の本文の再送だけを許し、新しい候補は作らない。
 * `retry` は同じ本文を送り直し、確定を確かめたら新しい世代を保存する。使わなくなったら `release`。
 */
export class RepairUnconfirmed extends ApiFailure {
  constructor(
    readonly retry: () => Promise<SyncHead>,
    readonly release: () => void,
    /** この公開の回と候補（`resumeRepair` が、証拠を消した後の完了を保存済みの記録から確かめるため）。 */
    readonly published?: RepairPublished,
  ) {
    super("unavailable");
    this.name = "RepairUnconfirmed";
  }
}

function unconfirmed(error: unknown): boolean {
  return error instanceof ApiFailure && (error.code === "unavailable" || error.code === "network");
}

async function verifiedPrevious(options: Options, previous: SyncHead): Promise<LocalLog> {
  const row = firstLocalLog(options.wasm, options.anchor);
  // 引継ぎのアンカーはキットのファイルのもの（P の recoverer なら P 以前）。P を越えるアンカーからは始めない。
  if (row.head.seq > previous.seq) throw new ApiFailure("conflict");
  await readLatest({ ...options, api: until(options.api, previous) }, row, 0, undefined, previous);
  invariant(sameHead(row.head, previous));
  return row;
}

function verifiedRange(
  wasm: LogRepairWasm,
  previous: LocalLog,
  round: LogRepairRound,
  entries: RangeEntry[],
  registrations: RepairEnrollment[],
) {
  const anchor = wasm.TrustAnchor.fromBytes(previous.anchor);
  try {
    return wasm.checkRepairRange(anchor, {
      boundary: {
        failed: round.range.failed,
        head: round.range.head,
        registration_version: round.registration_version,
      },
      entries,
      registrations,
    });
  } finally {
    anchor.free();
  }
}

const pinnedRound = (round: LogRepairRound) => ({
  store: round.store,
  repair_id: round.repair_id,
  generation: round.generation,
});

/**
 * 復旧版の H+1 を検証済みの範囲で開き、この端末の記録として保存する。既に H+1 以後を保存していれば何もしない
 * （保存と証拠の削除の間の再起動でも同じ結果）。
 */
// oxlint-disable-next-line eslint/max-lines-per-function -- the opened checkpoint and anchor are released in the same scope
async function saveRepaired(
  options: Options,
  verified: ReturnType<typeof verifiedRange>,
  checkpoint: Checkpoint,
  round: LogRepairRound,
): Promise<void> {
  const { key, signerKey } = options;
  const store = new LogStore(scope(options));
  const saved = await store.read();
  if (saved !== undefined && saved.head.seq >= checkpoint.header.seq) return;
  const wrap = checkpoint.wraps.find((item) => item.recipient_key === key.publicKey);
  invariant(wrap !== undefined);
  const opened = verified.open(key, checkpoint, pinnedRound(round));
  try {
    const state = readCheckpoint(
      opened,
      checkpoint.info.base,
      signerKey,
      checkpoint.header.rules_id,
    );
    // 通常の読取りと同じく、公開した持ち越しの印を本文と照合して索引にする（tag_taken の照合に使う）。
    const index = carriedTagIndex(options, state, wrap, opened.carriedTags);
    const next = opened.anchor();
    try {
      const anchor = next.toBytes();
      const row: LocalLog = {
        anchor,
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
              ...index,
              parent: checkpoint.info.base,
            },
          ],
        ]),
        ...(state.shared === undefined
          ? {}
          : { plaintextVersion: 2, history: new Map(state.shared.history) }),
        // N の最初の行は、自分で公開した H+1。これを最新の復旧の ID にする（越えた読み手の行と同じ。設定の写しの束縛）。
        repair: { ...next.head },
        // この端末が新しい端末やキットに渡す起点（P 以前のペアリングのアンカーの代わり。head は `repair`）。
        repairAnchor: anchor.slice(),
      };
      if (!(await store.save(saved === undefined ? undefined : saved.head, row)))
        throw new ApiFailure("conflict");
    } finally {
      next.free();
    }
  } finally {
    opened.free();
  }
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

/**
 * H+1 の持ち越しの印。通常の公開と同じく、作り直した状態に残る確定の履歴（と承認の記録）の印を新しい世代の鍵で
 * 求める。どの読み手も H+1 を通常の経路と同じ本文・タグの検証（read.ts の applyCheckpoint）に通すため（R-c2）。
 */
function repairedCarriedTags(
  keys: Parameters<typeof carriedApprovalIndex>[0],
  plain: Uint8Array,
  base: SyncHead,
  signerKey: string | undefined,
): string[] {
  const state = readCheckpoint(
    { state: plain.slice(), provisionalCount: 0, provisionalAt() {} },
    base,
    signerKey,
  );
  invariant(state.requests.size === 0 && state.pending.size === 0);
  return [...carriedApprovalIndex(keys, state).keys()];
}

/** 範囲・grant を検証し、候補を作って公開し、新しい世代を開いてこのブラウザの記録として保存する。 */
// oxlint-disable-next-line eslint/max-lines-per-function -- WASM handles stay paired with their release
export async function publishRepair(
  options: Options,
  kitKey: string,
  capsule: RepairCapsule,
  settle: RepairSettle,
): Promise<SyncHead> {
  const { wasm, api, key, accountId } = options;
  const { round } = capsule;
  invariant(capsule.kitKey === kitKey && round.account_id === accountId);
  const previous = await verifiedPrevious(options, round.range.previous);
  const { entries, head } = await rangeAfter(api, previous.head);
  if (!sameHead(head, round.range.head)) throw new ApiFailure("conflict");
  const range = verifiedRange(wasm, previous, round, entries, capsule.registrations);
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
    const keys = wasm.EpochKeys.generate(accountId, BigInt(epoch));
    let carriedTags: string[];
    try {
      carriedTags = repairedCarriedTags(keys, capsule.state, round.range.head, options.signerKey);
    } catch (error) {
      keys.free();
      throw error;
    }
    const sealed = wasm.sealRepairCheckpoint(
      key,
      keys,
      {
        member_version: capsule.memberVersion,
        members,
        publishers: capsule.browsers,
        recoverers: capsule.kits,
        base: round.range.head,
        candidate: wasm.newCandidate(),
        created_at: api.now(),
        carried_tags: carriedTags,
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
      // 公開の要求の前に回の証拠を耐久化する（公開の後・保存の前に失われても resumeRepair で H+1 を保存できる）。
      const evidence = { origin: api.origin, device: key.publicKey };
      await saveRepairEvidence(options.db, evidence.origin, evidence.device, {
        round,
        registrations: capsule.registrations,
        kitKey,
        candidate: publish.candidate,
      });
      const finish = async () => {
        const published = await post(api, publish);
        await saveRepaired(options, range, checkpoint, round);
        await settle();
        await removeRepairEvidence(options.db, evidence.origin, evidence.device);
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
        throw new RepairUnconfirmed(
          async () => {
            const confirmed = await finish();
            once();
            return confirmed;
          },
          once,
          { round: structuredClone(round), candidate: publish.candidate },
        );
      }
    } finally {
      if (!retained) sealed.free();
    }
  } finally {
    if (!retained) range.free();
  }
}

export type RepairResume = "none" | "saved" | "unpublished";

/** この端末の検証済みの記録の最新の checkpoint が、同じ回の H+1・同じ候補か。 */
async function savedRepaired(options: Options, { round, candidate }: RepairPublished) {
  if (round.account_id !== options.accountId) return false;
  const saved = await new LogStore(scope(options)).read();
  return (
    saved?.checkpoint?.candidate === candidate &&
    saved.checkpoint.head.seq === round.range.head.seq + 1 &&
    saved.head.seq >= saved.checkpoint.head.seq
  );
}

/**
 * 保存した回の証拠から再開する（R-c 節の試験 14）。ログに同じ回・同じ候補の H+1 があれば、P まで読み直して
 * 範囲を検証し、H+1 を開いて保存し、後片付け（`settle`）を終えてから証拠を消す。H+1 を保存済みでも後片付けから
 * やり直す。H+1 が無ければ証拠を残して `unpublished`（L73 の汎用の表示のまま）。
 */
export async function resumeRepair(
  options: Options,
  kitKey: string,
  settle: RepairSettle,
  published?: RepairPublished,
): Promise<RepairResume> {
  const { wasm, api, db, key } = options;
  const evidence = await loadRepairEvidence(db, api.origin, key.publicKey);
  if (evidence === undefined) {
    // 直し 2（t387-2 の中）: 証拠の削除が確定した後に期限が来ると、再送は AbortError でも片付けは終わっている。
    // 証拠は H+1 の保存と登録の完了の後にしか消えないので、この端末の検証済みの記録の H+1 が同じ回・同じ候補なら
    // 完了と確かめる（登録の完了はやり直しても同じ）。合わなければ何も断定しない（L73）。
    if (published === undefined || !(await savedRepaired(options, published))) return "none";
    await settle();
    return "saved";
  }
  const { round, registrations, candidate } = evidence;
  if (evidence.kitKey !== kitKey || round.account_id !== options.accountId)
    throw new ApiFailure("conflict");
  const saved = await new LogStore(scope(options)).read();
  if (saved === undefined || saved.head.seq <= round.range.head.seq) {
    const previous = await verifiedPrevious(options, round.range.previous);
    // 保存した回の証拠の範囲（P の後〜H+1）だけを読む（直し 2 の中 3）。
    const { entries } = await rangeAfter(api, previous.head, round.range.head.seq + 1);
    const inRange = entries.slice(0, round.range.head.seq - previous.head.seq);
    const next = entries[inRange.length];
    if (next === undefined) return "unpublished";
    if (next.kind !== "checkpoint" || next.info.candidate !== candidate)
      throw new ApiFailure("conflict");
    const range = verifiedRange(wasm, previous, round, inRange, registrations);
    try {
      const { header, info, parts, wraps } = next;
      await saveRepaired(options, range, { header, info, parts, wraps }, round);
    } finally {
      range.free();
    }
  }
  await settle();
  await removeRepairEvidence(db, api.origin, key.publicKey);
  return "saved";
}
