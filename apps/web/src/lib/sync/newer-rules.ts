import { currentSyncRules } from "@rime/api-types";
import { SyncRulesMismatch } from "../api/error.ts";
import type { ApiClient } from "../api/index.ts";
import type { PermissionLog } from "./types.ts";

/** Whether the server, asked now, announces other sync rules than this version's. Unknown counts as no. */
async function rulesDiffer(api: ApiClient): Promise<boolean> {
  const info = await api
    .withRequestTimeout(5_000)
    .interruptOnAbort()
    .server()
    .catch(() => null);
  const id = info?.rules_id;
  return typeof id === "string" && /^[0-9a-f]{64}$/u.test(id) && id !== currentSyncRules().rules_id;
}

/**
 * t533: once an updated device has written under newer rules, this version cannot verify the log any more, so it fails
 * before the server could refuse its write. Such a failure becomes the same `SyncRulesMismatch`, and only after the
 * server has announced other rules. Otherwise the failure stays what it was. In both cases nothing is read, signed or
 * written: only the text differs.
 */
export function namingNewerRules(log: PermissionLog, api: ApiClient): PermissionLog {
  const catchUp = log.catchUp.bind(log);
  log.catchUp = async (minimumSeq) => {
    const reply = await catchUp(minimumSeq);
    if (
      reply.result === "unavailable" &&
      (reply.reason === "verification" || reply.reason === "update_required") &&
      (await rulesDiffer(api))
    )
      throw new SyncRulesMismatch();
    return reply;
  };
  return log;
}
