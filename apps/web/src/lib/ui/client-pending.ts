// oxlint-disable eslint/max-lines -- 写しの版（PR-1 の版 1 と版 2）の読み書き・選び方・旧い接頭辞の引き継ぎを、同じ規則の隣に置く
import type { SyncHead } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import type { Permissions } from "../policy/index.ts";
import type { PermissionsV2 } from "../sync/types.ts";
import { pendingStorage, type ClientSettings } from "./client-settings.ts";
import type { ShownGrant } from "./kind-grants.ts";

/*
 * 設定からの承認（approve_session）の写し（設計 5.1.1 の R5）。同じブラウザの localStorage に、非秘密の値だけを置く。
 * - 隔離: 新しいキーは `rime.settings-approval/<版>/<アカウント>/<operationId>`。旧い検索
 *   （`rime.pending-approval:<アカウント>:` で始まる）に一致しない。隔離は、旧い読み手が新しい段階を確定へ進めない
 *   ためのもので、取り消しの証明ではない（証明は R1 の権限ログだけ）。
 * - 版: この読み手は版 2 を書く。版 2 は、PR-1（版 1）の知らない provisional の段階（仮記録の追記の結果が分からない）を
 *   持つので、版を一つ上げた。PR-1 の読み手は、版 2 の写しを「新しい版」として触らない。この読み手は、版 1 と版 2 の
 *   写しを読み、知っている段階だけを進める（書くときは版 2 にして、版 1 のキーを消す）。版 3 以上の写しは触らない。
 * - 段階を戻さない: provisional < http < confirm・cancel。confirm と cancel は互いに上書きしない。読み書きと送信は、
 *   アカウント・signer・クライアントごとの Web Lock の下で、保存を読み直してから行う（`withApprovalLock`。PR-1 と同じ名前）。
 *   同じ操作 ID に版 1 と版 2 の写しがあれば、段階の進んだほうを選び、同じ順位なら版 2（cancel を優先）を選ぶ。
 */

export const COPY_VERSION = 2;

/** この読み手が読む版（PR-1 の版 1 と、この版）。 */
const KNOWN_VERSIONS = [1, COPY_VERSION] as const;

export type ApprovalStage = "provisional" | "http" | "confirm" | "cancel";

/** cancel の段階へ進んだ理由（画面の文）。 */
export type CancelReason = "conflict" | "expired" | "changed" | "device";

/** 中断しても引き継げるように、非秘密の操作だけを保存する（版 1・版 2。版 1 は provisional を持たない）。 */
export interface PendingApproval {
  v: (typeof KNOWN_VERSIONS)[number];
  operationId: string;
  accountId: string;
  /** 写しを作った signer。旧い写しの引き継ぎでは不明（今の値と一致するとは推定しない）。 */
  signerKey?: string;
  /** 写しを作った端末の鍵。今の端末の鍵と違えば（不明も）、開始の要求を送らない（R2）。 */
  deviceKey?: string;
  client: string;
  expectedGeneration: number;
  kind: "unblock" | "reauthorize";
  permissions: Permissions | PermissionsV2;
  /** 画面に出したときの権限と接続の位置。あれば、仮の記録と確定の両方の追記で照合する。 */
  shown?: ShownGrant;
  /** この操作の仮の記録（approve_session）が確定した位置 P。 */
  provisionalSeq?: number;
  /**
   * P の由来（R1）。`append`: この写しが仮記録の追記で検証した位置（読み直し、または同じ内容の `tag_taken`）。
   * `log`: 検証済みのログの未解決の仮記録（チェックポイントの持ち越しを含む）から読んだ位置。
   * 無ければ（旧い写し）、検証し直すまで P を使わない。
   */
  provisionalFrom?: "append" | "log";
  /** 開始の要求を送ってよい期限（サーバの時刻の秒、R3）。無ければ期限切れ。 */
  startBy?: number;
  /**
   * provisional: 仮記録の追記を送ったが、確定したか分からない（P が分からない。版 2）。http: StartSessionRequest の結果が
   * 未確定。confirm: サーバは受理済み。cancel: 取り消しを続ける。
   */
  stage: ApprovalStage;
  /**
   * provisional の段階で、仮記録の条件つきの追記を送った時点の検証済みの head（位置と hash。F3）。追記が着くのは
   * その厳密な後続（sentHead.seq + 1、親が sentHead）だけなので、そこを読んで P を決める。
   */
  sentHead?: SyncHead;
  cancelReason?: CancelReason;
  /**
   * 写しを作ったときの、この端末が確かめた最新の復旧の ID（R-c で越えた公開済みの復旧の H+1。docs/i6-log-repair.md の
   * 「権限と一回性」）。復旧を越えていない端末の写しには無い（今の形のまま）。再開では、どの段階も、送る・書く前の
   * スナップショットの最新の復旧の ID と照合し、違えば（無いことの食い違いを含む）HTTP も追記も進めない
   * （`client-approval.ts` の `boundToRepair`）。版は上げない: この欄を知らない旧い読み手の写しは、欄が無いものとして読む。
   */
  repair?: SyncHead;
  /**
   * 旧い接頭辞（main の版）から引き継いだ写し。端末の鍵が分からないので開始の要求は送らず、confirm はログ専用の移行
   * （同じログで client・内容・位置を確かめる）だけで進める。今の版の写しは、端末の鍵が今の鍵と同じときだけ確定へ進む。
   */
  migrated?: "legacy";
}

/** main（版の無い旧い接頭辞）の写しの形。 */
export interface LegacyApproval {
  operationId: string;
  client: string;
  expectedGeneration: number;
  kind: "unblock" | "reauthorize";
  permissions: Permissions | PermissionsV2;
  shown?: ShownGrant;
  provisionalSeq?: number;
  stage: "http" | "confirm";
}

const PREFIX = "rime.settings-approval/";

function copyKey(accountId: string, operationId: string, version = COPY_VERSION): string {
  return `${PREFIX}${version}/${accountId}/${operationId}`;
}

function legacyPrefix(settings: ClientSettings): string {
  return `rime.pending-approval:${settings.accountId}:`;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isSeq = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isHead = (value: unknown): value is SyncHead =>
  isRecord(value) && isSeq(value["seq"]) && isString(value["hash"]);

function parseJson(text: string | null): unknown {
  try {
    return JSON.parse(text ?? "null");
  } catch {
    return null;
  }
}

function hasCommon(value: Record<string, unknown>): boolean {
  return (
    isString(value["operationId"]) &&
    isString(value["client"]) &&
    isSeq(value["expectedGeneration"]) &&
    (value["kind"] === "unblock" || value["kind"] === "reauthorize") &&
    isRecord(value["permissions"]) &&
    (value["shown"] === undefined || isRecord(value["shown"])) &&
    (value["provisionalSeq"] === undefined || isSeq(value["provisionalSeq"]))
  );
}

function parseCopy(
  text: string | null,
  accountId: string,
  operationId: string,
  version: (typeof KNOWN_VERSIONS)[number],
): PendingApproval | undefined {
  const value = parseJson(text);
  const stages =
    version === 1 ? ["http", "confirm", "cancel"] : ["provisional", "http", "confirm", "cancel"];
  if (
    !isRecord(value) ||
    value["v"] !== version ||
    !hasCommon(value) ||
    value["operationId"] !== operationId ||
    value["accountId"] !== accountId ||
    !stages.includes(String(value["stage"])) ||
    (value["stage"] === "provisional") !== isHead(value["sentHead"]) ||
    (value["startBy"] !== undefined && !isSeq(value["startBy"])) ||
    (value["signerKey"] !== undefined && !isString(value["signerKey"])) ||
    (value["deviceKey"] !== undefined && !isString(value["deviceKey"])) ||
    (value["migrated"] !== undefined && value["migrated"] !== "legacy") ||
    (value["repair"] !== undefined && !isHead(value["repair"])) ||
    (value["provisionalFrom"] !== undefined &&
      value["provisionalFrom"] !== "append" &&
      value["provisionalFrom"] !== "log")
  )
    return undefined;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- 自分（と PR-1）で書いた形を検査済み
  return value as unknown as PendingApproval;
}

const isKnown = (version: number): version is (typeof KNOWN_VERSIONS)[number] =>
  version === 1 || version === COPY_VERSION;

/** 保存の中の、このアカウントの写し（版ごと）。壊れた記録は無いものとして扱う。同じ操作の版 1 と版 2 は一つに選ぶ。 */
function scan(settings: ClientSettings) {
  const storage = pendingStorage(settings);
  const copies = new Map<string, PendingApproval>();
  const newer = new Set<string>();
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key?.startsWith(PREFIX) !== true) continue;
    const [version, account, operationId, extra] = key.slice(PREFIX.length).split("/");
    if (account !== settings.accountId || operationId === undefined || extra !== undefined)
      continue;
    const number = Number(version);
    if (!Number.isSafeInteger(number)) continue;
    if (number > COPY_VERSION) newer.add(operationId);
    else if (isKnown(number)) {
      const copy = parseCopy(storage.getItem(key), settings.accountId, operationId, number);
      if (copy !== undefined) copies.set(operationId, newestOf(copies.get(operationId), copy));
    }
  }
  return { copies, newer };
}

/** 保存してある版 1・版 2 の写しのうち、この読み手の知らない新しい版の写しが無い操作のもの。 */
export function loadPending(settings: ClientSettings): PendingApproval[] {
  const { copies, newer } = scan(settings);
  return [...copies.values()].filter((copy) => !newer.has(copy.operationId));
}

/** この読み手が知らない新しい版の写しがある操作（触らずに「新しい版のページで続けてください」と出す）。 */
export function newerOperations(settings: ClientSettings): string[] {
  return [...scan(settings).newer];
}

/** 同じ操作に、この読み手の知らない新しい版の写しがあるか。 */
export function hasNewer(settings: ClientSettings, operationId: string): boolean {
  const storage = pendingStorage(settings);
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key?.startsWith(PREFIX) !== true) continue;
    const [version, account, id] = key.slice(PREFIX.length).split("/");
    if (account === settings.accountId && id === operationId && Number(version) > COPY_VERSION)
      return true;
  }
  return false;
}

/** 保存の写し（版 1 と版 2 から選んだもの）。 */
export function readCopy(settings: ClientSettings, operationId: string) {
  const storage = pendingStorage(settings);
  let found: PendingApproval | undefined;
  for (const version of KNOWN_VERSIONS) {
    const copy = parseCopy(
      storage.getItem(copyKey(settings.accountId, operationId, version)),
      settings.accountId,
      operationId,
      version,
    );
    if (copy !== undefined) found = newestOf(found, copy);
  }
  return found;
}

const RANK: Record<ApprovalStage, number> = { provisional: 0, http: 1, confirm: 2, cancel: 2 };
const rank = (stage: ApprovalStage) => RANK[stage];

/** 同じ操作の保存の 2 つの写し（版 1 と版 2）から、段階の進んだほうを選ぶ。同じ順位なら cancel、それも同じなら版 2。 */
function newestOf(known: PendingApproval | undefined, copy: PendingApproval): PendingApproval {
  if (known === undefined) return copy;
  if (rank(known.stage) !== rank(copy.stage))
    return rank(known.stage) > rank(copy.stage) ? known : copy;
  if (known.stage !== copy.stage) return known.stage === "cancel" ? known : copy;
  return known.v >= copy.v ? known : copy;
}

/** 保存にある段階より前の段階で上書きしない。confirm と cancel は互いに上書きしない。 */
function mayReplace(stored: PendingApproval, next: PendingApproval): boolean {
  if (rank(next.stage) < rank(stored.stage)) return false;
  return !(rank(stored.stage) === 2 && next.stage !== stored.stage);
}

/**
 * メモリの写しと保存の写しから、進める写しを選ぶ。段階の進んだほうを使い、同じ順位の confirm と cancel なら cancel
 * （今の版の cancel を優先する。どちらが勝ったかはログで決まる）。
 */
export function pickCopy(
  memory: PendingApproval,
  stored: PendingApproval | undefined,
): PendingApproval {
  if (stored === undefined) return memory;
  if (rank(stored.stage) !== rank(memory.stage))
    return rank(stored.stage) > rank(memory.stage) ? stored : memory;
  if (stored.stage === memory.stage) return { ...memory, ...stored };
  return memory.stage === "cancel" ? memory : stored;
}

/**
 * 写しを版 2 のキーに書く（版 1 の写しを進めたときも版 2 にして、版 1 のキーを消す）。
 * 書けたら saved、段階が戻るので書かなかったら kept、保存の失敗は failed。
 */
export function writeCopy(
  settings: ClientSettings,
  copy: PendingApproval,
): "saved" | "kept" | "failed" {
  try {
    const stored = readCopy(settings, copy.operationId);
    if (stored !== undefined && !mayReplace(stored, copy)) return "kept";
    const storage = pendingStorage(settings);
    storage.setItem(
      copyKey(settings.accountId, copy.operationId),
      JSON.stringify({ ...copy, v: COPY_VERSION }),
    );
    // 版 1 のキーは、消せなくても版 2 の写しが選ばれる（段階が同じか進んでいる）。
    try {
      storage.removeItem(copyKey(settings.accountId, copy.operationId, 1));
    } catch {
      // 読むときは newestOf で版 2 を選ぶ。
    }
    return "saved";
  } catch {
    return "failed";
  }
}

/** 自分の操作の写し（版 1 と版 2）だけを消す。どちらかを消せなければ false。 */
export function removeCopy(settings: ClientSettings, operationId: string): boolean {
  let removed = true;
  for (const version of KNOWN_VERSIONS) {
    try {
      pendingStorage(settings).removeItem(copyKey(settings.accountId, operationId, version));
    } catch {
      removed = false;
    }
  }
  return removed;
}

/** 旧い接頭辞の写し（main の版）。新しい写しがある操作の旧いキーは、読まずに消し直す（開いている旧い版のページが作り直す）。 */
export function legacyCopies(settings: ClientSettings): { key: string; copy: LegacyApproval }[] {
  const storage = pendingStorage(settings);
  const prefix = legacyPrefix(settings);
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter(
    (key): key is string => key?.startsWith(prefix) === true,
  );
  const found: { key: string; copy: LegacyApproval }[] = [];
  for (const key of keys) {
    const operationId = key.slice(prefix.length);
    if (
      KNOWN_VERSIONS.some(
        (version) => storage.getItem(copyKey(settings.accountId, operationId, version)) !== null,
      ) ||
      hasNewer(settings, operationId)
    ) {
      removeLegacy(settings, key);
      continue;
    }
    const value = parseJson(storage.getItem(key));
    if (
      isRecord(value) &&
      hasCommon(value) &&
      value["operationId"] === operationId &&
      (value["stage"] === "http" || value["stage"] === "confirm")
    )
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- main の版が書いた形を検査済み
      found.push({ key, copy: value as unknown as LegacyApproval });
  }
  return found;
}

export function removeLegacy(settings: ClientSettings, key: string): boolean {
  try {
    pendingStorage(settings).removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/** 写しの読み書きと送信を、アカウント・signer・クライアントごとの排他の Web Lock の下で行う。 */
export function withApprovalLock<T>(
  settings: ClientSettings,
  client: string,
  work: () => Promise<T>,
): Promise<T> {
  const locks = settings.locks ?? globalThis.navigator?.locks;
  if (typeof locks?.request !== "function") return Promise.reject(new ApiFailure("unavailable"));
  return locks.request(
    `rime:settings-approval:${settings.accountId}:${settings.signerKey}:${client}`,
    { mode: "exclusive" },
    work,
  );
}
