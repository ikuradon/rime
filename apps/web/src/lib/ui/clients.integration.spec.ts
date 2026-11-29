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
  resumeApprovals,
  type ClientSettings,
} from "./clients.ts";
import { stubStorage } from "./flow-support.ts";
import {
  blockedClient,
  blockedKeys,
  logFailingConfirm,
  logLosingConfirmResult,
  losingSessionReply,
  shownAt,
} from "./session-support.ts";

const minimal = { methods: ["get_public_key"] as const, kinds: [] };

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(8);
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
    await approveClient(settings, client, "unblock", minimal, shownAt(settings, generation));
    expect((await stateOf(settings, client))?.blocked).toBe(false);
    await expect(
      approveClient(settings, client, "unblock", minimal, shownAt(settings, generation)),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    expect(loadPending(settings)).toEqual([]);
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
    await approveClient(lossy, client, "unblock", minimal, shownAt(lossy, generation));
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBe(sent[1]);
    expect(loadPending(settings)).toEqual([]);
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
      approveClient(broken, client, "unblock", minimal, shownAt(broken, generation)),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    // サーバは受理済み。取り消し（cancel_session）は書かず、操作を保存して残す。
    expect(loadPending(settings)).toMatchObject([{ stage: "confirm", kind: "unblock" }]);
    expect(await resumeApprovals(settings)).toBe(1);
    expect(loadPending(settings)).toEqual([]);
    expect(await stateOf(settings, client)).toMatchObject({ blocked: false, connected: true });
  },
  90_000,
);

test.skipIf(!available)(
  "a confirm_session already committed in the log lets the operation finish once the log shows it",
  async () => {
    const { owner, settings, client, generation } = await blockedClient(server, 3);
    const lying = { ...settings, log: logLosingConfirmResult(owner.log) };
    // 確定の応答を失っても、書き直す前の照合（R2）で、この操作の確定（接続の位置が P）をログから確かめて終える。
    await expect(
      approveClient(lying, client, "unblock", minimal, shownAt(lying, generation)),
    ).resolves.toMatchObject({ state: "known" });
    expect(loadPending(settings)).toEqual([]);
    expect(await resumeApprovals(settings)).toBe(0);
    expect(await stateOf(settings, client)).toMatchObject({ blocked: false, connected: true });
  },
  90_000,
);

test.skipIf(!available)(
  "a 2xx reply whose body is lost is resent with the same op_id, never cancelled",
  async () => {
    const { owner, settings, client, generation } = await blockedClient(server, 4);
    const sent: string[] = [];
    const transport = losingSessionReply(server, sent, "garble");
    const api = server.signed(owner.key, transport);
    await approveClient(
      { ...settings, api },
      client,
      "unblock",
      minimal,
      shownAt({ ...settings, api }, generation),
    );
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBe(sent[1]);
    expect(await stateOf(settings, client)).toMatchObject({ blocked: false, connected: true });
  },
  90_000,
);

test.skipIf(!available)(
  "one operation finishing does not erase another operation's saved resume info",
  async () => {
    const { owner, settings, first, second } = await blockedKeys(server, 5, 2);
    const stuck = { ...settings, log: logFailingConfirm(owner.log) };
    await expect(
      approveClient(stuck, first.key, "unblock", minimal, shownAt(stuck, first.generation)),
    ).rejects.toMatchObject({ code: "conflict" });
    // 別のクライアントの承認は普通に完了する（タブをまたいだ並行を模す）。
    await approveClient(
      settings,
      second.key,
      "unblock",
      minimal,
      shownAt(settings, second.generation),
    );
    expect(loadPending(settings).map((entry) => entry.client)).toEqual([first.key]);
    expect(await resumeApprovals(settings)).toBe(1);
    expect(loadPending(settings)).toEqual([]);
    expect((await stateOf(settings, first.key))?.blocked).toBe(false);
  },
  90_000,
);
