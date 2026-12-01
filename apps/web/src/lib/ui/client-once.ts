/* oxlint-disable eslint/max-lines, eslint/max-classes-per-file -- 結果不明の印の保存・照合と、その失敗の型を一か所で持つ */
/**
 * 接続アプリの試みの保存と照合（docs/send-once.md §2.2・§3）。`client-send-gate.ts` が、文書をまたぐ対象ごとの鍵の
 * 下で、新規操作と同じ ID の再開に使う。印には効果、operationId、試みの H と観測した応答を記録する。送信・照合・再開の
 * 入口は `client-send-gate.ts` の `withClientSection`・`recheckClient`・`resumeClientMark` だけ（L131）。
 */
import type { SyncHead } from "@rime/api-types";
import type { AppendResult, LogDecision, PermissionSnapshot } from "../sync/index.ts";
import { clientMarkStore } from "../storage/index.ts";
import type { PendingLogout } from "./client-logout.ts";

export type SettingsDecision = Extract<
  LogDecision,
  { kind: "restrict" | "approve_session" | "confirm_session" | "cancel_session" }
>;

/** 試験用: この文書が読んだ印の写しを捨てる（一つの試験のファイルの中で、別の「文書」として始める）。 */
export function resetOnceTable(): void {
  mirror.clear();
}

/** 印と世代の対象の鍵（アカウントと完全なクライアント鍵）。 */
export function targetKey(accountId: string, client: string): string {
  return `${accountId}:${client}`;
}

/** 試みの観測した応答。`landed`: 着いた。`refused`: 着かなかった。`collided`: 本文を照合できない衝突（5.2.1 の 3）。 */
export type AttemptReply = "landed" | "refused" | "collided";

export interface MarkAttempt {
  /** 送った位置 H（この試みの条件つきの追記が着き得るのは H + 1 だけ）。 */
  seq: number;
  hash: string;
  reply?: AttemptReply;
  section?: string;
  /** §3.1 の試みはこの H から載せ替えない。 */
  fixed?: true;
}

export interface ClientMark {
  key: string;
  accountId: string;
  client: string;
  operationId: string;
  decision: SettingsDecision;
  attempts: MarkAttempt[];
  logout?: PendingLogout;
  provisional?: { originSeq: number; record: Extract<LogDecision, { kind: "approve_session" }> };
}

/** 試みの状態（2.3 の 2 の表）。 */
export type AttemptState =
  | "landed"
  | "not_landed"
  /** 応答が無く、検証済みの head が H のまま。 */
  | "reachable"
  /** 応答が無く、head が H を越えたが、後続を持たない。H + 1 に着いた可能性は残るが、もう着かない。 */
  | "gone"
  /** head.seq が H で hash が違う、またはログを読めない。着き得るとみなす。 */
  | "unverifiable"
  /** 本文を照合できない衝突（tag_taken のチェックポイント）。もう着かないが、「記録なし」を導かない。 */
  | "collided";

export type MarkOutcome = "recorded" | "not_recorded" | "unknown";

export interface MarkView {
  mark: ClientMark;
  states: AttemptState[];
  /** 着き得る試みがある（門は閉じたまま）。 */
  open: boolean;
  outcome: MarkOutcome;
  /** 「前の操作を続ける」: 検証済みの head が、応答の無い試みの H のまま。 */
  resend?: PermissionSnapshot;
  /** 未解決の仮記録の R1 の取り消し専用。 */
  cancelOnly?: true;
}

/** IndexedDB を開けない・読めない。 */
export class MarksUnreadable extends Error {
  constructor() {
    super("client marks unreadable");
    this.name = "MarksUnreadable";
  }
}

/**
 * 試みの H を書けなかったので、その試みを送らなかった。`first`: その操作の最初の試み（操作を始めていない）。
 * `ApiFailure` にしない（切断の流れが、再試行できない失敗として保存した切断を消さないように。5.2.1 の 3）。
 */
export class MarkUnwritable extends Error {
  constructor(readonly first: boolean) {
    super("client mark unwritable");
    this.name = "MarkUnwritable";
  }
}

/** 印の保存先（ふだんは IndexedDB。試験で差し替える）。 */
export interface MarkStore {
  all(accountId: string): Promise<ClientMark[]>;
  put(mark: ClientMark): Promise<void>;
  remove(key: string): Promise<void>;
  beforePublish?(removed: readonly string[]): Promise<void>;
}

/** A committed outcome applies only to the exact stored attempt it observed. */
interface PublishedMark {
  key: string;
  previous: string;
  replacement?: ClientMark;
}

export interface MarkPublication {
  key: string;
  published?: PublishedMark[];
}

function hasKey(row: unknown): row is { key: string } {
  return typeof row === "object" && row !== null && "key" in row && typeof row.key === "string";
}

function publication(row: unknown): readonly PublishedMark[] {
  if (!hasKey(row) || !("published" in row) || !Array.isArray(row.published)) return [];
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Validate the outcome before applying it to the corresponding row.
  return (row.published as unknown[]).filter(
    (entry): entry is PublishedMark =>
      hasKey(entry) && "previous" in entry && typeof entry.previous === "string",
  );
}

function isClientMark(row: unknown, accountId: string): row is ClientMark {
  return (
    hasKey(row) &&
    "accountId" in row &&
    row.accountId === accountId &&
    "client" in row &&
    typeof row.client === "string" &&
    "attempts" in row &&
    Array.isArray(row.attempts)
  );
}

export function effectiveClientMarks(rows: readonly unknown[], accountId: string): ClientMark[] {
  const current = new Map(
    rows.filter((row) => isClientMark(row, accountId)).map((mark) => [mark.key, mark]),
  );
  for (const row of rows) {
    if (!hasKey(row) || !row.key.startsWith(`client:${accountId}:`)) continue;
    for (const outcome of publication(row)) {
      const mark = current.get(outcome.key);
      if (
        mark === undefined ||
        row.key !== `client:${accountId}:${mark.client}` ||
        JSON.stringify(mark) !== outcome.previous
      )
        continue;
      if (outcome.replacement === undefined) current.delete(mark.key);
      else if (
        isClientMark(outcome.replacement, accountId) &&
        outcome.replacement.client === mark.client &&
        outcome.replacement.key === mark.key
      )
        current.set(mark.key, outcome.replacement);
    }
  }
  return [...current.values()];
}

/** 本物の保存先（IndexedDB の別のデータベース。秘密は入れない。`lib/storage/client-marks.ts`）。 */
export const indexedDbMarks: MarkStore = {
  all: async (accountId) => effectiveClientMarks(await clientMarkStore.all(), accountId),
  put: (mark) => clientMarkStore.put(structuredClone(mark)),
  remove: (key) => clientMarkStore.remove(key),
};

let store: MarkStore = indexedDbMarks;

/**
 * この文書が最後に読んだ印の写し（アカウントごと。`"unreadable"` は読めなかった）。画面が門の文を出し直すときの手がかり
 * だけに使う（`markedInMirror`）。送信の可否は、いつも `client-send-gate.ts` が鍵の下で保存を読み直して決める。
 */
const mirror = new Map<string, Map<string, ClientMark> | "unreadable">();

/** 試験用: 保存先を差し替える（`undefined` で本物に戻す）。写しも捨てる。 */
export function useMarkStore(next?: MarkStore): void {
  store = next ?? indexedDbMarks;
  mirror.clear();
}

/** 保存先への書き込み（写しも合わせる）。 */
export async function saveClientMark(mark: ClientMark): Promise<void> {
  await store.put(mark);
  const known = mirror.get(mark.accountId);
  if (known instanceof Map) known.set(mark.key, structuredClone(mark));
}

export async function publishClientMarks(
  accountId: string,
  row: MarkPublication,
  removed: readonly ClientMark[],
  observed: readonly PublishedMark[],
  isActive?: () => boolean,
): Promise<void> {
  await store.beforePublish?.(removed.map((mark) => mark.key));
  const source = await clientMarkStore.all();
  const raw = new Map(
    source.filter((entry) => isClientMark(entry, accountId)).map((mark) => [mark.key, mark]),
  );
  const visible = new Map(effectiveClientMarks(source, accountId).map((mark) => [mark.key, mark]));
  const active = publication(source.find((entry) => hasKey(entry) && entry.key === row.key)).filter(
    (entry) => JSON.stringify(raw.get(entry.key)) === entry.previous,
  );
  const published = new Map(active.map((entry) => [entry.key, entry]));
  const results = [
    ...removed.map((mark) => ({ key: mark.key, previous: JSON.stringify(mark) })),
    ...observed,
  ];
  for (const entry of results) {
    // An older document may write while the new document holds the outer lock.
    if (entry.previous !== JSON.stringify(visible.get(entry.key))) throw new MarksUnreadable();
    published.set(entry.key, { ...entry, previous: JSON.stringify(raw.get(entry.key)) });
  }
  // One typed put publishes the generation, section marker and all observed outcomes together.
  const commit = { ...row, published: [...published.values()] };
  if (isActive?.() === false) throw new MarksUnreadable();
  await clientMarkStore.put(commit);
  if (isActive?.() === false) return;
  // An older document can still rewrite a legacy raw mark. Mask only the observed version.
  await Promise.all(
    results.map(async ({ key, replacement }: PublishedMark) => {
      if (raw.get(key)?.attempts.every((entry) => entry.section !== undefined) !== true) return;
      await (
        replacement === undefined ? clientMarkStore.remove(key) : clientMarkStore.put(replacement)
      ).catch(() => {});
    }),
  );
  const known = mirror.get(accountId);
  if (known instanceof Map) {
    for (const mark of removed) known.delete(mark.key);
    for (const { replacement } of observed)
      if (replacement !== undefined) known.set(replacement.key, structuredClone(replacement));
  }
}

/** そのアカウントの印をすべて読み直す（写しも更新する）。読めなければ `MarksUnreadable`。 */
export async function readMarks(accountId: string): Promise<ClientMark[]> {
  try {
    const all = await store.all(accountId);
    mirror.set(accountId, new Map(all.map((mark) => [mark.key, mark])));
    return all;
  } catch {
    mirror.set(accountId, "unreadable");
    throw new MarksUnreadable();
  }
}

/** この文書が読んだ写しから、その対象の印があるか（読んでいなければ undefined、読めなかったら "unreadable"）。 */
export function markedInMirror(
  accountId: string,
  client: string,
): boolean | "unreadable" | undefined {
  const known = mirror.get(accountId);
  if (known === undefined || known === "unreadable") return known;
  return [...known.values()].some((mark) => mark.client === client);
}

export function markKey(accountId: string, client: string, operationId: string): string {
  return `${accountId}:${client}:${operationId}`;
}

/** 応答から、その試みの観測を決める（応答が無い・読めない `unavailable` は `none`）。 */
/** ログの試みの照合では、同じタグに加えて記録の全内容を比較する。 */
export function sameMarkedDecision(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null)
    return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const a = Object.entries(left).filter(([, value]) => value !== undefined);
  const b = new Map(Object.entries(right).filter(([, value]) => value !== undefined));
  return a.length === b.size && a.every(([key, value]) => sameMarkedDecision(value, b.get(key)));
}

export function classifyReply(
  reply: AppendResult,
  decision: SettingsDecision,
): AttemptReply | "none" {
  if (reply.result === "unavailable") return "none";
  if (reply.result === "appended") return "landed";
  if (reply.result !== "tag_taken") return "refused";
  if (reply.collision.kind !== "record") return "collided";
  return sameMarkedDecision(reply.collision.record, decision) ? "landed" : "refused";
}

/** 試みの状態（`snapshot` が null ならログを読めない。undefined なら保存した応答だけで決める）。 */
export function attemptState(
  attempt: MarkAttempt,
  decision: SettingsDecision,
  snapshot?: PermissionSnapshot | null,
): AttemptState {
  if (attempt.reply === "landed") return "landed";
  if (attempt.reply === "refused") return "not_landed";
  if (attempt.reply === "collided") return "collided";
  if (snapshot === undefined) return "reachable";
  if (snapshot === null) return "unverifiable";
  const { head } = snapshot;
  if (head.seq === attempt.seq) return head.hash === attempt.hash ? "reachable" : "unverifiable";
  if (head.seq < attempt.seq) return "unverifiable";
  const sent: SyncHead = { seq: attempt.seq, hash: attempt.hash };
  const next = snapshot.successorOf?.(sent);
  if (next?.kind === "record")
    return sameMarkedDecision(next.record, decision) ? "landed" : "not_landed";
  return "gone";
}

/** 試みの状態の列から、操作の状態（観測した記録だけで決める）。 */
export function outcomeOf(states: readonly AttemptState[]): MarkOutcome {
  if (states.includes("landed")) return "recorded";
  if (states.length > 0 && states.every((state) => state === "not_landed")) return "not_recorded";
  return "unknown";
}

/**
 * 印の外で、同じ operationId を送り得る操作か。保存した切断は、門を通さず同じ ID で続く（「切断を再試行する」・起動の
 * 再開。5.2.1 の 1）。その試みは印に書かないので、印の試みがどれも着かなかったと分かっても、操作が記録されなかった
 * とは言えない（t319 の F1）。
 */
function continuedOutsideMarks(mark: ClientMark): boolean {
  return (
    mark.decision.kind === "restrict" &&
    mark.decision.effect.kind === "logout" &&
    (mark.logout === undefined || mark.attempts.some((attempt) => attempt.section === undefined))
  );
}

/** 印を、保存した応答と（あれば）検証済みのログで評価する。 */
export function viewMark(mark: ClientMark, snapshot?: PermissionSnapshot | null): MarkView {
  const states = mark.attempts.map((attempt) => attemptState(attempt, mark.decision, snapshot));
  const observed = outcomeOf(states);
  // 印が覆わない同じ ID の試みを否定できない操作は、「記録なし」を言わず「結果不明」にとどめる。「記録済み」は、検証済みの
  // 同じ記録（応答か H の厳密な後続）を確かめたときだけ。
  const outcome = observed === "not_recorded" && continuedOutsideMarks(mark) ? "unknown" : observed;
  // 一つの試みが着いたら、同じ operationId のほかの試みは二つ目の記録にならない（同じ記録の tag_taken）。
  const open =
    outcome !== "recorded" &&
    states.some((state) => state === "reachable" || state === "unverifiable");
  const resend =
    snapshot !== undefined &&
    snapshot !== null &&
    outcome !== "recorded" &&
    states.includes("reachable")
      ? snapshot
      : undefined;
  return { mark, states, open, outcome, ...(resend === undefined ? {} : { resend }) };
}

/** 「確かめる」の結果（一つの対象。`client-send-gate.ts` の `recheckClient`）。 */
export interface RecheckResult {
  /** 外した印の操作の状態（一回だけ出す文）。 */
  settled: MarkOutcome[];
  /** まだ門を閉じている印。 */
  pending: MarkView[];
}

// ───── 門の拒否 ─────

/**
 * (C) を送らなかった理由。`pending`: 結果不明の印がある。`running` は文の鍵（`ONCE_TEXT.running`）だけに残る。同じ文書で
 * 走っている区間は、門が `ClientDeferred("local")` で表す。
 */
export type OnceRefusal = "running" | "pending" | "unreadable" | "stale" | "locks-unavailable";

/** 門が (C) を送らなかった（何も送っていない。一覧の取得も足さない）。 */
export class OnceRefused extends Error {
  constructor(
    readonly reason: OnceRefusal,
    readonly client: string,
  ) {
    super(`client operation refused: ${reason}`);
    this.name = "OnceRefused";
  }
}
