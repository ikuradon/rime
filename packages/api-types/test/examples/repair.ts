import type * as api from "../../src/index.ts";
import { id, k1, k2, k3 } from "./common.ts";
import type { Variants } from "./unions.ts";

const logRepairRange = {
  rules_id: id,
  previous: { seq: 1, hash: k1 },
  failed: { seq: 2, hash: k2 },
  head: { seq: 3, hash: k3 },
} satisfies api.LogRepairRange;
const logRepairRound = {
  store: k1,
  account_id: id,
  repair_id: k2,
  generation: 3,
  expires_at: 1_790_001_800,
  range: logRepairRange,
  registration_version: 4,
} satisfies api.LogRepairRound;

export const repairUnions = {
  LogRepairControl: {
    begin: {
      action: "begin",
      op_id: id,
      account_id: id,
      repair_id: k3,
      generation: 4,
      range: logRepairRange,
      replace: logRepairRound,
    },
    revoke: {
      action: "revoke",
      op_id: id,
      round: logRepairRound,
      member_version: 4,
      authors: { count: 1, digest: k1 },
      descendants: { count: 2, digest: k2 },
    },
    cancel: { action: "cancel", op_id: id, round: logRepairRound },
  } satisfies Variants<api.LogRepairControl, "action">,
  LogRepairReply: {
    available: { result: "available", generation: 3 },
    begun: {
      result: "begun",
      round: logRepairRound,
      kit: k1,
      repair_target_count: 3,
      member_version: 4,
      expired_kits: [k3],
      registrations: [
        {
          account_id: id,
          enrollment_id: k1,
          purpose: "user",
          initiator: k2,
          recipient: k3,
          head: logRepairRange.failed,
          member_version: 4,
        },
      ],
    },
    revoked: { result: "revoked", member_version: 7 },
    cancelled: { result: "cancelled" },
  } satisfies Variants<api.LogRepairReply, "result">,
};
