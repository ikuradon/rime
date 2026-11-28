import type { DeviceKind } from "@rime/api-types";
import {
  finishReshare,
  offerDevice,
  pairingInvite,
  reshareOperation,
  storedSource,
} from "../account/index.ts";
import { standaloneWriter } from "../storage/index.ts";
import type { Account } from "./account-flow.ts";
import type { AddedDevice } from "./device-flow.ts";

/**
 * 復旧キットを加える（D1）。端末の追加の試行ではない（排他ロックも世代も持たない）ので、
 * 書き込みは単独の書き手（standalone）で行う。
 */
export async function addRecoveryKit(
  account: Account,
  inviteUri: string,
  name: string,
  kind: DeviceKind,
): Promise<AddedDevice> {
  const { rt, api, key, accountId, identity } = account;
  const writer = standaloneWriter(rt.db, "recovery");
  const source = storedSource(rt.wasm, rt.db, key, accountId, identity.anchor);
  const operations = { user: reshareOperation(), signer: reshareOperation() };
  const pairs = await offerDevice(rt.wasm, writer, api, source, inviteUri, name, kind, operations);
  return {
    recipientKey: pairingInvite(inviteUri, api.origin).device_key,
    confirmed: () => Promise.resolve(true),
    async finish() {
      await finishReshare(writer, api, pairs.user.enrollmentId, operations.user);
      await finishReshare(writer, api, pairs.signer.enrollmentId, operations.signer);
    },
    close: () => Promise.resolve(),
  };
}
