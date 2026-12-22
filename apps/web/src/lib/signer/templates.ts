import { isCryptoMethod } from "../sync/shared-wire.ts";
import type { CryptoMethod, PermissionsV2 } from "../sync/types.ts";

export const templates = {
  minimal: [],
  basic: [1, 6, 7, 16, 1111],
  broad: [1, 6, 7, 16, 20, 21, 22, 1063, 1111, 30023],
} as const;
export type PermissionTemplate = keyof typeof templates;
/** つなぐときに、はじめに選んでおくテンプレート（投稿・リポスト・リアクション・コメント）。 */
export const defaultTemplate = "basic" satisfies PermissionTemplate;
export function isTemplate(value: unknown): value is PermissionTemplate {
  return typeof value === "string" && Object.hasOwn(templates, value);
}

export const knownKinds = new Set([
  ...templates.broad,
  0,
  3,
  5,
  13,
  62,
  1059,
  7375,
  7376,
  9734,
  10000,
  10002,
  10050,
  17375,
  22242,
  24133,
  24242,
  27235,
  30078,
]);

export function parsePermissionClaims(raw: string | null) {
  const signKinds = new Set<number>();
  const crypto = new Set<CryptoMethod>();
  const declared = raw !== null && raw !== "";
  let anySign = false;
  if (declared && raw.length <= 2048 && new TextEncoder().encode(raw).length <= 2048) {
    for (const item of raw.split(",", 64)) {
      const match = /^[\t\n\v\f\r ]*([a-z0-9_]+)(?::([0-9]{1,5}))?[\t\n\v\f\r ]*$/u.exec(item);
      if (match === null) continue;
      const [, method, argument] = match;
      if (method === "sign_event") {
        if (argument === undefined) anySign = true;
        else if (knownKinds.has(Number(argument))) signKinds.add(Number(argument));
      }
      if (isCryptoMethod(method) && argument === undefined) crypto.add(method);
    }
  }
  // 種類を書かない `sign_event` は、署名の種類の指定が無いのと同じ。知っている種類を書いた項目があれば、そちらで絞る。
  // 知らない種類の項目は、書かれていないものとして扱う（`sign_event` と並んでいても、指定なしのまま）。
  return {
    declared,
    signKinds: [...signKinds],
    anySign: anySign && signKinds.size === 0,
    crypto: [...crypto],
  };
}

/** Store and show only the parsed claims, with an empty declaration distinct from omission. */
export function canonicalPermissionClaims(raw: string | null): string | undefined {
  const { declared, signKinds, anySign, crypto } = parsePermissionClaims(raw);
  if (!declared) return undefined;
  const signs = anySign ? ["sign_event"] : signKinds.map((kind) => `sign_event:${kind}`);
  return [...signs, ...crypto].join(",") || ",";
}

export function expandTemplate(template: PermissionTemplate, raw: string | null): PermissionsV2 {
  return narrowScope({ signKinds: [...templates[template]], crypto: [] }, raw);
}

/** A client's own request (`perms`) can only take away from the scope the user chose. It never names `decryptAll`. */
export function narrowScope(scope: PermissionsV2, raw: string | null): PermissionsV2 {
  const claims = parsePermissionClaims(raw);
  if (!claims.declared) return scope;
  return {
    signKinds: claims.anySign
      ? scope.signKinds
      : scope.signKinds.filter((kind) => claims.signKinds.includes(kind)),
    crypto: scope.crypto.filter(({ method }) => claims.crypto.includes(method)),
  };
}
