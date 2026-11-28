import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  available,
  expectSameBytes,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { ApiClient, opId } from "../api/index.ts";
import type { PermissionLog } from "../sync/index.ts";
import { append, snapshotOf } from "./client-settings.ts";
import {
  approveClient,
  listClients,
  logoutClient,
  resumeLogouts,
  restrictClient,
  type ClientSettings,
} from "./clients.ts";
import { browser, required, stubStorage } from "./flow-support.ts";
import { syncMembership } from "./membership.ts";
import { Registration } from "./registration-flow.ts";
import { settingsOf } from "./session-support.ts";

const permission = { methods: ["sign_event"] as const, kinds: [{ from: 1, to: 1 }] };

beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

async function connected(server: DeviceServer, protocol: 1 | 2) {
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

async function rowOf(settings: ClientSettings, client: string) {
  return required(
    (await listClients(settings)).find((row) => row.client === client),
    "client row",
  );
}

function droppingEnd(settings: ClientSettings, server: DeviceServer, sent: Uint8Array[]) {
  const api = new ApiClient(
    settings.api.origin,
    settings.api.signer,
    async (input, options) => {
      if (!requestUrl(input).endsWith("/v1/sessions/end")) return server.forward(input, options);
      const body = options?.body;
      if (body instanceof Uint8Array) sent.push(new Uint8Array(body));
      if (sent.length === 1) throw new Error("connection lost before session end");
      const response = await server.forward(input, options);
      if (sent.length === 2) {
        await response.body?.cancel();
        throw new Error("session end committed but its reply was lost");
      }
      return response;
    },
    server.address,
    settings.api.protocol,
  );
  return { ...settings, api };
}

const protocols = [
  { protocol: 1, mode: "legacy" },
  { protocol: 2, mode: "shared" },
] as const;
const logHead = async (log: PermissionLog) => (await snapshotOf(log)).head;

test.skipIf(!available).each(protocols)(
  "$mode keeps logout pending after a dropped POST, then reconciles a lost reply",
  async ({ protocol, mode }) => {
    const server = await launchDeviceServer(1, undefined, {
      RIME_JOB_PROTOCOL: mode,
    });
    try {
      const { settings, client } = await connected(server, protocol);
      const row = await rowOf(settings, client);
      expect(row.session).toMatchObject({ state: "known", generation: 1 });
      const sent: Uint8Array[] = [];
      const lossy = droppingEnd(settings, server, sent);

      await expect(logoutClient(lossy, row)).rejects.toMatchObject({ code: "network" });
      expect(await rowOf(settings, client)).toMatchObject({
        connected: false,
        logoutPending: true,
        session: row.session,
      });
      const afterLogout = await logHead(settings.log);

      await expect(resumeLogouts(lossy)).rejects.toMatchObject({ code: "network" });
      expect(await rowOf(settings, client)).toMatchObject({
        logoutPending: true,
        session: { state: "logged_out", generation: 2 },
      });
      expect(await resumeLogouts(lossy)).toBe(1);
      expect(await rowOf(settings, client)).toMatchObject({
        connected: false,
        logoutPending: false,
        session: { state: "logged_out", generation: 2 },
      });
      expect(sent).toHaveLength(2);
      expect(expectSameBytes(sent)).toBe(true);
      expect(await logHead(settings.log)).toEqual(afterLogout);
    } finally {
      await server.close();
    }
  },
  60_000,
);

const replacements = [
  { action: "re-approval", generation: 1, replace: reapprove },
  { action: "block and unblock", generation: 3, replace: blockAndUnblock },
];

async function reapprove(settings: ClientSettings, client: string): Promise<void> {
  await approveClient(settings, client, "reauthorize", permission, 1);
}

async function blockAndUnblock(settings: ClientSettings, client: string): Promise<void> {
  await restrictClient(settings, client, "block", 1);
  await approveClient(settings, client, "unblock", permission, 2);
}

test.skipIf(!available).each(replacements)(
  "pending logout does not end a connection established by $action",
  async ({ generation, replace }) => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client } = await connected(server, 1);
      const sent: Uint8Array[] = [];
      const lossy = droppingEnd(settings, server, sent);
      await expect(logoutClient(lossy, await rowOf(settings, client))).rejects.toMatchObject({
        code: "network",
      });
      await replace(settings, client);

      await expect(resumeLogouts(lossy)).rejects.toMatchObject({ code: "conflict" });
      expect(sent).toHaveLength(1);
      expect(await rowOf(settings, client)).toMatchObject({
        connected: true,
        logoutPending: false,
        session: { state: "known", generation },
      });
    } finally {
      await server.close();
    }
  },
  60_000,
);
