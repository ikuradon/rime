/*
 * 試験用の固定の写し: PR-1（PR #108、`d4d84ce`）の読み手（`apps/web/src/lib/ui/client-pending.ts`）。製品からは import しない。
 * PR-1 と PR-2 の写しの共存（設計 5.1.1 の R5）を、配備済みの旧い読み手の振る舞いで確かめるために、そのまま置く。
 */
import { ApiFailure } from "../../api/index.ts";
import type { Permissions } from "../../policy/index.ts";
import type { PermissionsV2 } from "../../sync/types.ts";
import { pendingStorage, type ClientSettings } from "./client-settings.ts";
import type { ShownGrant } from "../kind-grants.ts";

/*
 * 設定からの承認（approve_session）の写し（設計 5.1.1 の R5）。同じブラウザの localStorage に、非秘密の値だけを置く。
 * - 隔離: 新しいキーは `rime.settings-approval/<版>/<アカウント>/<operationId>`。旧い検索
 *   （`rime.pending-approval:<アカウント>:` で始まる）に一致しない。隔離は、旧い読み手が新しい段階を確定へ進めない
 *   ためのもので、取り消しの証明ではない（証明は R1 の権限ログだけ）。
 * - 版: 読み手は自分の版（1）の、知っている段階だけを進める。高い版の写しは触らない。
 * - 段階を戻さない: http < confirm・cancel。confirm と cancel は互いに上書きしない。読み書きと送信は、アカウント・signer・
 *   クライアントごとの Web Lock の下で、保存を読み直してから行う（`withApprovalLock`）。
 */

export const COPY_VERSION = 1;

export type ApprovalStage = "http" | "confirm" | "cancel";

/** cancel の段階へ進んだ理由（画面の文）。 */
export type CancelReason = "conflict" | "expired" | "changed" | "device";

/** 中断しても引き継げるように、非秘密の操作だけを保存する（版 1）。 */
export interface PendingApproval {
  v: typeof COPY_VERSION;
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
  /** http: StartSessionRequest の結果が未確定。confirm: サーバは受理済み。cancel: 取り消しを続ける。 */
  stage: ApprovalStage;
  cancelReason?: CancelReason;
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
): PendingApproval | undefined {
  const value = parseJson(text);
  if (
    !isRecord(value) ||
    value["v"] !== COPY_VERSION ||
    !hasCommon(value) ||
    value["operationId"] !== operationId ||
    value["accountId"] !== accountId ||
    !["http", "confirm", "cancel"].includes(String(value["stage"])) ||
    (value["startBy"] !== undefined && !isSeq(value["startBy"])) ||
    (value["signerKey"] !== undefined && !isString(value["signerKey"])) ||
    (value["deviceKey"] !== undefined && !isString(value["deviceKey"])) ||
    (value["migrated"] !== undefined && value["migrated"] !== "legacy") ||
    (value["provisionalFrom"] !== undefined &&
      value["provisionalFrom"] !== "append" &&
      value["provisionalFrom"] !== "log")
  )
    return undefined;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- 自分で書いた形を検査済み
  return value as unknown as PendingApproval;
}

/** 保存の中の、このアカウントの写し（版ごと）。壊れた記録は無いものとして扱う。 */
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
    else if (number === COPY_VERSION) {
      const copy = parseCopy(storage.getItem(key), settings.accountId, operationId);
      if (copy !== undefined) copies.set(operationId, copy);
    }
  }
  return { copies, newer };
}

/** 保存してある版 1 の写しのうち、新しい版の写しが無い操作のもの。 */
export function loadPending(settings: ClientSettings): PendingApproval[] {
  const { copies, newer } = scan(settings);
  return [...copies.values()].filter((copy) => !newer.has(copy.operationId));
}

/** この読み手が知らない新しい版の写しがある操作（触らずに「新しい版のページで続けてください」と出す）。 */
export function newerOperations(settings: ClientSettings): string[] {
  return [...scan(settings).newer];
}

/** 同じ操作に、新しい版の写しがあるか。 */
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

export function readCopy(settings: ClientSettings, operationId: string) {
  return parseCopy(
    pendingStorage(settings).getItem(copyKey(settings.accountId, operationId)),
    settings.accountId,
    operationId,
  );
}

const rank = (stage: ApprovalStage) => (stage === "http" ? 1 : 2);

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

/** 書けたら saved、段階が戻るので書かなかったら kept、保存の失敗は failed。 */
export function writeCopy(
  settings: ClientSettings,
  copy: PendingApproval,
): "saved" | "kept" | "failed" {
  try {
    const stored = readCopy(settings, copy.operationId);
    if (stored !== undefined && !mayReplace(stored, copy)) return "kept";
    pendingStorage(settings).setItem(
      copyKey(settings.accountId, copy.operationId),
      JSON.stringify(copy),
    );
    return "saved";
  } catch {
    return "failed";
  }
}

/** 自分の操作の写しだけを消す。消せなければ false。 */
export function removeCopy(settings: ClientSettings, operationId: string): boolean {
  try {
    pendingStorage(settings).removeItem(copyKey(settings.accountId, operationId));
    return true;
  } catch {
    return false;
  }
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
      storage.getItem(copyKey(settings.accountId, operationId)) !== null ||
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
