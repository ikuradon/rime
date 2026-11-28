import { alwaysConfirm, scopedOrConditional } from "../signer/sign-rules.ts";
import { knownKinds, type PermissionTemplate } from "../signer/templates.ts";

/**
 * 署名の kind の平易な名前（表示だけ）。付与の判断には使わない。
 * 未登録の kind は設計 5.1 のとおり「未登録の種類 (kind N)」。
 */
export const KIND_NAMES: Readonly<Record<number, string>> = {
  0: "プロフィール",
  1: "ノート（投稿）",
  3: "フォロー",
  5: "削除",
  6: "リポスト",
  7: "リアクション",
  13: "DM の封筒（seal）",
  16: "汎用リポスト",
  20: "画像",
  21: "動画",
  22: "短い動画",
  62: "アカウント消去の依頼",
  1059: "gift wrap",
  1063: "ファイル情報",
  1111: "コメント",
  7375: "ウォレットのトークン",
  7376: "ウォレットの使用履歴",
  9734: "Zap の依頼",
  10000: "ミュート",
  10002: "Relay 一覧",
  10050: "DM の受信先",
  17375: "ウォレット情報",
  22242: "Relay 認証",
  24133: "接続用の署名",
  24242: "Blossom（ファイル保管）",
  27235: "HTTP 認証",
  30023: "長文記事",
  30078: "アプリのデータ",
};

export function kindName(kind: number): string {
  return knownKinds.has(kind) ? (KIND_NAMES[kind] ?? `kind ${kind}`) : `未登録の種類`;
}

/** 「ノート（投稿）· kind 1」の形。未登録は「未登録の種類 (kind N)」。 */
export function kindLabel(kind: number): string {
  return knownKinds.has(kind) ? `${kindName(kind)} · kind ${kind}` : `未登録の種類 (kind ${kind})`;
}

/** 接続のテンプレートのカードに出す文（表示だけ）。付与する kind の一覧は含めず、定義（templates）から別に作る。 */
export const TEMPLATE_CARDS: Readonly<
  Record<PermissionTemplate, { label: string; summary: string; recommended?: true }>
> = {
  minimal: {
    label: "最小",
    summary: "まずは様子を見たいとき。署名のたびに確認します。",
    recommended: true,
  },
  basic: {
    label: "基本",
    summary: "投稿・リポスト・リアクション・コメントなどを、確認なしで署名します。",
  },
  broad: {
    label: "広め",
    summary: "基本に加えて、画像・動画・ファイル情報・長文なども、確認なしで署名します。",
  },
};

/** カードを並べる順（最小・基本・広め）。`templates` のすべてを含むことは試験で確かめる。 */
export const TEMPLATE_ORDER = [
  "minimal",
  "basic",
  "broad",
] as const satisfies readonly PermissionTemplate[];

/** 「いつも毎回確認」の kind（署名器の判断表と同じ集合）。 */
export function alwaysConfirmKinds(): number[] {
  return [...alwaysConfirm].toSorted((a, b) => a - b);
}

/** 毎回確認・条件付きではなく、常に拒否の kind。 */
export const ALWAYS_DENIED_KINDS = [24133] as const;

export function isConditionalKind(kind: number): boolean {
  return scopedOrConditional.has(kind);
}
