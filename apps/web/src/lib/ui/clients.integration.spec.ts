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
  restrictClient,
  resumeApprovals,
  type ClientSettings,
} from "./clients.ts";
import { stubStorage } from "./flow-support.ts";
import { snapshotOf } from "./client-settings.ts";
import { ApprovalStopped } from "./client-reapproval.ts";
import {
  blockedClient,
  blockedKeys,
  logFailingConfirm,
  logLosingConfirmResult,
  losingSessionReply,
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

/** 取り消し（cancel_session）の追記だけが一時的に失敗する（ログは読める）。 */
function logFailingCancel(log: ClientSettings["log"]): ClientSettings["log"] {
  return {
    ...log,
    catchUp: log.catchUp.bind(log),
    appendDecision: (after, entry) =>
      entry.kind === "cancel_session"
        ? Promise.resolve({ result: "unavailable", reason: "transport" } as const)
        : log.appendDecision(after, entry),
  };
}

/** 仮の記録（approve_session）の追記が、ずっと届かない（照合の送り直しも）。 */
function logProvisionalDown(log: ClientSettings["log"]): ClientSettings["log"] {
  return {
    ...log,
    catchUp: log.catchUp.bind(log),
    appendDecision: (after, entry) =>
      entry.kind === "approve_session"
        ? Promise.resolve({ result: "unavailable", reason: "transport" } as const)
        : log.appendDecision(after, entry),
  };
}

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
    await approveClient(lossy, client, "unblock", minimal, generation);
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
      approveClient(broken, client, "unblock", minimal, generation),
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
  "a confirm_session already committed in the log lets the saved operation finish",
  async () => {
    const { owner, settings, client, generation } = await blockedClient(server, 3);
    const lying = { ...settings, log: logLosingConfirmResult(owner.log) };
    await expect(
      approveClient(lying, client, "unblock", minimal, generation),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    expect(loadPending(settings)).toHaveLength(1);
    // 再開: 同じ op ID の確定がすでにログにある。同じ内容なので完了として扱う。
    expect(await resumeApprovals(settings)).toBe(1);
    expect(loadPending(settings)).toEqual([]);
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
    await approveClient({ ...settings, api }, client, "unblock", minimal, generation);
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
      approveClient(stuck, first.key, "unblock", minimal, first.generation),
    ).rejects.toMatchObject({ code: "conflict" });
    // 別のクライアントの承認は普通に完了する（タブをまたいだ並行を模す）。
    await approveClient(settings, second.key, "unblock", minimal, second.generation);
    expect(loadPending(settings).map((entry) => entry.client)).toEqual([first.key]);
    expect(await resumeApprovals(settings)).toBe(1);
    expect(loadPending(settings)).toEqual([]);
    expect((await stateOf(settings, first.key))?.blocked).toBe(false);
  },
  90_000,
);

test.skipIf(!available)(
  "N3: when the server refuses and the cancellation cannot be written, the saved operation is kept until the cancellation is",
  async () => {
    const { owner, settings, client, generation } = await blockedClient(server, 6);
    await approveClient(settings, client, "unblock", minimal, generation);
    // 取り消し（cancel_session）の追記だけが一時的に失敗する。
    const failing = { ...settings, log: logFailingCancel(owner.log) };
    // 古い世代のフォーム: サーバがはっきり拒否する（この操作は効かない）。
    const refused = await approveClient(failing, client, "unblock", minimal, generation).catch(
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(ApprovalStopped);
    expect(refused).toMatchObject({ code: "conflict" });
    // 仮の記録は残っている。取り消しを書くまで、再開の情報（取り消しの段階）を消さない。
    const provisional = async () =>
      [...(await snapshotOf(settings.log)).pending.values()].filter(
        ({ record }) => record.kind === "approve_session",
      );
    expect(await provisional()).toHaveLength(1);
    expect(loadPending(settings)).toMatchObject([{ stage: "cancel", client }]);
    // 再開: 取り消しを書いて保存を消す。結果は停止のまま（承認し直しとは数えない）。
    const settled: unknown[] = [];
    await expect(
      resumeApprovals(settings, (_, error) => {
        settled.push(error);
      }),
    ).rejects.toBeInstanceOf(ApprovalStopped);
    expect(settled).toHaveLength(1);
    expect(settled[0]).toBeInstanceOf(ApprovalStopped);
    expect(await provisional()).toEqual([]);
    expect(loadPending(settings)).toEqual([]);
    expect(await stateOf(settings, client)).toMatchObject({ blocked: false, connected: true });
  },
  90_000,
);

test.skipIf(!available)(
  "t198-1: an unblock whose provisional record could not be checked is not resumed past a later revoke of the same client",
  async () => {
    const { owner, settings, client, generation } = await blockedClient(server, 7);
    const down = { ...settings, log: logProvisionalDown(owner.log) };
    await expect(approveClient(down, client, "unblock", minimal, generation)).rejects.toMatchObject(
      { code: "unavailable" },
    );
    expect(loadPending(settings)).toMatchObject([{ stage: "provisional", kind: "unblock" }]);
    // 送ったあとで、別の端末が同じアプリの許可を取り消す（サーバの世代は進まない）。
    await restrictClient(settings, client, "revoke", generation);
    await expect(resumeApprovals(settings)).rejects.toBeInstanceOf(ApprovalStopped);
    expect(loadPending(settings)).toEqual([]);
    expect(await stateOf(settings, client)).toMatchObject({ blocked: true });
  },
  90_000,
);
