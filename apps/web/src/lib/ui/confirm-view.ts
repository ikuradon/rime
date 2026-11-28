import { alwaysConfirm } from "../signer/sign-rules.ts";
import { burstWarning } from "../signer/shared-proposal.ts";
import {
  expandTemplate,
  knownKinds,
  parsePermissionClaims,
  type PermissionTemplate,
} from "../signer/templates.ts";
import type { ApprovalDisplay } from "../sync/shared-types.ts";
import { kindName, TEMPLATE_CARDS, TEMPLATE_ORDER, kindLabel } from "./kinds.ts";

/**
 * 確認ページに出す文言の組み立て（表示だけ）。判断・権限の付与は `signer` が決め、ここでは変えない。
 * 申告値（名前・サイト）はここでは扱わない。画面でテキストノードとして出す。
 */

export type Tone = "vio" | "warn" | "ok";
/** 強い警告の種類。`other` は他人宛て（チェック必須）、`self-decrypt` は自分宛ての復号（表示だけ）。 */
export type Warning = "other" | "self-decrypt";

export interface ConfirmView {
  title: string;
  chips: { text: string; tone: Tone }[];
  lead: string;
  warning?: Warning;
  /** 5.1 の「毎回確認」の kind。「今後自動」は出さない。 */
  alwaysConfirm: boolean;
  /** 連続署名の制限（5.7）で今回は「今後自動」を選べない。 */
  burst: boolean;
  /** 「今後自動」の補足（ボタンの下の小さな文字）。 */
  alwaysNote: string;
}

const CRYPTO = new Set(["nip44_encrypt", "nip44_decrypt", "nip04_encrypt", "nip04_decrypt"]);

function signName(kind: number): string {
  return knownKinds.has(kind) ? kindName(kind) : `未登録の種類（kind ${kind}）`;
}

function cryptoView(display: ApprovalDisplay): ConfirmView {
  const { method } = display;
  const encrypt = method.endsWith("_encrypt");
  const protocol = method.startsWith("nip44") ? "NIP-44" : "NIP-04";
  const dm = method === "nip44_encrypt";
  const other = display.recipient === "other";
  const action = encrypt ? (dm && other ? "DM の暗号化" : "暗号化") : "復号";
  const chips: ConfirmView["chips"] = [
    { text: `${action}（${protocol}）`, tone: "vio" },
    other ? { text: "他人宛て", tone: "warn" } : { text: "自分宛て", tone: "ok" },
  ];
  const warning: Warning | undefined = other ? "other" : encrypt ? undefined : "self-decrypt";
  let title: string;
  let lead: string;
  if (other) {
    title = encrypt
      ? dm
        ? "他の人宛ての DM を暗号化します"
        : "他の人宛てに暗号化します"
      : "他の人とのやりとりを復号します";
    lead = encrypt
      ? dm
        ? "このアプリが、次の相手に送る DM を、あなたの鍵で暗号化しようとしています。"
        : "このアプリが、次の相手宛てのデータを、あなたの鍵で暗号化しようとしています。"
      : "このアプリが、次の相手とのやりとりを、あなたの鍵で復号しようとしています。";
  } else {
    title = encrypt ? "データを暗号化します" : "データを復号します";
    lead = encrypt
      ? "このアプリが、あなた宛てのデータを、あなたの鍵で暗号化しようとしています。"
      : "このアプリが、あなた宛てに暗号化されたデータを、あなたの鍵で読めるようにしようとしています。";
  }
  return {
    title,
    chips,
    lead,
    ...(warning === undefined ? {} : { warning }),
    alwaysConfirm: false,
    burst: false,
    // 付与の範囲（アプリ × メソッド × 相手の鍵）をそのまま言う。自分宛てであることも明記する。
    alwaysNote: other
      ? `この相手・${action}（${protocol}）だけ`
      : `このアプリの${action}（${protocol}・自分宛て）だけ`,
  };
}

export function confirmView(display: ApprovalDisplay): ConfirmView {
  const base = { alwaysConfirm: false, burst: display.burst === true, alwaysNote: "" };
  if (display.method === "connect")
    return {
      ...base,
      title: "アプリがつなぐことを求めています",
      chips: [],
      lead: "つなぐと、このアプリがあなたの名前で署名を頼めるようになります。",
    };
  if (display.method === "sign_event" && display.eventKind !== undefined) {
    const kind = display.eventKind;
    const always = alwaysConfirm.has(kind);
    return {
      ...base,
      title: always ? "毎回確認する種類の署名です" : "署名してよいですか？",
      chips: [{ text: kindLabel(kind), tone: "vio" }],
      lead: `このアプリが、あなたの名前で「${signName(kind)}」に署名しようとしています。`,
      alwaysConfirm: always,
      burst: display.burst === true || display.summary?.endsWith(` · ${burstWarning}`) === true,
      alwaysNote: `「${signName(kind)}」だけ`,
    };
  }
  if (CRYPTO.has(display.method) && display.peer !== undefined) return cryptoView(display);
  return { ...base, title: "要求の確認", chips: [], lead: "" };
}

export interface TemplateCard {
  id: PermissionTemplate;
  label: string;
  summary: string;
  recommended: boolean;
  /** 付与される署名の kind。`expandTemplate`（署名器が付与に使うもの）の結果そのもの。 */
  kinds: readonly number[];
  /** 「追加する自動署名: …」の文。 */
  grants: string;
}

/**
 * 説明文は「このテンプレートで追加する自動署名の許可」だけを言う（kind の例示は `grants` に出す）。
 * 「署名のたびに確認します」とは言い切らない: テンプレートの外にも、条件付きの自動処理（短期の Blossom など）がある。
 */
function summaryOf(id: PermissionTemplate, count: number, declared: boolean): string {
  if (id === "minimal")
    return "まずは様子を見たいとき。このテンプレートでは、自動署名の許可を追加しません。";
  if (count === 0) return "この申告には、このテンプレートで追加できる自動署名の許可がありません。";
  return `${declared ? "申告された操作のうち、" : ""}このテンプレートで、次の自動署名の許可を追加します。`;
}

/** 接続のテンプレートのカード。付与される kind は `expandTemplate` から作る（表示と付与を同じ定義にする）。 */
export function templateCards(requested: string | null | undefined): TemplateCard[] {
  const { declared } = parsePermissionClaims(requested ?? null);
  return TEMPLATE_ORDER.map((id) => {
    const kinds = expandTemplate(id, requested ?? null).signKinds;
    return {
      id,
      label: TEMPLATE_CARDS[id].label,
      summary: summaryOf(id, kinds.length, declared),
      recommended: TEMPLATE_CARDS[id].recommended === true,
      kinds,
      grants:
        kinds.length === 0
          ? "追加する自動署名: なし"
          : `追加する自動署名: ${kinds.map((kind) => signName(kind)).join("、")}（kind ${kinds.join("、")}）`,
    };
  });
}
