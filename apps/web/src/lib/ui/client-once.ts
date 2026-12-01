/* oxlint-disable eslint/max-lines, eslint/max-classes-per-file, eslint/max-lines-per-function -- 2.3 の 1（文書の単位の表）と 2（結果不明の印）と、その失敗の型を一か所で持つ */
/**
 * 接続アプリの権限の、新しい操作（(C)）の一回性（docs/ui-s6-plan.md 2.3 の 1・2、UI-S6b）。
 *
 * 1. **同じ文書の中の表**: 走っている (C) と、対象（アカウントと完全なクライアント鍵）ごとの完了の数を、この文書の
 *    モジュールの `Map` に持つ。ページの部品を作り直しても（同じ文書の中でルートを移って戻っても）残る。
 * 2. **結果不明の印**（IndexedDB）: (C) の `action` に渡す `ClientSettings.log` を包み、`restrict` の追記の前後に、
 *    試み（送った位置 H と、観測した応答）を書く。応答の無い試みが残る対象には、(C) を送らない（「確かめる」で、検証
 *    済みのログから試みの状態を決め直す）。秘密は入れない（効果と operationId と H だけ）。
 *
 * 流れの本体（`clients.ts`・`client-*.ts`）は変えない。ここは `log` を包むだけで、同じ ID の再開（(A)）には使わない。
 * 別のタブ・文書の終わり・再開との交差は、この部品では防がない（計画 12 章の別の項目）。
 */
import type { SyncHead } from "@rime/api-types";
import type {
  AppendResult,
  LogDecision,
  PermissionLog,
  PermissionSnapshot,
} from "../sync/index.ts";
import { clientMarkStore } from "../storage/index.ts";
import { snapshotOf, type ClientSettings } from "./client-settings.ts";
import type { PendingLogout } from "./client-logout.ts";

export type SettingsDecision = Extract<
  LogDecision,
  { kind: "restrict" | "approve_session" | "confirm_session" | "cancel_session" }
>;

// ───── 1. 同じ文書の中の表 ─────

const running = new Set<string>();
const completed = new Map<string, number>();

/** 試験用: 文書の単位の表を空にする（一つの試験のファイルの中で、別の「文書」として始める）。 */
export function resetOnceTable(): void {
  running.clear();
  completed.clear();
  mirror.clear();
}

/** 表の鍵（アカウントと完全なクライアント鍵）。 */
export function targetKey(accountId: string, client: string): string {
  return `${accountId}:${client}`;
}

/** その対象の (C) の完了の数（成功・失敗・結果不明のどれでも、終わるたびに一つ進む）。 */
export function completions(key: string): number {
  return completed.get(key) ?? 0;
}

/** 今の完了の数の写し（一覧の取得を始めた時点の値を、ページが覚える）。 */
export function completionSnapshot(): ReadonlyMap<string, number> {
  return new Map(completed);
}

/** その対象の (C) が、この文書で走っている。 */
export function isRunning(key: string): boolean {
  return running.has(key);
}

/** (C) を始める（走っていたら偽）。 */
export function beginOnce(key: string): boolean {
  if (running.has(key)) return false;
  running.add(key);
  return true;
}

/** (C) を終える（表から外し、完了の数を一つ進める）。 */
export function endOnce(key: string): void {
  if (!running.delete(key)) return;
  completed.set(key, completions(key) + 1);
}

// ───── 2. 結果不明の印 ─────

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
 * この文書が最後に読んだ印の写し（アカウントごと。`"unreadable"` は読めなかった）。門は、読んだ後はこの写しで
 * 照合する（押すたびに IndexedDB を待たない）。写しは、この文書の書き込み・外す・読み直し（ページの起動・シートを
 * 開く・「確かめる」）で更新する。ほかの文書が後から書いた印は、次に読み直すまで見えない（別のタブとの交差は計画
 * 12 章の項目。main より悪くしない）。
 */
const mirror = new Map<string, Map<string, ClientMark> | "unreadable">();

/** 試験用: 保存先を差し替える（`undefined` で本物に戻す）。写しも捨てる。 */
export function useMarkStore(next?: MarkStore): void {
  store = next ?? indexedDbMarks;
  mirror.clear();
}

/** 保存先への書き込み（写しも合わせる）。 */
const marks = {
  async put(mark: ClientMark): Promise<void> {
    await store.put(mark);
    const known = mirror.get(mark.accountId);
    if (known instanceof Map) known.set(mark.key, structuredClone(mark));
  },
  async remove(mark: Pick<ClientMark, "accountId" | "key">): Promise<void> {
    await store.remove(mark.key);
    const known = mirror.get(mark.accountId);
    if (known instanceof Map) known.delete(mark.key);
  },
};

export const saveClientMark = (mark: ClientMark): Promise<void> => marks.put(mark);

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

/** 門が使う印（読んだ写しがあればそれ、無ければ読む）。 */
function knownMarks(accountId: string): Promise<ClientMark[]> {
  const known = mirror.get(accountId);
  if (known === "unreadable") return Promise.reject(new MarksUnreadable());
  if (known !== undefined) return Promise.resolve([...known.values()]);
  return readMarks(accountId);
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

/**
 * (C) の `action` に渡す `log` の包み。`arm()` の後の `restrict` の追記だけ、試みごとに H を書いてから送り、応答を
 * 書く（流れの本体は変えない）。`arm()` の前（同じ ID の再開＝保存した切断）は、そのまま通す。
 */
export interface MarkedLog {
  log: PermissionLog;
  arm(): void;
  /** この包みが書いた印の鍵。 */
  touched(): readonly string[];
  /** この包みが書いた印の、今の中身（応答を足したもの）。 */
  current(): readonly ClientMark[];
}

export function markedLog(
  log: PermissionLog,
  accountId: string,
  /** 前の試みを引き継ぐ印（「前の操作を続ける」）。 */
  seeds: readonly ClientMark[] = [],
): MarkedLog {
  let armed = false;
  const held = new Map<string, ClientMark>(seeds.map((mark) => [mark.key, mark]));
  const appendDecision = async (
    after: PermissionSnapshot,
    decision: LogDecision,
  ): Promise<AppendResult> => {
    if (!armed || decision.kind !== "restrict") return log.appendDecision(after, decision);
    const key = markKey(accountId, decision.client, decision.operationId);
    const previous = held.get(key);
    const attempt: MarkAttempt = { seq: after.head.seq, hash: after.head.hash };
    const next: ClientMark = {
      key,
      accountId,
      client: decision.client,
      operationId: decision.operationId,
      decision,
      attempts: [...(previous?.attempts ?? []), attempt],
    };
    try {
      await marks.put(next);
    } catch {
      // H を書けない: この試みは送らない。前の印（あれば）はそのまま。
      throw new MarkUnwritable(previous === undefined);
    }
    held.set(key, next);
    const reply = await log.appendDecision(after, decision);
    const observed = classifyReply(reply, decision);
    if (observed !== "none") {
      attempt.reply = observed;
      // 応答を書けなくても、印の試みは「応答が無い」のまま残る（「確かめる」が決める）。
      await marks.put(next).catch(() => {});
    }
    return reply;
  };
  const wrapped = new Proxy(log, {
    get(target, property, receiver) {
      if (property === "appendDecision") return appendDecision;
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function"
        ? (...args: unknown[]): unknown => Reflect.apply(value, target, args) as unknown
        : value;
    },
  });
  return {
    log: wrapped,
    arm: () => {
      armed = true;
    },
    touched: () => [...held.keys()],
    current: () => [...held.values()],
  };
}

/**
 * (C) の終わりに、この包みが書いた印のうち、着き得る試みが無くなったもの（保存した応答で決まる）を外す。外す書き込みに
 * 失敗したら、印は残る（門は閉じたまま。「確かめる」でやり直す）。返り値は、この包みが書いた印のうち、まだ保存に残る
 * 鍵（読めなければ、書いたすべて）。
 */
export async function settleTouched(
  marked: MarkedLog,
  accountId: string,
): Promise<ReadonlySet<string>> {
  const keys = new Set(marked.touched());
  if (keys.size === 0) return keys;
  let stored: ClientMark[];
  try {
    stored = await knownMarks(accountId);
  } catch {
    return keys;
  }
  const remaining = new Set<string>();
  /* oxlint-disable eslint/no-await-in-loop -- 一件ずつ外す */
  for (const mark of stored) {
    if (!keys.has(mark.key)) continue;
    // 保存した印の様子で決める（応答を書けなかった試みは「応答なし」のまま。メモリの応答では外さない）。
    if (viewMark(mark).open) {
      remaining.add(mark.key);
      continue;
    }
    await marks.remove(mark).catch(() => {
      remaining.add(mark.key);
    });
  }
  /* oxlint-enable eslint/no-await-in-loop */
  return remaining;
}

/** 「確かめる」の結果（一つの対象）。 */
export interface RecheckResult {
  /** 外した印の操作の状態（一回だけ出す文）。 */
  settled: MarkOutcome[];
  /** まだ門を閉じている印。 */
  pending: MarkView[];
}

/**
 * 「確かめる」: 検証済みのログを読み直し、その対象の印の試みの状態を決め直す。着き得る試みが無い印を外す（外せなければ
 * 残す）。ログを読めなければ、どの試みも「照合できない」（外さない）。
 */
export async function recheckMarks(
  settings: ClientSettings,
  client: string,
): Promise<RecheckResult> {
  const stored = (await readMarks(settings.accountId)).filter((mark) => mark.client === client);
  if (stored.length === 0) return { settled: [], pending: [] };
  const snapshot = await snapshotOf(settings.log).catch(() => null);
  const settled: MarkOutcome[] = [];
  const pending: MarkView[] = [];
  /* oxlint-disable eslint/no-await-in-loop -- 一件ずつ外す */
  for (const mark of stored) {
    const view = viewMark(mark, snapshot);
    if (view.open) {
      pending.push(view);
      continue;
    }
    try {
      await marks.remove(mark);
      settled.push(view.outcome);
    } catch {
      pending.push(view);
    }
  }
  /* oxlint-enable eslint/no-await-in-loop */
  return { settled, pending };
}

/**
 * 「前の操作を続ける」: 検証済みの head が、応答の無い試みの H のままのときだけ、同じ operationId の同じ記録を H に
 * 条件つきで送る（(B) の形。この送信も試みとして印に書く）。H の後に記録が無いので、後から成り立った承認を取り消さない。
 */
export async function resendMark(
  settings: ClientSettings,
  view: MarkView,
): Promise<ResendResult | undefined> {
  const snapshot = await snapshotOf(settings.log, true).catch(() => null);
  if (snapshot === null) return undefined;
  const reachable = view.mark.attempts.some(
    (attempt) =>
      attempt.reply === undefined &&
      attempt.seq === snapshot.head.seq &&
      attempt.hash === snapshot.head.hash,
  );
  if (!reachable) return undefined;
  // 同じ印に試みを足す（前の試みの列を引き継ぐ）。
  const marked = markedLog(settings.log, settings.accountId, [view.mark]);
  marked.arm();
  await marked.log.appendDecision(snapshot, view.mark.decision);
  const remaining = await settleTouched(marked, settings.accountId);
  // 観測した応答で決めた様子と、印が保存に残ったか（t319 の F2）を、別々に返す。
  const after = marked.current().find((mark) => mark.key === view.mark.key);
  return after === undefined
    ? undefined
    : { view: viewMark(after), kept: remaining.has(view.mark.key) };
}

/** 「前の操作を続ける」の結果。`view` は観測した応答で決めた様子、`kept` は印が保存に残った（門は閉じたまま）。 */
export interface ResendResult {
  view: MarkView;
  kept: boolean;
}

// ───── 門（1 と 2 をまとめて、(C) を始める前に照合する） ─────

/** (C) を送らなかった理由。`running`: この文書で同じ対象の (C) が走っている。`pending`: 結果不明の印がある。 */
export type OnceRefusal = "running" | "pending" | "unreadable" | "stale";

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

/**
 * (C) の門。順に: この文書で同じ対象の (C) が走っている／印を読めない（アカウントのすべての対象を止める）／その対象に
 * 印がある／表示している一覧が、その対象の今の完了の数より前に始めた取得（`stale`）。
 */
export async function checkOnce(
  accountId: string,
  client: string,
  stale: () => boolean,
): Promise<void> {
  if (isRunning(targetKey(accountId, client))) throw new OnceRefused("running", client);
  let stored: ClientMark[];
  try {
    stored = await knownMarks(accountId);
  } catch {
    throw new OnceRefused("unreadable", client);
  }
  if (stored.some((mark) => mark.client === client)) throw new OnceRefused("pending", client);
  if (stale()) throw new OnceRefused("stale", client);
}

/** 門を通した (C) の一回（`action` には、印を書く `log` の包みを渡す）。 */
export interface OnceRun {
  /** 包んだ設定（`log` だけを替える）。 */
  settings: ClientSettings;
  /** 門を通して始める（通らなければ `OnceRefused`）。 */
  begin(): Promise<void>;
  /** 終える（始めていれば、印を片付け、表から外して完了の数を進める）。 */
  finish(): Promise<void>;
}

export function onceRun(settings: ClientSettings, client: string, stale: () => boolean): OnceRun {
  const key = targetKey(settings.accountId, client);
  const marked = markedLog(settings.log, settings.accountId);
  let began = false;
  return {
    settings: { ...settings, log: marked.log },
    begin: async () => {
      await checkOnce(settings.accountId, client, stale);
      if (!beginOnce(key)) throw new OnceRefused("running", client);
      began = true;
      marked.arm();
    },
    finish: async () => {
      if (!began) return;
      began = false;
      try {
        await settleTouched(marked, settings.accountId);
      } finally {
        endOnce(key);
      }
    },
  };
}

/** 印を外した・前の操作を続けたなど、表の外で記録が変わり得たとき、完了の数を進める（一覧を読み直してから送る）。 */
export function bumpCompletion(key: string): void {
  completed.set(key, completions(key) + 1);
}
