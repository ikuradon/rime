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
import {
  connected,
  permission,
  simultaneousPosts,
  tabStorage,
} from "./clients-logout-test-support.ts";
import { required, stubStorage } from "./flow-support.ts";

beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

async function rowOf(settings: ClientSettings, client: string) {
  return required(
    (await listClients(settings)).find((row) => row.client === client),
    "client row",
  );
}

function withEndTransport(settings: ClientSettings, server: DeviceServer, transport: typeof fetch) {
  const api = new ApiClient(
    settings.api.origin,
    settings.api.signer,
    (input, options) =>
      requestUrl(input).endsWith("/v1/sessions/end")
        ? transport(input, options)
        : server.forward(input, options),
    server.address,
    settings.api.protocol,
  );
  return { ...settings, api };
}

function droppingEnd(settings: ClientSettings, server: DeviceServer, sent: Uint8Array[]) {
  return withEndTransport(settings, server, async (input, options) => {
    const body = options?.body;
    if (body instanceof Uint8Array) sent.push(new Uint8Array(body));
    if (sent.length === 1) throw new Error("connection lost before session end");
    const response = await server.forward(input, options);
    if (sent.length === 2) {
      await response.body?.cancel();
      throw new Error("session end committed but its reply was lost");
    }
    return response;
  });
}

const protocols = [
  { protocol: 1, mode: "legacy" },
  { protocol: 2, mode: "shared" },
] as const;
const logHead = async (log: PermissionLog) => (await snapshotOf(log)).head;
const confirmedEnd = {
  connected: false,
  logoutPending: false,
  session: { state: "logged_out", generation: 2 },
};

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
      expect(await rowOf(settings, client)).toMatchObject(confirmedEnd);
      expect(sent).toHaveLength(2);
      expect(expectSameBytes(sent)).toBe(true);
      expect(await logHead(settings.log)).toEqual(afterLogout);
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "two tabs resume the same saved logout concurrently",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client } = await connected(server, 1);
      const lossy = droppingEnd(settings, server, []);
      await expect(logoutClient(lossy, await rowOf(settings, client))).rejects.toMatchObject({
        code: "network",
      });
      const head = await logHead(settings.log);
      const requests = simultaneousPosts(server);
      const tab = withEndTransport(settings, server, requests.transport);
      expect(await Promise.all([resumeLogouts(tab), resumeLogouts({ ...tab })])).toEqual([1, 1]);
      expect(await rowOf(settings, client)).toMatchObject(confirmedEnd);
      expect(requests.status).toEqual([200, 200]);
      expect(expectSameBytes(requests.sent)).toBe(true);
      expect(await logHead(settings.log)).toEqual(head);
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "a 409 from simultaneous independent logouts is reconciled without reloading",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client } = await connected(server, 1);
      const requests = simultaneousPosts(server);
      const tab = withEndTransport(settings, server, requests.transport);
      // 両方が別々の操作 ID を作った場合を再現する。
      const other = { ...tab, pending: tabStorage() };
      const row = await rowOf(settings, client);
      await Promise.all([logoutClient(tab, row), logoutClient(other, row)]);
      expect(requests.status.toSorted((a, b) => a - b)).toEqual([200, 409]);
      expect(expectSameBytes(requests.sent)).toBe(false);
      expect(await rowOf(tab, client)).toMatchObject(confirmedEnd);
      expect(await rowOf(other, client)).toMatchObject(confirmedEnd);
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "a definitive refusal stops automatic retries, but a user can try again",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client } = await connected(server, 1);
      const refuse = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ error: { code: "forbidden" } }, { status: 403 }));
      const rejected = withEndTransport(settings, server, refuse);
      await expect(logoutClient(rejected, await rowOf(settings, client))).rejects.toMatchObject({
        code: "forbidden",
        client,
      });
      expect(await resumeLogouts(rejected)).toBe(0);
      expect(refuse).toHaveBeenCalledTimes(1);
      const remaining = await rowOf(settings, client);
      expect(remaining).toMatchObject({
        connected: false,
        logoutPending: false,
        session: { state: "known", generation: 1 },
      });
      await logoutClient(settings, remaining);
      expect(await rowOf(settings, client)).toMatchObject(confirmedEnd);
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "the settings action logs out a previously interrupted known row",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client } = await connected(server, 1);
      await append(settings, {
        kind: "restrict",
        client,
        operationId: opId(),
        effect: { kind: "logout" },
      });
      const row = await rowOf(settings, client);
      expect(row).toMatchObject({
        connected: false,
        logoutPending: false,
        session: { state: "known", generation: 1 },
      });
      await logoutClient(settings, row);
      expect(await rowOf(settings, client)).toMatchObject(confirmedEnd);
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
