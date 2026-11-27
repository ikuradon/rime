import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  available,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import {
  approveClient,
  listClients,
  loadPending,
  resumeApproval,
  type ClientSettings,
} from "./clients.ts";
import { stubStorage } from "./flow-support.ts";
import { blockedClient, logFailingConfirm, losingSessionReply } from "./session-support.ts";

const minimal = { methods: ["get_public_key"] as const, kinds: [] };

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(4);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});
beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

const stateOf = async (settings: ClientSettings, client: string) =>
  (await listClients(settings)).find((row) => row.client === client);

test.skipIf(!available)(
  "an unblock form bound to a stale generation is refused and the provisional record is cancelled",
  async () => {
    const { settings, client, generation } = await blockedClient(server, 0);
    // 別の端末が先に解除して、もう一度ブロックした（世代が進んだ）。
    await approveClient(settings, client, "unblock", minimal, generation);
    expect((await stateOf(settings, client))?.blocked).toBe(false);
    await expect(
      approveClient(settings, client, "unblock", minimal, generation),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    expect(loadPending(settings)).toBeUndefined();
    expect((await stateOf(settings, client))?.blocked).toBe(false);
  },
  90_000,
);

test.skipIf(!available)(
  "a lost StartSessionRequest reply is resent with the same op_id and then confirmed",
  async () => {
    const { owner, settings, client, generation } = await blockedClient(server, 1);
    const sent: string[] = [];
    const transport = losingSessionReply(server, sent);
    const lossy = { ...settings, api: server.signed(owner.key, transport) };
    await approveClient(lossy, client, "unblock", minimal, generation);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBe(sent[1]);
    expect(loadPending(settings)).toBeUndefined();
    expect(await stateOf(settings, client)).toMatchObject({ blocked: false, connected: true });
  },
  90_000,
);

test.skipIf(!available)(
  "when the server accepted but the log confirmation keeps failing, the operation is resumed",
  async () => {
    const { owner, settings, client, generation } = await blockedClient(server, 2);
    const broken = { ...settings, log: logFailingConfirm(owner.log) };
    await expect(
      approveClient(broken, client, "unblock", minimal, generation),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    // サーバは受理済み。取り消し（cancel_session）は書かず、操作を保存して残す。
    expect(loadPending(settings)).toMatchObject({ stage: "confirm", kind: "unblock" });
    expect(await resumeApproval(settings)).toBe(true);
    expect(loadPending(settings)).toBeUndefined();
    expect(await stateOf(settings, client)).toMatchObject({ blocked: false, connected: true });
  },
  90_000,
);
