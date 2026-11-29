import { vi } from "vite-plus/test";
import type { DeviceServer } from "../account/integration-support.ts";
import { opId } from "../api/index.ts";
import { append } from "./client-settings.ts";
import { browser } from "./flow-support.ts";
import { syncMembership } from "./membership.ts";
import { Registration } from "./registration-flow.ts";
import { settingsOf } from "./session-support.ts";

export const permission = { methods: ["sign_event"] as const, kinds: [{ from: 1, to: 1 }] };

export function pausedEnd(server: DeviceServer) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const transport = vi.fn<typeof fetch>(async (input, options) => {
    entered.resolve();
    await release.promise;
    return server.forward(input, options);
  });
  return { transport, entered: entered.promise, release: release.resolve };
}

export async function connected(server: DeviceServer, protocol: 1 | 2) {
  const runtime = { ...(await browser(server)), protocol };
  const registration = await Registration.start(runtime, {
    kind: "dkg",
    name: "Phone",
    invite: server.invite(0),
  });
  const { account } = await registration.run();
  await syncMembership(account);
  const key = runtime.wasm.DeviceKey.generate();
  const client = key.publicKey;
  key.free();
  const settings = settingsOf(account);
  const operationId = opId();
  await append(settings, {
    kind: "approve_session",
    client,
    operationId,
    expectedGeneration: 0,
    effect: {
      kind: "reauthorize",
      ...(protocol === 2
        ? { permissionsV2: { signKinds: [1], crypto: [] } }
        : { permissions: permission }),
    },
  });
  await settings.api.request("POST", "/v1/sessions", {
    op_id: operationId,
    account_id: settings.accountId,
    client_key: client,
    expected_generation: 0,
  });
  await append(settings, { kind: "confirm_session", operationId });
  return { settings, client, account };
}
