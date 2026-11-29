import type { Permissions } from "../policy/index.ts";
import type { PermissionSnapshot } from "../sync/index.ts";
import type { PermissionsV2 } from "../sync/types.ts";

/**
 * kind のスイッチで保存する権限の計算（純粋な関数）。版 1 は Permissions の範囲、版 2 は PermissionsV2 の個別 kind。
 * 版 2 の OFF はここで計算せず、権限ログの revoke_scope（旧版の範囲の分割はログの投影が行う）。
 */

const byNumber = (a: number, b: number) => a - b;

/** 版 2: 画面に出した集合に 1 kind を足した集合（暗号の許可と旧版の範囲はそのまま）。 */
export function withKindV2(shown: PermissionsV2, kind: number): PermissionsV2 {
  return {
    ...shown,
    signKinds: [...new Set([...shown.signKinds, kind])].toSorted(byNumber),
  };
}

/** 版 1: 範囲に 1 kind を足す（署名のメソッドも許す）。 */
export function withKindV1(shown: Permissions, kind: number): Permissions {
  const methods = shown.methods.includes("sign_event")
    ? shown.methods
    : [...shown.methods, "sign_event" as const];
  if (shown.methods.includes("sign_event") && coversKind(shown.kinds, kind)) return shown;
  return {
    methods,
    kinds: [...(methods === shown.methods ? shown.kinds : []), { from: kind, to: kind }].toSorted(
      (a, b) => a.from - b.from || a.to - b.to,
    ),
  };
}

/** 版 1: 範囲から 1 kind を除く（必要なら範囲を分割する）。残りが無ければ署名のメソッドも外す。 */
export function withoutKindV1(shown: Permissions, kind: number): Permissions {
  const kinds = shown.kinds.flatMap(({ from, to }) =>
    kind < from || kind > to
      ? [{ from, to }]
      : [
          ...(from < kind ? [{ from, to: kind - 1 }] : []),
          ...(kind < to ? [{ from: kind + 1, to }] : []),
        ],
  );
  return kinds.length > 0
    ? { methods: shown.methods, kinds }
    : { methods: shown.methods.filter((method) => method !== "sign_event"), kinds: [] };
}

export function coversKind(ranges: readonly { from: number; to: number }[], kind: number): boolean {
  return ranges.some(({ from, to }) => from <= kind && kind <= to);
}

export function isV2(grant: Permissions | PermissionsV2): grant is PermissionsV2 {
  return "signKinds" in grant;
}

/** 比べるための正規形（kind・範囲・暗号の順序を揃える）。 */
function canonical(grant: Permissions | PermissionsV2): string {
  if (!isV2(grant))
    return JSON.stringify({
      methods: grant.methods.toSorted(),
      kinds: grant.kinds.toSorted((a, b) => a.from - b.from || a.to - b.to),
    });
  return JSON.stringify({
    signKinds: grant.signKinds.toSorted((a, b) => a - b),
    legacyKindRanges: (grant.legacyKindRanges ?? []).toSorted(
      (a, b) => a.from - b.from || a.to - b.to,
    ),
    crypto: grant.crypto.map(({ method, peer }) => `${method}:${peer}`).toSorted(),
  });
}

/** 画面に出した時点の、このアプリの権限と、ログ上の接続の位置（5.6 の接続の識別）。 */
export interface ShownGrant {
  permissions: Permissions | PermissionsV2;
  connectionSeq: number;
  /**
   * 2 段の縮小の承認し直しでは、自分が書いた restrict revoke の確定位置（N1）。これより新しい狭める記録が
   * 同じアプリにあれば（その間に別のタブ・端末が取り消した）、承認し直しを止める（後から来た取り消しが勝つ、L17）。
   */
  narrowedAt?: number;
}

/** 最新のログで、このアプリの（確定済みの）権限が `permissions` と同じか。接続・block も見る。 */
export function grantedNow(
  snapshot: PermissionSnapshot,
  client: string,
  permissions: Permissions | PermissionsV2,
): boolean {
  const row = snapshot.clients.get(client);
  if (row === undefined || row.blocked || !row.connected) return false;
  const latest = isV2(permissions) ? snapshot.permissionsV2?.(client) : row.permissions;
  return latest !== undefined && canonical(latest) === canonical(permissions);
}

/**
 * 追記する時点の最新ログで、このアプリの権限と接続が、画面に出したときのままか。
 * 別のタブ・端末の取り消し（revoke_scope）や、先に確定した別の承認し直しは、サーバの世代に現れないため、ここで見る。
 */
export function unchangedSince(
  snapshot: PermissionSnapshot,
  client: string,
  shown: ShownGrant,
): boolean {
  return (
    grantedNow(snapshot, client, shown.permissions) &&
    (snapshot.connectionSeq?.(client) ?? 0) === shown.connectionSeq &&
    (shown.narrowedAt === undefined || (snapshot.lastNarrowing?.(client) ?? 0) <= shown.narrowedAt)
  );
}

/** 確認なしで署名される kind の集合（範囲と個別の kind）。0〜65535 の印。 */
function signCoverage(grant: Permissions | PermissionsV2): Uint8Array {
  const covered = new Uint8Array(65_536);
  const ranges = isV2(grant)
    ? [
        ...(grant.legacyKindRanges ?? []),
        ...grant.signKinds.map((kind) => ({ from: kind, to: kind })),
      ]
    : grant.methods.includes("sign_event")
      ? grant.kinds
      : [];
  for (const { from, to } of ranges) covered.fill(1, from, to + 1);
  return covered;
}

/** `next` が `shown` より、どれか一つでも許可を減らすか（合計の許可が減る変更か）。 */
export function reduces(
  shown: Permissions | PermissionsV2,
  next: Permissions | PermissionsV2,
): boolean {
  const before = signCoverage(shown);
  const after = signCoverage(next);
  if (before.some((on, kind) => on === 1 && after[kind] !== 1)) return true;
  if (isV2(shown))
    return (
      !isV2(next) ||
      shown.crypto.some(
        ({ method, peer }) =>
          !next.crypto.some((item) => item.method === method && item.peer === peer),
      )
    );
  return isV2(next) || shown.methods.some((method) => !next.methods.includes(method));
}
