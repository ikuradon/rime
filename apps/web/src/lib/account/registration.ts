import type { CreateAccountRequest, CreateAccountResponse } from "@rime/api-types";
import { ApiFailure, DurableRequests, type ApiClient } from "../api/index.ts";
import {
  bindDeviceKeyToAccount,
  type DbSource,
  registrationSignal,
  saveDeviceKey,
  type Writer,
  type RegistrationProgress,
} from "../storage/index.ts";
import { invalidReply } from "./protocol.ts";
import { wasmCall, type DeviceKey } from "./wasm.ts";
import { registrationClient } from "./writer-client.ts";

export async function rememberDevice(
  source: DbSource,
  key: DeviceKey,
  progress?: RegistrationProgress,
): Promise<void> {
  if (registrationSignal(source) === undefined) throw new TypeError("registration Writer required");
  const bytes = wasmCall(() => key.export(), "storage_failed");
  try {
    await saveDeviceKey(source, key.publicKey, bytes, progress);
  } finally {
    bytes.fill(0);
  }
}

export async function createAccount(
  source: Writer,
  api: ApiClient,
  key: DeviceKey,
  operation: string,
  name: string,
  invite?: string,
): Promise<string> {
  if (api.signer?.publicKey !== key.publicKey) throw new ApiFailure("invalid_request");
  await rememberDevice(source, key);
  const requests = new DurableRequests(source, registrationClient(api, source));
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
