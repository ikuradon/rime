import { publishMembership } from "../sync/membership.ts";
import { ApiFailure } from "../api/index.ts";
import type { Account } from "./account-flow.ts";

const running = new WeakMap<Account, Promise<ReadonlySet<string>>>();
const MEMBERSHIP_TIMEOUT_MS = 20_000;

/**
 * 端末の組（追加・失効）に合わせて、権限ログの新しい鍵世代を公開する。
 * 新しいアカウントの最初の世代、端末の追加の後（新しい端末に鍵を渡す）、失効の後に呼ぶ。
 * すでに最新なら何も変えない。
 */
export function syncMembership(account: Account): Promise<ReadonlySet<string>> {
  const existing = running.get(account);
  if (existing) return existing;
  const pending = publish(account).finally(() => {
    running.delete(account);
  });
  running.set(account, pending);
  return pending;
}

async function publish(account: Account): Promise<ReadonlySet<string>> {
  const { rt, api, key, accountId, identity } = account;
  // One deadline covers catch-up, epoch publication and conflict retries.
  const options = {
    wasm: rt.wasm,
    api: api.withSignal(AbortSignal.timeout(MEMBERSHIP_TIMEOUT_MS)),
    key,
    accountId,
    db: rt.db,
    anchor: identity.anchor,
  };
  // Another tab or device can publish first. Read its checkpoint before retrying.
  for (let attempt = 0; ; attempt += 1) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop
      const { members } = await publishMembership(options);
      return new Set(members);
    } catch (cause) {
      if (attempt === 2 || !(cause instanceof ApiFailure) || cause.code !== "conflict") throw cause;
    }
  }
}
