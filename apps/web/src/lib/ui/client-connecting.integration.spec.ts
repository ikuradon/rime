/* oxlint-disable import/max-dependencies, eslint/max-lines -- each case walks a real server from the log to the answer and the settings */
// t508: つなぎ直しの確定を待つ間の確認には、どの経路でも終わりがある（docs/architecture.md 4.4.7）。
import type { ClientSession, JobOutcome } from "@rime/api-types";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { ApiClient, opId } from "../api/index.ts";
import { Jobs } from "../signer/jobs.ts";
import { permissionsFor } from "../signer/ledger.ts";
import { sharedProposal } from "../signer/shared-proposal.ts";
import { openPermissionLog } from "../sync/index.ts";
import {
  current,
  decision,
  dispose,
  owner,
  pair,
  rotate,
  rotationVersion,
} from "../sync/integration-support.ts";
import { wasmForSync } from "../sync/signed-record-support.ts";
import type { LogDecision, PermissionsV2 } from "../sync/types.ts";
import { narrowTo, setSignKind } from "./client-permissions.ts";
import { clientBasis, withClientSection } from "./client-send-gate.ts";
import { append } from "./client-settings.ts";
import { listClients, type ClientSettings } from "./clients.ts";
import { required, stubStorage } from "./flow-support.ts";

beforeEach(() => {
  stubStorage();
  vi.stubGlobal("indexedDB", new IDBFactory());
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const hour = 3600;
const userKey = "ee".repeat(32);
const peer = "12".repeat(32);
const before: PermissionsV2 = { signKinds: [1, 7], crypto: [], decryptAll: true };
const chosen: PermissionsV2 = { signKinds: [6], crypto: [] };

type Owner = Awaited<ReturnType<typeof owner>> & { signerKey: string };

interface Setup {
  /** ログに書く時刻を、この秒数だけ前にする。 */
  ago?: number;
  /** サーバの代わりに答える job の結果。 */
  outcomes?: JobOutcome[];
  /** job の結果だけは、はじめのこの回数、サーバに聞けない。 */
  lost?: number;
}

/** この端末の設定。 */
async function settingsOf(
  server: DeviceServer,
  device: Owner,
  { ago = 0, outcomes = [], lost = 0 }: Setup = {},
): Promise<ClientSettings> {
  let failures = lost;
  const fetcher: typeof fetch = (input, init) => {
    if (failures > 0 && requestUrl(input).endsWith("/outcome")) {
      failures -= 1;
      return Promise.reject(new TypeError("offline"));
    }
    const outcome = outcomes.find(({ job_id: job }) =>
      requestUrl(input).endsWith(`/jobs/${job}/outcome`),
    );
    return outcome === undefined
      ? server.forward(input, init)
      : Promise.resolve(Response.json(outcome));
  };
  const api = new ApiClient(server.publicOrigin, 2, device.key, fetcher, server.publicOrigin);
  // 要求の署名は今の時刻のまま、ログの記録の時刻だけを前にする。
  const dated = new Proxy(api, {
    get(target, name) {
      if (name === "now") return () => target.now() - ago;
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
  const log = openPermissionLog({
    wasm: await wasmForSync(),
    api: dated,
    key: device.key,
    db: device.db,
    accountId: device.account,
    anchor: device.anchor,
  });
  return { api, log, accountId: device.account, signerKey: device.signerKey };
}

/** 前の許可（`before`）でつながっているアプリを作り、サーバの行の署名鍵 B を返す。 */
async function known(settings: ClientSettings, client: string): Promise<string> {
  const operationId = opId();
  await append(settings, {
    kind: "approve_session",
    client,
    operationId,
    expectedGeneration: 0,
    effect: { kind: "reauthorize", permissionsV2: before },
  });
  const session = await settings.api.request<ClientSession>("POST", "/v1/sessions", {
    op_id: operationId,
    account_id: settings.accountId,
    client_key: client,
    expected_generation: 0,
  });
  await append(settings, { kind: "confirm_session", operationId });
  return session.signer_key;
}

const connect = (client: string): Extract<LogDecision, { kind: "decision" }> =>
  decision(client, opId(), { kind: "connect", permissionsV2: chosen });

const completed = (jobId: string): JobOutcome => ({
  job_id: jobId,
  state: "completed",
  response_fence: 6,
  response_event_id: jobId,
  session_applied: true,
});

/** 接続の承認と、応答を送れたという履歴を書く。確定はまだ書かない。 */
async function answered(
  settings: ClientSettings,
  record: ReturnType<typeof connect>,
  jobDeadline = settings.api.now() + 300,
): Promise<void> {
  const { client, jobId } = record;
  await append(settings, record);
  const history = await settings.log.appendApproval?.(await current(settings.log), {
    kind: "job_history",
    jobId,
    executionFence: 6,
    responseEventId: jobId,
    jobDeadline,
    client,
    display: { appName: "app", method: "connect" },
    mode: "manual",
    result: "ok",
  });
  expect(history?.result).toBe("appended");
}

/** 新しい接続を、履歴と確定まで書く。 */
async function connectAgain(server: DeviceServer, device: Owner, client: string): Promise<void> {
  const record = connect(client);
  const { jobId } = record;
  const settings = await settingsOf(server, device, { outcomes: [completed(jobId)] });
  await answered(settings, record);
  await append(settings, { kind: "confirm", jobId });
}

/** 端末が増えて、チェックポイントが公開される。24 時間より前の依頼は、ここでログから消える。 */
async function checkpoint(server: DeviceServer, device: Owner): Promise<void> {
  const { log } = await settingsOf(server, device);
  const added = await pair(server, device.account, device, (await current(log)).anchor);
  try {
    await rotate(log, await rotationVersion(log, device.key.publicKey));
  } finally {
    dispose(added);
  }
}

const ways = [
  ["bunker", () => ({})],
  ["nostrconnect", (jobDeadline: number) => ({ outbound: { executionFence: 6, jobDeadline } })],
] as const;

/** 25 時間前につながったが、確定を書けず、依頼もチェックポイントでログから消えた接続。その job ID を返す。 */
async function droppedConnect(
  server: DeviceServer,
  device: Owner,
  client: string,
  made: (typeof ways)[number][1],
): Promise<string> {
  const jobId = opId();
  const settings = await settingsOf(server, device, { ago: 25 * hour });
  const deadline = settings.api.now() - 25 * hour + 300;
  const record = { ...connect(client), requestId: jobId, jobId, ...made(deadline) };
  await answered(settings, record, deadline);
  await checkpoint(server, device);
  const dropped = await current(settings.log);
  expect(dropped.currentRequest(client, jobId)).toBeUndefined();
  expect(dropped.pending.has(jobId)).toBe(true);
  return jobId;
}

/** アプリの次の依頼（kind 1 の署名と、初めての相手からの復号）への答え。 */
async function next({ api, log }: ClientSettings, client: string) {
  const snapshot = await permissionsFor(log, new Jobs(api), 0, decision(client, opId()));
  const context = { now: api.now(), userKey, relays: [] };
  const event = { kind: 1, created_at: 1, tags: [], content: "", pubkey: userKey };
  return [
    sharedProposal(snapshot, client, { id: "s", method: "sign_event", event }, context).kind,
    sharedProposal(
      snapshot,
      client,
      { id: "d", method: "nip44_decrypt", peer, ciphertext: "x" },
      context,
    ).kind,
  ];
}

const rowOf = async (settings: ClientSettings, client: string) =>
  required(
    (await listClients(settings)).find((row) => row.client === client),
    "client row",
  );

async function withApp(
  run: (server: DeviceServer, device: Owner, client: string) => Promise<void>,
): Promise<void> {
  const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
  try {
    const device = { ...(await owner(server, 0)), signerKey: "" };
    const key = server.wasm.DeviceKey.generate();
    const client = key.publicKey;
    key.free();
    const settings = await settingsOf(server, device);
    await rotate(settings.log, await rotationVersion(settings.log, device.key.publicKey));
    device.signerKey = await known(settings, client);
    await run(server, device, client);
    dispose(device);
  } finally {
    await server.close();
  }
}

// サーバはこの接続の job を知らない（404）。誰も結果を確かめられない。
test.skipIf(!available).each([
  ["the server lost it more than 48 hours ago", 49, () => Promise.resolve(), before, "allow"],
  ["a checkpoint dropped its request", 25, checkpoint, before, "allow"],
  ["a newer connection of the app was confirmed", 1, connectAgain, chosen, "ask"],
] as const)(
  "t508: an unsettled bunker connection does not hold the app when %s",
  async (_, hours, then, permissions, answer) => {
    await withApp(async (server, device, client) => {
      await append(await settingsOf(server, device, { ago: hours * hour }), connect(client));
      await then(server, device, client);
      const settings = await settingsOf(server, device);
      // 接続を確定したことにはしない: 前の（または、後の接続の）許可のまま。
      expect(await next(settings, client)).toEqual([answer, answer]);
      const row = await rowOf(settings, client);
      expect(row.permissionsV2).toEqual(permissions);
      await setSignKind(settings, row, 16, true);
      expect((await rowOf(settings, client)).permissionsV2?.signKinds).toEqual([
        ...permissions.signKinds,
        16,
      ]);
    });
  },
  60_000,
);

test.skipIf(!available)(
  "t508: while a new connection waits, requests are asked and the settings page leaves every permission as it is",
  async () => {
    await withApp(async (server, device, client) => {
      const settings = await settingsOf(server, device);
      await append(await settingsOf(server, device, { ago: 47 * hour }), connect(client));
      expect(await next(settings, client)).toEqual(["ask", "ask"]);
      const row = await rowOf(settings, client);
      const { head } = await current(settings.log);
      await expect(setSignKind(settings, row, 16, true)).rejects.toMatchObject({
        code: "conflict",
      });
      // 2 段の縮小は、1 段目の取り消しも書かない。
      await expect(narrowTo(settings, row, { signKinds: [1], crypto: [] })).rejects.toMatchObject({
        code: "conflict",
      });
      expect((await current(settings.log)).head).toEqual(head);
      // 残す許可の無い取り消しは、待っている間も、すぐに効く。
      await expect(narrowTo(settings, row, { signKinds: [], crypto: [] })).resolves.toBe("revoked");
      expect((await rowOf(settings, client)).permissionsV2).toEqual({ signKinds: [], crypto: [] });
    });
  },
  60_000,
);

type Row = Awaited<ReturnType<typeof rowOf>>;

/** 設定の画面の一回の操作（routes/clients/+page.svelte の `run`）。アプリごとの区間を通す。 */
async function edit(
  settings: ClientSettings,
  client: string,
  change: (section: ClientSettings, row: Row) => Promise<unknown>,
): Promise<void> {
  const basis = await clientBasis(settings.accountId);
  const row = await rowOf(settings, client);
  await withClientSection(settings, client, async (section, begin) => {
    await begin(basis);
    await change(section, row);
  });
}

const allowKind16 = (settings: ClientSettings, client: string): Promise<void> =>
  edit(settings, client, (section, row) => setSignKind(section, row, 16, true));
const keepKind1 = (settings: ClientSettings, client: string): Promise<void> =>
  edit(settings, client, (section, row) => narrowTo(section, row, { signKinds: [1], crypto: [] }));

test.skipIf(!available).each(ways)(
  "t508: the settings page itself settles a %s connection whose job has ended, so the next change is saved",
  async (_, made) => {
    await withApp(async (server, device, client) => {
      const jobId = opId();
      const settings = await settingsOf(server, device, {
        outcomes: [{ job_id: jobId, state: "closed", session_applied: false }],
      });
      const outbound = made(settings.api.now() + 300);
      await append(settings, { ...connect(client), requestId: jobId, jobId, ...outbound });
      // 画面の操作に渡すログは、確定や取り消しを今も通さない。
      const cancel = withClientSection(settings, client, async ({ log }) =>
        log.appendDecision(await current(log), { kind: "cancel", jobId }),
      );
      await expect(cancel).rejects.toMatchObject({ code: "forbidden" });
      await expect(allowKind16(settings, client)).rejects.toMatchObject({ code: "conflict" });
      // 1 回目は接続を片付けるだけで、選んだ変更を勝手にやり直さない。
      expect((await current(settings.log)).pending.size).toBe(0);
      expect((await rowOf(settings, client)).permissionsV2).toEqual(before);
      await allowKind16(settings, client);
      expect((await rowOf(settings, client)).permissionsV2).toEqual({
        ...before,
        signKinds: [1, 7, 16],
      });
    });
  },
  60_000,
);

test.skipIf(!available)(
  "t508: a connection the server still reports as made gets its chosen scope after a checkpoint dropped its request",
  async () => {
    await withApp(async (server, device, client) => {
      const jobId = await droppedConnect(server, device, client, ways[0][1]);
      const settings = await settingsOf(server, device, { outcomes: [completed(jobId)] });
      expect(await next(settings, client)).toEqual(["ask", "ask"]);
      expect((await rowOf(settings, client)).permissionsV2).toEqual(chosen);
    });
  },
  60_000,
);

test.skipIf(!available).each(ways)(
  "t530: a settings change before the app's next request first gives a made %s connection its chosen scope",
  async (_, made) => {
    await withApp(async (server, device, client) => {
      const jobId = await droppedConnect(server, device, client, made);
      const settings = await settingsOf(server, device, { outcomes: [completed(jobId)] });
      await expect(allowKind16(settings, client)).rejects.toMatchObject({ code: "conflict" });
      expect((await rowOf(settings, client)).permissionsV2).toEqual(chosen);
      await allowKind16(settings, client);
      expect((await rowOf(settings, client)).permissionsV2).toEqual({
        ...chosen,
        signKinds: [6, 16],
      });
    });
  },
  60_000,
);

test.skipIf(!available).each(ways)(
  "t530: when the server cannot be asked about a %s connection, only a full revoke is saved",
  async (_, made) => {
    await withApp(async (server, device, client) => {
      await droppedConnect(server, device, client, made);
      const settings = await settingsOf(server, device, { lost: Infinity });
      const { head } = await current(settings.log);
      await expect(allowKind16(settings, client)).rejects.toMatchObject({ code: "network" });
      expect((await current(settings.log)).head).toEqual(head);
      const row = await rowOf(settings, client);
      await expect(narrowTo(settings, row, { signKinds: [], crypto: [] })).resolves.toBe("revoked");
    });
  },
  60_000,
);

test.skipIf(!available)(
  "t530: a lost first reply about a made nostrconnect connection does not save the change on the old permissions",
  async () => {
    await withApp(async (server, device, client) => {
      const jobId = await droppedConnect(server, device, client, ways[1][1]);
      const settings = await settingsOf(server, device, {
        outcomes: [completed(jobId)],
        lost: 1,
      });
      await expect(allowKind16(settings, client)).rejects.toMatchObject({ code: "conflict" });
      expect((await rowOf(settings, client)).permissionsV2).toEqual(chosen);
      await allowKind16(settings, client);
      expect((await rowOf(settings, client)).permissionsV2).toEqual({
        ...chosen,
        signKinds: [6, 16],
      });
    });
  },
  60_000,
);

test.skipIf(!available).each(ways)(
  "t530: an answer that does not match the log about a %s connection holds changes only until the server forgets it",
  async (_, made) => {
    await withApp(async (server, device, client) => {
      const jobId = await droppedConnect(server, device, client, made);
      const settings = await settingsOf(server, device, {
        outcomes: [{ ...completed(jobId), response_event_id: "ab".repeat(32) }],
      });
      const { head } = await current(settings.log);
      await expect(allowKind16(settings, client)).rejects.toMatchObject({ code: "conflict" });
      await expect(keepKind1(settings, client)).rejects.toMatchObject({ code: "conflict" });
      expect((await current(settings.log)).head).toEqual(head);
      // 本物のサーバは、この job を知らない（404）。
      const forgotten = await settingsOf(server, device);
      await allowKind16(forgotten, client);
      expect((await rowOf(forgotten, client)).permissionsV2).toEqual({
        ...before,
        signKinds: [1, 7, 16],
      });
    });
  },
  60_000,
);
