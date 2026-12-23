import { kindName } from "./kinds.ts";
import type { PermissionsV2 } from "../sync/types.ts";

const SHOWN = 4;

/**
 * どの範囲にも残る例外（`signer/sign-rules.ts` の Blossom、kind 24242）。範囲を選ぶ所と、つながった結果に出す。
 */
export const FILE_EXCEPTION =
  "どの範囲でも、つないだアプリは、ファイルの保管先（Blossom）での取得・一覧・アップロードに使う、5 分以内に切れる許可だけは、確認なしであなたの署名を受け取れます。";

/** 新しい接続は、前の許可を置き換える（docs/architecture.md 4.4.7）。範囲を選ぶ所に出す。 */
export const REPLACES_SCOPE = "すでにつながっているアプリでは、前の許可がこの範囲に替わります。";

/** つないだアプリに追加した範囲の一行（通知と接続のシート）。範囲の外にも `FILE_EXCEPTION` がある。 */
export function scopeText({ signKinds }: PermissionsV2): string {
  if (signKinds.length === 0) return "追加した自動署名: なし";
  const names = signKinds.slice(0, SHOWN).map((kind) => kindName(kind));
  const rest = signKinds.length - names.length;
  return `追加した自動署名: ${names.join("、")}${rest === 0 ? "" : ` ほか ${rest} 種類`}`;
}
