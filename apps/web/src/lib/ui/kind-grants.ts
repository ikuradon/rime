import type { Permissions } from "../policy/index.ts";
import type { PermissionSnapshot } from "../sync/index.ts";
import { isDecryption } from "../sync/shared-wire.ts";
import type { PermissionsV2 } from "../sync/types.ts";

/**
 * kind のスイッチ・範囲の取り消し・承認し直しで保存する権限の計算と、画面に出した権限との照合（純粋な関数）。
 * 版 2 の 1 kind の OFF はここで計算せず、権限ログの revoke_scope（旧版の範囲の分割はログの投影が行う）。
 */

const byNumber = (a: number, b: number) => a - b;

/** 版 2: 画面に出した集合に 1 kind を足した集合（暗号・DM の読み取りの許可と旧版の範囲はそのまま）。 */
export function withKindV2(shown: PermissionsV2, kind: number): PermissionsV2 {
  return {
    ...shown,
    signKinds: [...new Set([...shown.signKinds, kind])].toSorted(byNumber),
  };
}

/**
 * 版 2: 画面に出した集合に、DM の読み取りを足した集合。相手を決めた復号の許可は、すべての相手の許可に含まれるので、
 * ここにまとめて外す（切った後は、どの相手の分も確認に戻る）。相手を決めた暗号化の許可は残す。
 */
export function withDecryptAll(shown: PermissionsV2): PermissionsV2 {
  return {
    ...shown,
    crypto: shown.crypto.filter(({ method }) => !isDecryption(method)),
    decryptAll: true,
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
    decryptAll: grant.decryptAll === true,
  });
}

/** 同じ版の、同じ許可か（順序に依らない）。 */
export function sameGrant(a: Permissions | PermissionsV2, b: Permissions | PermissionsV2): boolean {
  return isV2(a) === isV2(b) && canonical(a) === canonical(b);
}

/** 画面に出した時点の、このアプリの権限と、ログ上の接続の位置（5.6 の接続の識別）。 */
export interface ShownGrant {
  permissions: Permissions | PermissionsV2;
  connectionSeq: number;
  /**
   * 2 段の縮小の承認し直しでは、自分が書いた restrict revoke の確定位置（N1。最新の head から推定しない）。
   * これより新しい狭める記録が同じアプリにあれば（その間に別のタブ・端末が取り消した）、承認し直しを止める
   * （後から来た取り消しが勝つ、L17）。保留（localStorage）にも保存し、再開でも同じ照合をする。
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

/** 確認なしで署名される kind の印（範囲と個別の kind、0〜65535）。数千の kind の範囲も、範囲のまま塗る。 */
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

/**
 * `next` が `shown` より、どれか一つでも許可を減らすか（合計の許可が減る変更か）。減るなら 2 段の縮小
 * （client-permissions の `narrowTo`）で保存し、L17 の狭める位置を進める。版が変わる変更は減るとみなす。
 */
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
      (shown.decryptAll === true && next.decryptAll !== true) ||
      shown.crypto.some(
        ({ method, peer }) =>
          !next.crypto.some((item) => item.method === method && item.peer === peer),
      )
    );
  return isV2(next) || shown.methods.some((method) => !next.methods.includes(method));
}

/** 許可が何も残らないか（2 段の縮小で、承認し直しが要らない）。 */
export function nothingLeft(next: Permissions | PermissionsV2): boolean {
  return isV2(next)
    ? next.signKinds.length === 0 &&
        next.crypto.length === 0 &&
        next.decryptAll !== true &&
        (next.legacyKindRanges ?? []).length === 0
    : next.methods.length === 0;
}
