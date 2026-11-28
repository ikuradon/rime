import type { DeviceServer } from "../account/integration-support.ts";
import { opId } from "../api/index.ts";
import { append, type ClientSettings } from "./client-settings.ts";
import { browser } from "./flow-support.ts";
import { syncMembership } from "./membership.ts";
import { Registration } from "./registration-flow.ts";
import { settingsOf } from "./session-support.ts";

export const permission = { methods: ["sign_event"] as const, kinds: [{ from: 1, to: 1 }] };

export function simultaneousPosts(server: DeviceServer) {
  const both = Promise.withResolvers<void>();
  const sent: Uint8Array[] = [];
  const status: number[] = [];
  const transport: typeof fetch = async (input, options) => {
    const body = options?.body;
    if (!(body instanceof Uint8Array)) throw new TypeError("expected the logout body");
    sent.push(new Uint8Array(body));
    if (sent.length === 2) both.resolve();
    await both.promise;
    const response = await server.forward(input, options);
    status.push(response.status);
    return response;
  };
  return { transport, sent, status };
}

export function tabStorage(): NonNullable<ClientSettings["pending"]> {
  const entries = new Map<string, string>();
  return {
    get length() {
      return entries.size;
    },
    key: (i) => [...entries.keys()][i] ?? null,
    getItem: (key) => entries.get(key) ?? null,
    setItem(key, value) {
      entries.set(key, value);
    },
    removeItem(key) {
      entries.delete(key);
    },
  };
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
  return { settings, client };
}
