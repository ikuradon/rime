import { isRecord } from "../api/error.ts";
import { hex, isPermissionsV2, only, u64 } from "./shared-wire.ts";
import type { PermissionsV2 } from "./types.ts";
import { invariant, readsScopedSecrets } from "./wire.ts";

/** bunker URI の寿命の上限（秒）。発行の記録の時刻から数える。 */
export const bunkerSeconds = 600;

/** 発行した bunker URI の secret と、発行の前に利用者が選んだ範囲。使えるのはログで最後に発行した一つだけ。 */
export interface BunkerGrant {
  secret: string;
  permissions: PermissionsV2;
  /** UNIX 秒。この時刻から使えない。 */
  expiresAt: number;
  /** 発行した端末の鍵。 */
  author: string;
}

type Clock = { now(): number };

const deviceSeconds = (): number => Math.floor(Date.now() / 1000);

/** 直前に受け取ったサーバの応答。前の応答から補正した時刻は、その後に端末の時計を動かすと同じだけずれる。 */
type Fresh = { server_time: number };

/**
 * 期限を決めるときは、いま聞いたサーバの時刻と端末の時計の早い方から数え、期限を過ぎたかは遅い方で見る。片方の時計だけを
 * 進めても戻しても、寿命は延びず、期限切れの secret は生き返らない。
 */
export const bunkerDeadline = (api: Clock, { server_time }: Fresh): number =>
  Math.min(server_time, api.now(), deviceSeconds()) + bunkerSeconds;

export const bunkerNow = (api: Clock, { server_time }: Fresh): number =>
  Math.max(server_time, bunkerClock(api));

/** 画面に出すための「今」。使えるかの判断には使わない。 */
export const bunkerClock = (api: Clock): number => Math.max(api.now(), deviceSeconds());

/** `permissions` のどれもが `scope` にある。 */
export function withinScope(permissions: PermissionsV2, scope: PermissionsV2): boolean {
  return (
    permissions.legacyKindRanges === undefined &&
    permissions.decryptAll === undefined &&
    permissions.signKinds.every((kind) => scope.signKinds.includes(kind)) &&
    permissions.crypto.every(({ method, peer }) =>
      scope.crypto.some((granted) => granted.method === method && granted.peer === peer),
    )
  );
}

/**
 * チェックポイント（版 3 から）が持ち越した、まだ使われていない secret を `state` に戻す。t507 より前の規則の読み手は
 * この欄を見ずに読んでいたので、その規則のチェックポイントでは今も無いものとして読む。
 */
export function carryBunker(
  state: { bunker?: BunkerGrant },
  value: unknown,
  version: number,
  rulesId: string | undefined,
): void {
  if (value === undefined || !readsScopedSecrets(rulesId)) return;
  invariant(version >= 3 && isRecord(value) && only(value, "secret permissions expiresAt author"));
  const { secret, permissions, expiresAt, author } = value;
  invariant(hex(secret) && isPermissionsV2(permissions) && u64(expiresAt) && hex(author));
  state.bunker = { secret, permissions, expiresAt, author };
}
