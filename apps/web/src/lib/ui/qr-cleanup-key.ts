import { QrChecking } from "../account/qr-cleanup.ts";
import { openCurrentDevice } from "../account/pairing-state.ts";
import { registrationClient } from "../account/writer-client.ts";
import type { ApiClient } from "../api/index.ts";
import type { QrScope, Writer } from "../storage/index.ts";
import { apiFor, type Runtime } from "./runtime.ts";

export function ignoreChecking(error: unknown): void {
  if (!(error instanceof QrChecking)) throw error;
}

export async function withCleanupKey(
  rt: Runtime,
  writer: Writer,
  scope: QrScope,
  work: (api: ApiClient) => Promise<void>,
): Promise<void> {
  const key = await openCurrentDevice(rt.wasm, writer);
  try {
    await work(registrationClient(apiFor(rt, key).interruptOnAbort(), writer, scope));
  } finally {
    key.free();
  }
}
