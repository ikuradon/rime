// oxlint-disable eslint/max-lines, import/max-dependencies -- public chain, record, and checkpoint verification share the same reader
import {
  currentSyncRules,
  knownSyncRules,
  type EpochPart,
  type SyncEntry,
  type SyncHead,
  type SyncKeyWraps,
  type SyncRecords,
} from "@rime/api-types";
import type { DeviceKey } from "../account/wasm.ts";
import type { ApiClient } from "../api/client.ts";
import { ApiFailure } from "../api/error.ts";
import { readCheckpoint, verifyPolicySigner } from "./checkpoint.ts";
import { verifyCiphertext } from "./ciphertext.ts";
import { RepairReregister } from "./failure.ts";
import { StaleRecoveryHead } from "./recovery-capsule.ts";
import {
  applyRecord,
  carriedApprovalIndex,
  carriedIndex,
  emptyState,
  recordTags,
} from "./state.ts";
import type { LocalLog, VerifiedEntry } from "./store.ts";
import type {
  Checkpoint,
  OpenedCheckpoint,
  PublishedRepairBoundary,
  RepairEntry,
  RepairObservation,
  SyncWasm,
  TrustAnchor,
} from "./wasm.ts";
import { hex, invariant, readVersionedLogRecord, u64 } from "./wire.ts";

export function sameHead(a: SyncHead, b: SyncHead): boolean {
  return a.seq === b.seq && a.hash === b.hash;
}

export interface Reader {
  api: ApiClient;
  key: DeviceKey;
  accountId: string;
  wasm: SyncWasm;
  /** Account's verified B key, when this reader has an activated identity. */
  signerKey?: string;
}

export function firstLocalLog(wasm: SyncWasm, bytes: Uint8Array): LocalLog {
  const anchor = wasm.TrustAnchor.fromBytes(bytes);
  try {
    const head = anchor.head;
    return {
      anchor: bytes,
      head,
      // With just a pairing anchor, the first applicable record identifies its epoch.
      epoch: head.seq === 0 ? 0 : -1,
      members: undefined,
      wrap: undefined,
      state: head.seq === 0 ? emptyState() : undefined,
      entries: new Map(),
    };
  } finally {
    anchor.free();
  }
}

/**
 * アンカーの位置の checkpoint が公開済みの復旧版（H+1）か（L149・L150）。サーバから取った checkpoint を core の
 * `repairAtHead` で検証し、ID は WASM の返り値からだけ採る（ヘッダの hash がアンカーの head に結ばれ、公開の検証を
 * 通ったときだけ復旧版と返る）。普通の checkpoint なら undefined。位置 0（最初の端末のアンカー）は checkpoint が
 * 無いので取りに行かない。検証できない（通信の失敗・不正な応答）ときは例外（復旧版とも、そうでないとも言わない）。
 * `records: "ordinary"`（L150 の最初の行だけ）: サーバがアンカーの位置を記録と言えば、検証せずに復旧版でない
 * （undefined）とする。記録のヘッダをアンカーの head に結ぶ口が WASM に無いので、この答えは確かめられない。復旧版は
 * checkpoint なので、正直なサーバでは記録の位置のアンカーは復旧版でない。偽るサーバは新しい端末の ID を消せる
 * （L150 の前と同じ。docs/i6-log-repair.md の「権限と一回性」）。4.7 の受け手（L149）は今のまま記録を拒む。
 */
export async function anchorRepair(
  { wasm, api }: Pick<Reader, "wasm" | "api">,
  anchor: TrustAnchor,
  records: "refuse" | "ordinary" = "refuse",
): Promise<SyncHead | undefined> {
  const { head } = anchor;
  if (head.seq === 0) return undefined;
  const page = await api.request<SyncRecords>("GET", `/v1/sync/records/after/${head.seq - 1}`);
  invariant(Array.isArray(page.records));
  const entry = page.records[0];
  if (records === "ordinary" && entry?.kind === "record" && entry.record.header.seq === head.seq)
    return undefined;
  invariant(entry?.kind === "checkpoint" && entry.header.seq === head.seq);
  wasm.checkCheckpointInfo(entry.checkpoint);
  const checkpoint = await fetchCheckpoint(api, entry.header, entry.checkpoint);
  const repaired = anchor.repairAtHead(checkpoint);
  return repaired === undefined ? undefined : { seq: repaired.seq, hash: repaired.hash };
}

/**
 * 保存済みの行が無い端末の最初の行（L150）。`firstLocalLog` に加えて、アンカーが公開済みの復旧の H+1 なら、その H+1 を
 * 最新の復旧の ID にする（`anchorRepair`）。通常の追加（QR・キットの画面）で H+1 のアンカーの端末から入った端末は、
 * アンカーの後から読むので自分では H+1 を越えない。この ID が無いと、その端末の行と写しは「復旧を越えていない」ものに
 * なる（docs/i6-log-repair.md の「権限と一回性」）。読み始める前に置くので、この後の読取りが越えた、より新しい復旧の
 * ID はそのまま上書きする。checkpoint を検証できなければ例外で、行を作らない（保存せず、次の読取りで確かめ直す。
 * L73）。サーバがアンカーの位置を記録と言うときは、確かめずに ID 無し（`anchorRepair` の `records`）。
 */
export async function firstReadLog(
  reader: Pick<Reader, "wasm" | "api">,
  bytes: Uint8Array,
): Promise<LocalLog> {
  const row = firstLocalLog(reader.wasm, bytes);
  const anchor = reader.wasm.TrustAnchor.fromBytes(bytes);
  try {
    const repair = await anchorRepair(reader, anchor, "ordinary");
    if (repair !== undefined) {
      invariant(sameHead(repair, row.head));
      markRepair(reader.wasm, row, bytes);
    }
  } finally {
    anchor.free();
  }
  return row;
}

/**
 * 行の最新の復旧の ID（`repair`）を、その位置のアンカーと一緒に置く。ID はアンカーの head から採るので、
 * `repairAnchor` の head は常に `repair` と同じ（新しい端末やキットに渡すアンカーの選び方の前提。
 * docs/i6-log-repair.md の「新しい端末とキットに渡すアンカー」）。
 */
export function markRepair(
  wasm: Pick<SyncWasm, "TrustAnchor">,
  row: LocalLog,
  bytes: Uint8Array,
): void {
  const anchor = wasm.TrustAnchor.fromBytes(bytes);
  try {
    row.repair = { ...anchor.head };
    row.repairAnchor = bytes.slice();
  } finally {
    anchor.free();
  }
}

/** 越えた公開済みの復旧の H+1（R-c）。キットの 4.7 の offer と F9 の K→N の封入に、この位置のアンカーを使う。 */
export interface CrossedRepair {
  head: SyncHead;
  anchor: Uint8Array;
}

/** X の観測の結果（docs/i6-log-repair.md「X の失敗の契約」）。`observed` 以外は観測を作らない。 */
export type Observed =
  | { kind: "observed"; observation: RepairObservation; entry: RepairEntry }
  /** 公開の適合（鎖・署名・書込み資格・暗号文や部品・封の root）に落ちた。 */
  | { kind: "public" }
  /** 規則の印が無い、または別の系列。 */
  | { kind: "rules" }
  /** 再取得で内容が違う、X を取得できない。 */
  | { kind: "unstable" }
  /** X の世代の、本文で裏を取れた自分の封が無い（鍵違いを排除できない）。 */
  | { kind: "key" }
  /** 現行の規則で X を読めた。 */
  | { kind: "readable" };

/** 読取りが越えた H+1 と、越えられずに止まった位置（呼び手が渡したときだけ記録する）。 */
export interface RepairTrace {
  crossed: CrossedRepair[];
  /** X で止まった。P の行（読み手の行とは別の、変えていない複製）と観測の結果。 */
  stopped?: { previous: LocalLog; observed: Observed };
}

/**
 * 最新まで読む。X で止まった読み手は、公開済みの復旧の H+1 を R-c の口で越えて続ける（docs/i6-log-repair.md の R-c2）。
 * 越えられなければ、元の失敗をそのまま投げる。`requiredHead` は P・H+1・その後なら厳密に照合し、越えた範囲（X〜H）の
 * 内部なら拒否する。`trace` には越えた H+1 と、止まった位置の観測を記録する。
 */
export async function readLatest(
  reader: Reader,
  row: LocalLog,
  minimumSeq: number,
  expectedHead?: SyncHead,
  requiredHead?: SyncHead,
  trace?: RepairTrace,
): Promise<void> {
  await readPages(reader, row, minimumSeq, expectedHead, requiredHead, trace ?? { crossed: [] });
}

// oxlint-disable-next-line eslint/max-lines-per-function, eslint/max-statements -- the pinned page walk keeps the repair restart beside its invariants
async function readPages(
  reader: Reader,
  row: LocalLog,
  minimumSeq: number,
  expectedHead: SyncHead | undefined,
  requiredHead: SyncHead | undefined,
  /** 無ければ越えない（P の複製を読み直すときだけ）。 */
  trace?: RepairTrace,
): Promise<void> {
  invariant(u64(minimumSeq));
  verifyPendingSigner(row, reader.signerKey);
  // 観測と越えたあとの読取りは、この複製（読み始め、または直前に越えた H+1）から P を作り直す。
  let start = trace === undefined ? undefined : structuredClone(row);
  // 読取りを始めた位置とその由来（保存済みの head か、アンカーだけか）。再登録の案内の対象の判定に使う。
  const initial: ReadStart = { head: { ...row.head }, anchorOnly: anchorOnly(row) };
  let advertised = row.head;
  let proved = requiredHead === undefined || sameHead(row.head, requiredHead);
  for (;;) {
    // Each page is pinned to the verified end of the preceding page.
    /* oxlint-disable eslint/no-await-in-loop */
    const page = await reader.api.request<SyncRecords>(
      "GET",
      `/v1/sync/records/after/${row.head.seq}`,
    );
    invariant(
      u64(page.head.seq) &&
        hex(page.head.hash) &&
        Array.isArray(page.records) &&
        page.records.length <= 256,
    );
    invariant(page.head.seq >= advertised.seq);
    if (page.head.seq === advertised.seq) invariant(sameHead(page.head, advertised));
    advertised = page.head;
    let restart = false;
    for (const entry of page.records) {
      invariant(row.head.seq < advertised.seq);
      // 失敗した読取りは行を途中まで変えうるので、P はこの位置で控える。
      const before = { ...row.head };
      try {
        await readEntry(reader, row, entry);
      } catch (error) {
        if (error instanceof RepairMet) metRepair(error, initial);
        if (start === undefined || trace === undefined || !repairable(error)) throw error;
        const previous = await pristine(reader, start, before);
        const repaired = await crossRepair(reader, previous, entry, trace);
        // oxlint-disable-next-line typescript/only-throw-error -- the reader's own failure is kept unchanged
        if (repaired === undefined) throw error;
        // X〜H の内部の head は検証済みの状態を持てない（止まる）。
        invariant(
          requiredHead === undefined ||
            proved ||
            requiredHead.seq <= previous.head.seq ||
            requiredHead.seq >= repaired.head.seq,
        );
        adopt(row, repaired);
        // 越えた H+1 を、この端末が確かめた最新の復旧の ID にする（設定の写しの束縛。「権限と一回性」）。
        // その位置のアンカーも残す（この端末が新しい端末やキットに渡す起点）。
        markRepair(reader.wasm, row, row.anchor);
        invariant(row.repair !== undefined && sameHead(row.repair, row.head));
        start = structuredClone(row);
        trace.crossed.push({ head: { ...row.head }, anchor: row.anchor.slice() });
        restart = true;
      }
      if (requiredHead !== undefined && sameHead(row.head, requiredHead)) proved = true;
      if (restart) break;
    }
    if (restart) continue;
    if (row.head.seq === advertised.seq) {
      invariant(sameHead(row.head, advertised) && row.head.seq >= minimumSeq);
      if (expectedHead && !sameHead(row.head, expectedHead)) throw new StaleRecoveryHead();
      invariant(proved);
      return;
    }
    invariant(page.records.length > 0);
    /* oxlint-enable eslint/no-await-in-loop */
  }
}

function verifyPendingSigner(row: LocalLog, signerKey: string | undefined): void {
  if (signerKey === undefined) return;
  if (row.state !== undefined) verifyPolicySigner(row.state, signerKey);
  // Check unresolved approvals cached by a reader that did not have B.
  for (const { record, version } of row.state?.pending.values() ?? []) {
    if (version === 3 && record.kind === "approve_session")
      invariant(record.signerKey === signerKey);
  }
}

async function readEntry(reader: Reader, row: LocalLog, entry: SyncEntry): Promise<void> {
  switch (entry.kind) {
    case "record":
      readRecord(reader, row, entry.record);
      return;
    case "checkpoint":
      invariant(
        entry.header.rules_id === undefined || knownSyncRules(entry.header.rules_id) !== undefined,
      );
      await readEpoch(reader, row, entry);
      return;
    default:
      throw new Error("unknown permission log entry");
  }
}

function readRecord(
  reader: Reader,
  row: LocalLog,
  record: Extract<SyncEntry, { kind: "record" }>["record"],
): void {
  const { wasm, accountId } = reader;
  const { header } = record;
  invariant(
    header.account_id === accountId &&
      u64(header.epoch) &&
      u64(header.seq) &&
      u64(header.created_at) &&
      (header.rules_id === undefined || knownSyncRules(header.rules_id) !== undefined),
  );
  if (row.epoch !== -1) invariant(header.epoch === row.epoch);
  const anchor = wasm.TrustAnchor.fromBytes(row.anchor);
  try {
    const next = anchor.extend([header], row.members);
    try {
      if (row.wrap && row.state && row.members) {
        openOrdinary(reader, row, record, next.head);
      } else {
        verifyCiphertext(record);
      }
      row.head = next.head;
      row.anchor = next.toBytes();
      row.epoch = header.epoch;
    } finally {
      next.free();
    }
  } finally {
    anchor.free();
  }
}

function openOrdinary(
  { wasm, key, accountId, signerKey }: Reader,
  row: LocalLog,
  record: Extract<SyncEntry, { kind: "record" }>["record"],
  head: SyncHead,
): void {
  const { wrap, members, state } = row;
  invariant(wrap !== undefined && members !== undefined && state !== undefined);
  const keys = wasm.openWrap(key, accountId, wrap);
  try {
    const opened = wasm.openRecord(keys, row.head, members, record);
    try {
      const { record: plain, version } = readVersionedLogRecord(
        opened.plaintext,
        signerKey,
        record.header.rules_id,
      );
      invariant(sameHead(opened.head, head));
      const tags = recordTags(keys, plain);
      invariant(equalTags(tags, record.header.unique_tags));
      applyRecord(
        state,
        plain,
        record.header.seq,
        record.header.created_at,
        record.header.author_key,
        version,
        record.header.rules_id,
      );
      if (version === 3) verifyPolicySigner(state, signerKey);
      if (plain.kind === "confirm") {
        const history = state.shared?.history.get(plain.jobId);
        if (history !== undefined) (row.history ??= new Map()).set(plain.jobId, history);
      }
      row.entries.set(record.header.seq, {
        kind: "record",
        record: plain,
        tags,
        parent: { seq: row.head.seq, hash: row.head.hash },
      });
      row.plaintextVersion = Math.max(row.plaintextVersion ?? 1, version);
    } finally {
      opened.free();
    }
  } finally {
    keys.free();
  }
}

async function readEpoch(
  reader: Reader,
  row: LocalLog,
  { header, checkpoint: info }: Extract<SyncEntry, { kind: "checkpoint" }>,
): Promise<void> {
  const { api, wasm, key, accountId } = reader;
  invariant(
    header.account_id === accountId &&
      header.seq === row.head.seq + 1 &&
      sameHead(info.base, row.head) &&
      u64(header.epoch) &&
      header.epoch === info.epoch &&
      u64(info.member_version),
  );
  wasm.checkCheckpointInfo(info);
  const checkpoint = await fetchCheckpoint(api, header, info);
  const { wraps } = checkpoint;
  const anchor = wasm.TrustAnchor.fromBytes(row.anchor);
  try {
    const wrap = wraps.find((item) => item.recipient_key === key.publicKey);
    if (wrap) {
      const opened = ordinary(anchor, checkpoint, () => anchor.open(key, checkpoint));
      try {
        applyCheckpoint(reader, row, checkpoint, wrap, opened);
        // 厳密な後続の照合のために、チェックポイントの親（base）を持つ。
        const entry = row.entries.get(header.seq);
        if (entry?.kind === "checkpoint")
          entry.parent = { seq: info.base.seq, hash: info.base.hash };
      } finally {
        opened.free();
      }
    } else {
      // An epoch before pairing can authenticate the history publicly.
      // A device outside the latest epoch has no usable policy state.
      const next = ordinary(anchor, checkpoint, () => anchor.follow(checkpoint));
      try {
        row.head = next.head;
        row.anchor = next.toBytes();
        row.state = undefined;
        row.wrap = undefined;
        row.members = wraps.map((item) => item.recipient_key);
      } finally {
        next.free();
      }
    }
    finishEpoch(row, checkpoint);
  } finally {
    anchor.free();
  }
}

function finishEpoch(row: LocalLog, { info }: Checkpoint): void {
  // Keep the previous epoch's collision records for in-flight POSTs.
  const lastCheckpoint = row.checkpoint?.head.seq ?? 0;
  for (const seq of row.entries.keys()) {
    if (seq < lastCheckpoint) row.entries.delete(seq);
  }
  row.epoch = info.epoch;
  row.memberVersion = info.member_version;
  row.checkpoint = { candidate: info.candidate, head: row.head };
}

export async function fetchCheckpoint(
  api: ApiClient,
  header: Checkpoint["header"],
  info: Checkpoint["info"],
): Promise<Checkpoint> {
  const endpoint = `/v1/sync/checkpoints/${header.seq}`;
  const parts: EpochPart[] = [];
  const window = 8;
  for (let start = 0; start < info.part_count; start += window) {
    const length = Math.min(window, info.part_count - start);
    // Bound concurrent requests on a locked phone.
    /* oxlint-disable eslint/no-await-in-loop */
    parts.push(
      ...(await Promise.all(
        Array.from({ length }, (_, i) =>
          checkpointPiece<EpochPart>(api, `${endpoint}/parts/${start + i}`),
        ),
      )),
    );
  }
  /* oxlint-enable eslint/no-await-in-loop */
  const { wraps } = await checkpointPiece<SyncKeyWraps>(api, `${endpoint}/wraps`);
  invariant(Array.isArray(wraps) && wraps.length === info.wrap_count);

  return { header, info, parts, wraps };
}

async function checkpointPiece<T>(api: ApiClient, target: string): Promise<T> {
  try {
    return await api.request<T>("GET", target);
  } catch (error) {
    invariant(!(error instanceof ApiFailure && error.code === "not_found"));
    throw error;
  }
}

/**
 * 開いた checkpoint の本文から、持ち越しの印の索引を作り、署名済みの持ち越しの印と同じことを確かめる（通常の読取りと
 * F9 の N の保存が共有する。`tag_taken` の照合はこの索引を使う）。
 */
export function carriedTagIndex(
  { wasm, key, accountId }: Pick<Reader, "wasm" | "key" | "accountId">,
  state: NonNullable<LocalLog["state"]>,
  wrap: NonNullable<LocalLog["wrap"]>,
  carriedTags: readonly string[],
): Required<Pick<Extract<VerifiedEntry, { kind: "checkpoint" }>, "requests" | "approvalRecords">> {
  const keys = wasm.openWrap(key, accountId, wrap);
  try {
    const requests = carriedIndex(keys, state.requests.values());
    const approvalRecords = carriedApprovalIndex(keys, state);
    invariant(
      equalTags([...requests.keys(), ...approvalRecords.keys()].toSorted(), carriedTags.toSorted()),
    );
    return { requests, approvalRecords };
  } finally {
    keys.free();
  }
}

function applyCheckpoint(
  { wasm, key, accountId, signerKey }: Reader,
  row: LocalLog,
  { header, info }: Checkpoint,
  wrap: NonNullable<LocalLog["wrap"]>,
  opened: OpenedCheckpoint,
): void {
  const state = readCheckpoint(opened, info.base, signerKey, header.rules_id);
  const { requests, approvalRecords } = carriedTagIndex(
    { wasm, key, accountId },
    state,
    wrap,
    opened.carriedTags,
  );
  const next = opened.anchor();
  try {
    row.head = next.head;
    row.anchor = next.toBytes();
  } finally {
    next.free();
  }
  row.entries.set(header.seq, { kind: "checkpoint", head: row.head, requests, approvalRecords });
  row.state = state;
  if (state.shared !== undefined) {
    row.plaintextVersion = Math.max(
      row.plaintextVersion ?? 1,
      state.shared.policy === undefined ? 2 : 3,
    );
    const history = (row.history ??= new Map());
    for (const [id, candidate] of state.shared.history) {
      const previous = history.get(id);
      invariant(
        previous === undefined ||
          (previous.originSeq === candidate.originSeq &&
            previous.author === candidate.author &&
            previous.occurredAt === candidate.occurredAt),
      );
      history.set(id, candidate);
    }
  }
  row.wrap = wrap;
  row.members = opened.members;
}

function equalTags(first: string[], second: string[]): boolean {
  return first.length === second.length && first.every((tag, i) => tag === second[i]);
}

// ---- R-c: 公開済みの復旧の H+1 を越える（docs/i6-log-repair.md の R-c、R-c2） ----

/** X〜H の上限（R-b の K の診断と同じ）。探索もこれを超えたら止まる。 */
export const MAX_REPAIR_ENTRIES = 4096;
/** 上限の値。製品は変えない。試験だけが境目を小さな範囲で確かめるために縮める。 */
export const repairLimits = { entries: MAX_REPAIR_ENTRIES };

const repairEvidence = "repair checkpoint needs independently verified repair evidence";

/** 印が無いか、配布した規則の印（H+1 の checkpoint のヘッダ）。 */
function knownMark(id: string | undefined): boolean {
  return id === undefined || knownSyncRules(id) !== undefined;
}

/** 通常の経路で、公開の検査を通った復旧版の H+1 に出会った。境界は自分のアンカーで検証した grant の P・X・H。 */
class RepairMet extends Error {
  constructor(
    readonly boundary: PublishedRepairBoundary,
    readonly original: unknown,
  ) {
    super("published log repair met on the ordinary path");
    this.name = "RepairMet";
  }
}

/**
 * 通常の follow／open が復旧版の H+1 を拒否したとき（core の通常の口）、同じアンカーで検証した grant の境界を添える。
 * 境界を読めなければ元の失敗のまま。
 */
function ordinary<T>(anchor: TrustAnchor, checkpoint: Checkpoint, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof Error && error.message.includes(repairEvidence))) throw error;
    let boundary: PublishedRepairBoundary;
    try {
      boundary = anchor.repairBoundary(checkpoint);
    } catch {
      throw error;
    }
    throw new RepairMet(boundary, error);
  }
}

interface ReadStart {
  head: SyncHead;
  /** 保存済みの行が無く、アンカー（ペアリング・キット・引継ぎ）だけから読み始めた。 */
  anchorOnly: boolean;
}

/** `firstLocalLog` が作ったままの行（まだ一件も読んでいない。世代が分からないのはアンカーの後を読む前だけ）。 */
function anchorOnly(row: LocalLog): boolean {
  return row.epoch === -1;
}

/**
 * 再登録の案内（item 62、docs/i6-log-repair.md の「残る判断」）。対象は、保存済みの head が P より後（grant の範囲の内）の
 * 端末と、アンカーが X より後の端末（アンカーがちょうど X は対象外）。ほかの読み手は元の失敗のまま（汎用の停止）。
 */
function metRepair(error: RepairMet, initial: ReadStart): never {
  const { previous, failed } = error.boundary;
  const after = initial.anchorOnly ? failed : previous;
  if (initial.head.seq > after.seq) throw new RepairReregister();
  // oxlint-disable-next-line typescript/only-throw-error -- the reader's own failure is kept unchanged
  throw error.original;
}

/** 観測に進める失敗か（通信・再登録の案内は観測にしない）。 */
function repairable(error: unknown): boolean {
  return !(error instanceof ApiFailure) && !(error instanceof RepairReregister);
}

/** 公開の頁を P で切って見せる読み手（P より後を読ませず、P までの公開鎖だけを検証する）。 */
export function until(api: ApiClient, previous: SyncHead): ApiClient {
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

/**
 * P の行（契約の 1）。読み手の行は X の失敗の途中で状態が変わりうるので、変えていない複製から P まで読み直す。
 * 複製が既に P なら読み直さない。
 */
async function pristine(reader: Reader, start: LocalLog, previous: SyncHead): Promise<LocalLog> {
  const row = structuredClone(start);
  if (!sameHead(row.head, previous))
    await readPages({ ...reader, api: until(reader.api, previous) }, row, 0, undefined, previous);
  invariant(sameHead(row.head, previous));
  return row;
}

/** 読み手の行を、越えた H+1 の行に置き換える（呼び手は同じ行のオブジェクトを保存する）。 */
function adopt(row: LocalLog, next: LocalLog): void {
  const target: Partial<LocalLog> = row;
  for (const key of Object.keys(row)) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- keys of the same row
    if (!Object.hasOwn(next, key)) delete target[key as keyof LocalLog];
  }
  Object.assign(row, next);
}

/**
 * 範囲の entry（`kind` 付き）から、WASM の `Checkpoint`（header・info・parts・wraps だけ）を作る。WASM は未知の項目を
 * 拒否するので、通常の follow／open と R-c1 の H+1 には、この形で渡す。
 */
export function plainCheckpoint({
  header,
  info,
  parts,
  wraps,
}: Extract<RepairEntry, { kind: "checkpoint" }>): Checkpoint {
  return { header, info, parts, wraps };
}

function entryHeader(entry: SyncEntry | RepairEntry) {
  if (entry.kind === "record") return entry.record.header;
  return entry.header;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * X を取り直す。checkpoint は、種類・ヘッダ・公開情報（base・件数を含む）が読取りの見たものと同じ場合だけ部品と封を取る
 * （件数を変えた応答のために部品を要求しない）。違えば、取り直しても無い場合と同じく undefined。
 */
async function fetchFailed(
  api: ApiClient,
  previous: SyncHead,
  seen: SyncEntry,
): Promise<RepairEntry | undefined> {
  const page = await api.request<SyncRecords>("GET", `/v1/sync/records/after/${previous.seq}`);
  invariant(Array.isArray(page.records) && page.records.length <= 256);
  const entry = page.records[0];
  if (entry?.kind !== seen.kind) return undefined;
  if (entry.kind === "record") return { kind: "record", record: entry.record };
  if (
    seen.kind !== "checkpoint" ||
    !same(entry.header, seen.header) ||
    !same(entry.checkpoint, seen.checkpoint)
  )
    return undefined;
  return { kind: "checkpoint", ...(await fetchCheckpoint(api, entry.header, entry.checkpoint)) };
}

/** 一回目（読取りが見た X）と二回の取得で、署名済みのヘッダ・暗号文・部品・封が同じか（契約の 2）。 */
function sameEvidence(seen: SyncEntry, first: RepairEntry, second: RepairEntry): boolean {
  if (first.kind === "record")
    return (
      seen.kind === "record" &&
      second.kind === "record" &&
      same(seen.record, first.record) &&
      same(first.record, second.record)
    );
  return (
    seen.kind === "checkpoint" &&
    second.kind === "checkpoint" &&
    same(seen.header, first.header) &&
    same(seen.checkpoint, first.info) &&
    same(first.header, second.header) &&
    same(first.info, second.info) &&
    same(first.parts, second.parts) &&
    same(first.wraps, second.wraps)
  );
}

/** 公開の適合（契約の 3）。P からの鎖、X の署名と書込み資格、暗号文の hash（checkpoint は部品と封の root）。 */
function publicHead(
  { wasm, accountId }: Reader,
  previous: LocalLog,
  entry: RepairEntry,
): SyncHead | undefined {
  const header = entryHeader(entry);
  if (header.account_id !== accountId || header.seq !== previous.head.seq + 1) return undefined;
  const anchor = wasm.TrustAnchor.fromBytes(previous.anchor);
  try {
    let next;
    if (entry.kind === "record") {
      if (previous.epoch !== -1 && header.epoch !== previous.epoch) return undefined;
      next = anchor.extend([header], previous.members);
      verifyCiphertext(entry.record);
    } else {
      const { info } = entry;
      if (
        header.epoch !== info.epoch ||
        !sameHead(info.base, previous.head) ||
        !u64(info.member_version)
      )
        return undefined;
      wasm.checkCheckpointInfo(info);
      next = anchor.follow(plainCheckpoint(entry));
    }
    try {
      return { ...next.head };
    } finally {
      next.free();
    }
  } catch {
    return undefined;
  } finally {
    anchor.free();
  }
}

/** 部品を取得する前に確かめられる公開の適合（記録は publicHead と同じ。checkpoint はヘッダ・base・件数）。 */
function publicBeforeFetch(reader: Reader, previous: LocalLog, seen: SyncEntry): boolean {
  if (seen.kind === "record")
    return publicHead(reader, previous, { kind: "record", record: seen.record }) !== undefined;
  const { header, checkpoint: info } = seen;
  if (
    header.account_id !== reader.accountId ||
    header.seq !== previous.head.seq + 1 ||
    header.epoch !== info.epoch ||
    !sameHead(info.base, previous.head) ||
    !u64(info.member_version)
  )
    return false;
  try {
    reader.wasm.checkCheckpointInfo(info);
    return true;
  } catch {
    return false;
  }
}

/** 取得済みの X だけを返す読み手（部品と封は固定した値）。 */
function servedX(api: ApiClient, entry: RepairEntry): ApiClient {
  const parts = entry.kind === "checkpoint" ? entry.parts : [];
  const wraps = entry.kind === "checkpoint" ? entry.wraps : [];
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- the replay keeps the clock and identity of the real client
  const served: ApiClient = Object.create(api);
  served.request = <T>(_method: string, target: string) =>
    Promise.resolve().then(() => {
      const match = /^\/v1\/sync\/checkpoints\/\d+\/parts\/(\d+)$/u.exec(target);
      const index = match?.[1];
      let value: unknown;
      if (index === undefined) value = target.endsWith("/wraps") ? { wraps } : undefined;
      else value = parts[Number(index)];
      if (value === undefined) throw new ApiFailure("not_found");
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- served from data already read
      return value as T;
    });
  return served;
}

/**
 * RepairObservation を作る唯一の関数（L140 の (2)。R-b の K の診断と R-c2 の読取りが共有する）。P の行は変えない。
 * 同じ X を二回取得して固定し、公開の適合と規則の印を先に確かめ、現行の読み手を X だけに当てて平文の側で落ちた
 * 場合だけ観測にする。通常記録の失敗は、X の世代の封（その世代の checkpoint の本文を開いた鍵）を持つ場合に限る。
 * 通信の失敗は ApiFailure のまま投げる。
 */
export async function observeRepair(
  reader: Reader,
  previous: LocalLog,
  seen: SyncEntry,
): Promise<Observed> {
  const { api, key } = reader;
  // 取得し直す前に、読取りが見た X の公開部分（記録は全体、checkpoint はヘッダと件数）と印を確かめる。
  // 件数や署名の壊れた X のために部品を取得しない。
  if (!publicBeforeFetch(reader, previous, seen)) return { kind: "public" };
  const rules = currentSyncRules();
  const mark = entryHeader(seen).rules_id;
  const marked = mark === undefined ? undefined : knownSyncRules(mark);
  if (marked?.series !== rules.series || marked.api_protocol !== rules.api_protocol)
    return { kind: "rules" };
  const first = await fetchFailed(api, previous.head, seen);
  const second = await fetchFailed(api, previous.head, seen);
  if (first === undefined || second === undefined || !sameEvidence(seen, first, second))
    return { kind: "unstable" };
  const failed = publicHead(reader, previous, first);
  if (failed === undefined) return { kind: "public" };
  if (
    first.kind === "record"
      ? previous.wrap === undefined ||
        previous.state === undefined ||
        previous.members === undefined ||
        previous.wrap.epoch !== first.record.header.epoch
      : !first.wraps.some((wrap) => wrap.recipient_key === key.publicKey)
  )
    return { kind: "key" };
  const replay: SyncEntry =
    first.kind === "record"
      ? first
      : { kind: "checkpoint", header: first.header, checkpoint: first.info };
  try {
    await readEntry({ ...reader, api: servedX(api, first) }, structuredClone(previous), replay);
    return { kind: "readable" };
  } catch (error) {
    if (error instanceof ApiFailure) return { kind: "unstable" };
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the only place that brands an observation
  const observation = { failed } as RepairObservation;
  return { kind: "observed", observation, entry: first };
}

/** X の観測を作り、公開済みの H+1 を探して越えた行を返す。越えられなければ undefined（呼び手は元の失敗を投げる）。 */
async function crossRepair(
  reader: Reader,
  previous: LocalLog,
  seen: SyncEntry,
  trace: RepairTrace,
): Promise<LocalLog | undefined> {
  let observed: Observed;
  try {
    observed = await observeRepair(reader, previous, seen);
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    observed = { kind: "unstable" };
  }
  trace.stopped = { previous, observed };
  if (observed.kind !== "observed") return undefined;
  try {
    const repaired = await findRepaired(reader, previous, observed);
    if (repaired !== undefined) delete trace.stopped;
    return repaired;
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    return undefined;
  }
}

/**
 * 候補の探索（R-c2）。P の後を公開部分だけで読み進め、範囲の中の通常の checkpoint と、`previous`・`failed` が合わない
 * 復旧版は飛ばす。R-c1 の口に最初に通った checkpoint を H+1 とし、そこで終える。
 */
async function findRepaired(
  reader: Reader,
  previous: LocalLog,
  { observation, entry }: Extract<Observed, { kind: "observed" }>,
): Promise<LocalLog | undefined> {
  const { api } = reader;
  const entries: RepairEntry[] = [entry];
  let at = observation.failed.seq;
  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each page is pinned to the previous end
    const page = await api.request<SyncRecords>("GET", `/v1/sync/records/after/${at}`);
    invariant(
      Array.isArray(page.records) &&
        page.records.length <= 256 &&
        u64(page.head.seq) &&
        hex(page.head.hash) &&
        page.head.seq >= at,
    );
    for (const item of page.records) {
      invariant(entryHeader(item).seq === at + 1);
      if (item.kind === "record") entries.push({ kind: "record", record: item.record });
      else {
        // 件数の壊れた checkpoint の部品は取得しない（止まる）。
        reader.wasm.checkCheckpointInfo(item.checkpoint);
        const checkpoint: RepairEntry = {
          kind: "checkpoint",
          // oxlint-disable-next-line eslint/no-await-in-loop -- checkpoint parts are read in order
          ...(await fetchCheckpoint(api, item.header, item.checkpoint)),
        };
        const repaired = repairedRow(reader, previous, observation, entries, checkpoint);
        if (repaired !== undefined) return repaired;
        entries.push(checkpoint);
      }
      at += 1;
      if (entries.length > repairLimits.entries) return undefined;
    }
    if (page.records.length === 0 || at >= page.head.seq) return undefined;
  }
}

/** 開いた H+1 を、通常の経路と同じ本文・タグ・ポリシーの検証に通して行に入れる（readEpoch と同じ）。 */
function applyRepaired(
  reader: Reader,
  row: LocalLog,
  checkpoint: Checkpoint,
  wrap: NonNullable<LocalLog["wrap"]>,
  opened: OpenedCheckpoint,
): void {
  const { header, info } = checkpoint;
  applyCheckpoint(reader, row, checkpoint, wrap, opened);
  const verified = row.entries.get(header.seq);
  if (verified?.kind === "checkpoint")
    verified.parent = { seq: info.base.seq, hash: info.base.hash };
}

/**
 * 候補の checkpoint を R-c1 の口に通す。通らなければ undefined（候補ではない）。通れば H+1 として、封があれば本文を
 * 通常の経路と同じ本文・タグ・ポリシーの検証に通し、無ければ状態なしで進める。H+1 の後の失敗は投げる（止まる）。
 */
// oxlint-disable-next-line eslint/max-lines-per-function -- the anchors and opened body are released in the same scope
function repairedRow(
  reader: Reader,
  previous: LocalLog,
  observation: RepairObservation,
  entries: RepairEntry[],
  checkpoint: Extract<RepairEntry, { kind: "checkpoint" }>,
): LocalLog | undefined {
  const { wasm, key, accountId } = reader;
  const { header, info, wraps } = checkpoint;
  const candidate = plainCheckpoint(checkpoint);
  const anchor = wasm.TrustAnchor.fromBytes(previous.anchor);
  try {
    let followed;
    try {
      followed = anchor.followRepaired(observation, entries, candidate);
    } catch {
      return undefined;
    }
    try {
      invariant(
        header.account_id === accountId &&
          header.epoch === info.epoch &&
          u64(info.member_version) &&
          knownMark(header.rules_id),
      );
      wasm.checkCheckpointInfo(info);
      const row = structuredClone(previous);
      const wrap = wraps.find((item) => item.recipient_key === key.publicKey);
      if (wrap) {
        const opened = anchor.openRepaired(key, observation, entries, candidate);
        try {
          applyRepaired(reader, row, candidate, wrap, opened);
        } finally {
          opened.free();
        }
      } else {
        row.head = followed.head;
        row.anchor = followed.toBytes();
        row.state = undefined;
        row.wrap = undefined;
        row.members = wraps.map((item) => item.recipient_key);
      }
      finishEpoch(row, candidate);
      return row;
    } finally {
      followed.free();
    }
  } finally {
    anchor.free();
  }
}
