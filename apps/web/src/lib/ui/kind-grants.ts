import type { Permissions } from "../policy/index.ts";
import type { PermissionSnapshot } from "../sync/index.ts";
import type { PermissionsV2 } from "../sync/types.ts";

/**
 * kind のスイッチで保存する権限の計算と、画面に出した権限との照合（純粋な関数）。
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
    (snapshot.connectionSeq?.(client) ?? 0) === shown.connectionSeq
  );
}
