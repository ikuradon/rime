import type { ApiClient } from "../api/client.ts";
import { checkRegistration, registrationSignal, type Writer } from "../storage/index.ts";

export function registrationClient(api: ApiClient, writer: Writer): ApiClient {
  const signal = registrationSignal(writer);
  if (signal === undefined) throw new TypeError("registration Writer required");
  return api.withSignal(signal).withGuard(() => checkRegistration(writer));
}
