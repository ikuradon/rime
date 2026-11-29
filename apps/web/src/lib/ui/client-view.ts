import { alwaysConfirm, scopedOrConditional } from "../signer/sign-rules.ts";
import { templates } from "../signer/templates.ts";
import { isCryptoMethod } from "../sync/shared-wire.ts";
import type { CryptoMethod } from "../sync/types.ts";
import { whenText } from "./audit-text.ts";
import { shortKey } from "./client-meta.ts";
import type { ClientRow } from "./clients.ts";
import { coversKind } from "./kind-grants.ts";
import { kindLabel, kindName } from "./kinds.ts";

/**
 * 接続アプリの一覧の表示（表示だけ）。状態の判断・付与は `clients.ts` と署名器が行い、ここでは変えない。
 * 状態は色だけに頼らず、名前（文字）と説明文で区別する（R3 の申し送り: known・logged_out・blocked の違い）。
 */

export type ClientStatusId =
  | "connected"
  | "blocked"
  | "logging_out"
  | "logged_out"
  | "syncing"
  | "reauthorize"
  | "none";

export interface ClientStatus {
  id: ClientStatusId;
  label: string;
  tone: "ok" | "bad" | "warn" | "plain";
  detail: string;
  /** 一覧の「終了した接続」に入れるか（署名を頼めず、操作が要らない行）。 */
  ended: boolean;
}

const STATUSES: Readonly<Record<ClientStatusId, Omit<ClientStatus, "id">>> = {
  blocked: {
    label: "ブロック中",
    tone: "bad",
    detail: "新しい依頼も届きません。解除するには、つなぐ範囲を選んで承認し直します。",
    ended: false,
  },
  logging_out: {
    label: "ログアウト中",
    tone: "plain",
    detail: "署名はもう止めています。サーバの記録がそろうまで、もう少しかかります。",
    ended: false,
  },
  logged_out: {
    label: "ログアウト済み",
    tone: "plain",
    detail: "このアプリは署名を頼めません。使うには、アプリ側でつなぎ直してください。",
    ended: true,
  },
  connected: { label: "接続中", tone: "ok", detail: "", ended: false },
  syncing: {
    label: "同期中",
    tone: "plain",
    detail: "サーバの記録がそろうまで、少しお待ちください。",
    ended: false,
  },
  reauthorize: {
    label: "再承認が必要",
    tone: "warn",
    detail:
      "この端末の記録では、この接続の許可を確かめられません。署名はしません。使うには、アプリ側でつなぎ直してください。",
    ended: false,
  },
  none: { label: "接続なし", tone: "plain", detail: "いまは接続していません。", ended: true },
};

/** 端末のログ（接続・block）とサーバの行（known・logged_out・blocked）から、一覧の状態を決める（5.6）。 */
function statusId(row: ClientRow, ending: boolean): ClientStatusId {
  if (row.blocked) return "blocked";
  if (ending || row.logoutPending) return "logging_out";
  if (row.session?.state === "logged_out") return "logged_out";
  if (row.connected) return row.session?.state === "known" ? "connected" : "syncing";
  return row.session?.state === "known" ? "reauthorize" : "none";
}

export function clientStatus(row: ClientRow, ending: boolean): ClientStatus {
  const id = statusId(row, ending);
  return { id, ...STATUSES[id] };
}

const CRYPTO_ACTIONS: Readonly<Record<CryptoMethod, string>> = {
  nip44_encrypt: "暗号化（NIP-44）",
  nip44_decrypt: "復号（NIP-44）",
  nip04_encrypt: "暗号化（NIP-04）",
  nip04_decrypt: "復号（NIP-04）",
};

/** 「最後の利用 2 時間前（署名）」の値。版 2 の、端末に残る履歴の範囲だけから作る。 */
export function lastUsedText(row: ClientRow, now: number): string {
  const used = row.lastUsed;
  if (used === undefined) return "記録なし";
  const what =
    used.method === "sign_event"
      ? used.eventKind === undefined
        ? "署名"
        : `署名 · ${kindName(used.eventKind)}`
      : isCryptoMethod(used.method)
        ? CRYPTO_ACTIONS[used.method]
        : used.method;
  return `${whenText(used.at, now)}（${what}）`;
}

export interface KindSwitch {
  kind: number;
  label: string;
  on: boolean;
}

/** 自動にできる「通常の」署名の種類か（毎回確認・条件付き・常に拒否は、許可に入れても自動にならない）。 */
export function ordinaryKind(kind: number): boolean {
  return !alwaysConfirm.has(kind) && !scopedOrConditional.has(kind) && kind !== 24133;
}

/**
 * 「確認なしで署名する種類」のスイッチ。テンプレート（広め）の種類に、すでに許可している通常の種類を足す。
 * 版 2 は個別の kind と旧版の範囲、版 1 は「イベントに署名する」と範囲から ON・OFF を出す（判断と同じ条件）。
 */
export function kindSwitches(row: ClientRow): KindSwitch[] {
  const v2 = row.permissionsV2;
  const signs = row.permissions?.methods.includes("sign_event") === true;
  const on = (kind: number): boolean =>
    v2 === undefined
      ? signs && coversKind(row.permissions?.kinds ?? [], kind)
      : v2.signKinds.includes(kind) || coversKind(v2.legacyKindRanges ?? [], kind);
  const extra = (v2?.signKinds ?? []).filter(
    (kind) => ordinaryKind(kind) && !(templates.broad as readonly number[]).includes(kind),
  );
  return [...templates.broad, ...extra.toSorted((a, b) => a - b)].map((kind) => ({
    kind,
    label: kindLabel(kind),
    on: on(kind),
  }));
}

export interface CryptoGrant {
  method: CryptoMethod;
  peer: string;
  title: string;
  note: string;
  /** 他人宛て（その相手との内容が渡り得る）か、自分宛ての復号（他の自分宛てのデータも渡り得る）。 */
  warning: boolean;
}

/** 版 2 の「今後自動」にした相手ごとの暗号の許可（1 件ずつ取り消せる）。 */
export function cryptoGrants(row: ClientRow, userKey: string): CryptoGrant[] {
  return (row.permissionsV2?.crypto ?? []).map(({ method, peer }) => {
    const self = peer === userKey;
    const action = CRYPTO_ACTIONS[method];
    const decrypt = method.endsWith("_decrypt");
    return {
      method,
      peer,
      title: self ? `${action}・自分宛て` : `${action}・相手 ${shortKey(peer)}`,
      note: self
        ? decrypt
          ? "ほかの自分宛てのデータも、このアプリに渡り得ます"
          : "自分宛てのデータだけ"
        : "この相手との内容が、このアプリに渡り得ます",
      warning: !self || decrypt,
    };
  });
}

/** 版 2 の注意（G1 を含む）。範囲や許可に入れても自動にならない種類を、判断の表と同じ内容で伝える。 */
export const SHARED_KIND_NOTE =
  "オフの種類は、署名のたびに確認します。ほかの種類（未登録の種類など）も確認です。Relay 認証・HTTP 認証・Zap の依頼・アプリのデータ（kind 22242・27235・9734・30078）は、旧版の範囲に入っていても自動では署名せず、確認します。Blossom（kind 24242）は、許可に関係なく短期の取得・保存・一覧だけを自動にし、それ以外は確認します。";

/** 版 2 のスイッチを入れるときの説明（承認し直すこと、残るもの）。 */
export const SHARED_GRANT_NOTE =
  "スイッチを入れると、このアプリの接続を承認し直します（相手ごとの暗号の許可と、旧版の範囲はそのまま残ります）。切るのは、その種類の取り消しだけで、すぐに効きます。";
