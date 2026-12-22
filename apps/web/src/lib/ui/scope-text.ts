import { kindName } from "./kinds.ts";
import type { PermissionsV2 } from "../sync/types.ts";

const SHOWN = 4;

/** つないだアプリに許した範囲の一行（通知と接続のシート）。 */
export function scopeText({ signKinds }: PermissionsV2): string {
  if (signKinds.length === 0) return "確認なしの署名: なし";
  const names = signKinds.slice(0, SHOWN).map((kind) => kindName(kind));
  const rest = signKinds.length - names.length;
  return `確認なしの署名: ${names.join("、")}${rest === 0 ? "" : ` ほか ${rest} 種類`}`;
}
