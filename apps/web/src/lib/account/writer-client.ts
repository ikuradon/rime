import type { ApiClient } from "../api/client.ts";
import {
  checkRegistration,
  isQrCleanupWriter,
  readQrRecords,
  registrationSignal,
  type QrScope,
  type Writer,
} from "../storage/index.ts";

export function registrationClient(
  api: ApiClient,
  writer: Writer,
  cleanupScope?: QrScope,
): ApiClient {
  const signal = registrationSignal(writer);
  if (signal === undefined) throw new TypeError("registration Writer required");
  if (isQrCleanupWriter(writer) !== (cleanupScope !== undefined))
    throw new TypeError("QR cleanup scope required");
  const client = api.withSignal(signal).withGuard(() => checkRegistration(writer));
  if (!cleanupScope) return client;
  if (api.origin !== cleanupScope.origin || api.signer?.publicKey !== cleanupScope.key)
    throw new TypeError("QR cleanup signer mismatch");
  return client.withGuard(async (method, target, body) => {
    if (
      method === "GET" &&
      [
        "/v1/server",
        cleanupScope.peer === undefined ? "/v1/devices/self/enrollments" : "/v1/devices",
      ].includes(target)
    )
      return;
    if (method === "POST" && new TextDecoder().decode(body) === '{"step":"cancel"}') {
      const records = await readQrRecords(writer, cleanupScope);
      if (
        records.some(
          (record) =>
            record.result === undefined &&
            record.ticket !== undefined &&
            target === `/v1/enrollments/${record.ticket.id}/messages`,
        )
      ) {
        await checkRegistration(writer);
        return;
      }
    }
    throw new TypeError("request outside QR cleanup scope");
  });
}
