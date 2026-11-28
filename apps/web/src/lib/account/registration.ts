import type { CreateAccountRequest, CreateAccountResponse } from "@rime/api-types";
import { ApiFailure, DurableRequests, type ApiClient } from "../api/index.ts";
import {
  bindDeviceKeyToAccount,
  saveDeviceKey,
  type DbSource,
  type RecoveryBrowserStateKey,
} from "../storage/index.ts";
import { invalidReply } from "./protocol.ts";
import { wasmCall, type DeviceKey } from "./wasm.ts";

export async function rememberDevice(
  source: DbSource,
  key: DeviceKey,
  recoverySlot?: RecoveryBrowserStateKey,
): Promise<void> {
  const bytes = wasmCall(() => key.export(), "storage_failed");
  try {
    await saveDeviceKey(source, key.publicKey, bytes, recoverySlot);
  } finally {
    bytes.fill(0);
  }
}

export async function createAccount(
  source: DbSource,
  api: ApiClient,
  key: DeviceKey,
  operation: string,
  name: string,
  invite?: string,
): Promise<string> {
  if (api.signer?.publicKey !== key.publicKey) throw new ApiFailure("invalid_request");
  await rememberDevice(source, key);
  const requests = new DurableRequests(source, api);
  const reply = await requests.postPrivate<CreateAccountResponse>(operation, "/v1/accounts", {
    op_id: operation,
    device_key: key.publicKey,
    device_name: name,
    ...(invite === undefined ? {} : { invite_code: invite }),
  } satisfies CreateAccountRequest);
  if (typeof reply?.account_id !== "string" || !/^[0-9a-f]{64}$/u.test(reply.account_id))
    invalidReply();
  await bindDeviceKeyToAccount(source, key.publicKey, reply.account_id);
  await requests.complete(operation);
  return reply.account_id;
}
