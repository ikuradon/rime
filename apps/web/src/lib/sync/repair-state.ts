// F9 の作り直す状態（docs/i6-log-repair.md「権限と一回性」）。P の検証済みの状態を上限にし、
// 既存のアプリの自動許可・保留・短時間許可をすべて閉じる。P までの block と、X〜H のうち同じ世代で
// 開けて読めた block だけを引き継ぐ。読めない記録からは何も採らない（分からない許可は戻さない）。
import type { SyncHead, SyncKeyWrap, SyncRecord } from "@rime/api-types";
import type { DeviceKey } from "../account/wasm.ts";
import { checkpointState, writableCheckpointVersion } from "./checkpoint.ts";
import type { ClientState } from "./permission-state.ts";
import { emptySharedState } from "./shared-state.ts";
import { emptyState, type State } from "./state.ts";
import type { LogRecord } from "./types.ts";
import type { SyncWasm } from "./wasm.ts";
import { readVersionedLogRecord, updateRequired } from "./wire.ts";

const noPermissions = { methods: [], kinds: [] };

function blockOf(record: LogRecord): string | undefined {
  if (record.kind === "restrict" && record.effect.kind === "block") return record.client;
  if (record.kind === "decision" && record.effect?.kind === "block") return record.client;
  return undefined;
}

/** 開けて読めた記録が block ならその相手。読めない記録は、広げる根拠にも縮める根拠にも使わない。 */
function readBlock(
  open: () => ReturnType<SyncWasm["openRecord"]>,
  signerKey: string | undefined,
): string | undefined {
  try {
    const opened = open();
    try {
      return blockOf(readVersionedLogRecord(opened.plaintext, signerKey).record);
    } finally {
      opened.free();
    }
  } catch {
    return undefined;
  }
}

/** P の世代の鍵で X〜H を一件ずつ開き、読めた block の位置を集める。開けない・読めないものは捨てる。 */
export function readableBlocks(
  wasm: SyncWasm,
  device: DeviceKey,
  accountId: string,
  previous: {
    anchor: Uint8Array;
    epoch: number;
    members: string[] | undefined;
    wrap: SyncKeyWrap | undefined;
  },
  records: readonly SyncRecord[],
  signerKey?: string,
): Map<string, number> {
  const blocks = new Map<string, number>();
  const { wrap, members } = previous;
  if (wrap === undefined || members === undefined) return blocks;
  const keys = wasm.openWrap(device, accountId, wrap);
  let anchor = wasm.TrustAnchor.fromBytes(previous.anchor);
  try {
    for (const record of records) {
      // 次の世代の記録は、この鍵では開けない（その世代の平文は採らない）。
      if (record.header.epoch !== previous.epoch) break;
      const after: SyncHead = anchor.head;
      const next = anchor.extend([record.header], members);
      anchor.free();
      anchor = next;
      const client = readBlock(() => wasm.openRecord(keys, after, members, record), signerKey);
      if (client !== undefined) blocks.set(client, record.header.seq);
    }
  } finally {
    anchor.free();
    keys.free();
  }
  return blocks;
}

/** 復旧の候補の状態。返す State は新しいオブジェクトで、`previous` は変えない。 */
export function repairedState(
  previous: State,
  blocks: ReadonlyMap<string, number>,
  base: SyncHead,
): State {
  if (previous.shared?.policy !== undefined) throw updateRequired;
  const state = emptyState();
  for (const [key, client] of previous.clients) {
    const blockSeq = blocks.get(key);
    const next: ClientState = {
      connected: false,
      connectionSeq: client.connectionSeq,
      blocked: client.blocked || blockSeq !== undefined,
      blockSeq: blockSeq ?? client.blockSeq,
      permissions: noPermissions,
      permissionSeq: client.permissionSeq,
      narrowingSeq: base.seq,
    };
    state.clients.set(key, next);
  }
  for (const [key, seq] of blocks) {
    if (state.clients.has(key)) continue;
    state.clients.set(key, {
      connected: false,
      connectionSeq: 0,
      blocked: true,
      blockSeq: seq,
      permissions: noPermissions,
      permissionSeq: 0,
      narrowingSeq: base.seq,
    });
  }
  if (previous.shared !== undefined) {
    // 確定済みの結果（履歴）は残し、承認待ち・選択・一回だけの許可・未確定の候補は閉じる。
    const shared = emptySharedState();
    for (const [id, row] of previous.shared.history) shared.history.set(id, row);
    if (previous.shared.unreconciled !== undefined)
      shared.unreconciled = new Set(previous.shared.unreconciled);
    state.shared = shared;
  }
  return state;
}

/** 候補の平文。通常の公開と同じ版の規則で書く（API 2 なら checkpoint v3）。 */
export function repairedCheckpoint(state: State, protocol: 1 | 2): Uint8Array {
  const version = writableCheckpointVersion(protocol, { state });
  return checkpointState(state, [], version);
}
