import { publishMembership } from "../sync/membership.ts";
import { ApiFailure } from "../api/index.ts";
import { WorkerDiagnostics } from "../storage/diagnostics.ts";
import type { Account } from "./account-flow.ts";
import type { DeviceList } from "@rime/api-types";

const running = new WeakMap<Account, { task: Promise<ReadonlySet<string>>; periodic: boolean }>();
const MEMBERSHIP_REQUEST_TIMEOUT_MS = 20_000;

/**
 * 端末の組（追加・失効）に合わせて、権限ログの新しい鍵世代を公開する。
 * 新しいアカウントの最初の世代、端末の追加の後（新しい端末に鍵を渡す）、失効の後に呼ぶ。
 * すでに最新なら何も変えない。
 */
export function syncMembership(
  account: Account,
  roster?: DeviceList,
): Promise<ReadonlySet<string>> {
  const existing = running.get(account);
  if (existing) {
    if (roster !== undefined || !existing.periodic) return existing.task;
    // A user action or devices_changed must still confirm the version after a read-only poll.
    return existing.task.catch(() => null).then(() => syncMembership(account));
  }
  const task = publish(account, roster).finally(() => {
    running.delete(account);
  });
  running.set(account, { task, periodic: roster !== undefined });
  return task;
}

async function publish(account: Account, roster?: DeviceList): Promise<ReadonlySet<string>> {
  const { rt, api, key, accountId, identity, current } = account;
  // Catch-up can span many pages. Bound the wait for each reply.
  const options = {
    wasm: rt.wasm,
    api: api.withRequestTimeout(MEMBERSHIP_REQUEST_TIMEOUT_MS),
    key,
    accountId,
    db: rt.db,
    anchor: identity.anchor,
    signerKey: identity.signer.groupKey,
    current,
    ...(roster === undefined ? {} : { roster }),
  };
  // Another tab or device can publish first. Read its checkpoint before retrying.
  let published: Awaited<ReturnType<typeof publishMembership>>;
  for (let attempt = 0; ; attempt += 1) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop
      published = await publishMembership(options);
      break;
    } catch (cause) {
      if (attempt === 2 || !(cause instanceof ApiFailure) || cause.code !== "conflict") throw cause;
    }
  }
  if (!published.rotated) {
    await Promise.resolve()
      .then(() => account.log.reconcileOutbound?.())
      .catch(() => {
        try {
          new WorkerDiagnostics(rt.db).local("outbound-reconcile-failed");
        } catch {
          console.warn("Could not record outbound reconciliation failure");
        }
      });
  }
  return new Set(published.members);
}
