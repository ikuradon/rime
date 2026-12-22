/* oxlint-disable import/max-dependencies -- each case walks a real server from the log to the answer and the settings */
// t508: つなぎ直しの確定を待つ間の確認には、どの経路でも終わりがある（docs/architecture.md 4.4.7）。
import type { ClientSession, JobOutcome } from "@rime/api-types";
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
import { append } from "./client-settings.ts";
import { listClients, type ClientSettings } from "./clients.ts";
import { required, stubStorage } from "./flow-support.ts";

beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

const hour = 3600;
const userKey = "ee".repeat(32);
const peer = "12".repeat(32);
const before: PermissionsV2 = { signKinds: [1, 7], crypto: [], decryptAll: true };
const chosen: PermissionsV2 = { signKinds: [6], crypto: [] };

type Owner = Awaited<ReturnType<typeof owner>> & { signerKey: string };

/** この端末の設定。`ago`: ログに書く時刻をこの秒数だけ前にする。`outcomes`: サーバの代わりに答える job の結果。 */
async function settingsOf(
  server: DeviceServer,
  device: Owner,
  { ago = 0, outcomes = [] }: { ago?: number; outcomes?: JobOutcome[] } = {},
): Promise<ClientSettings> {
  const fetcher: typeof fetch = (input, init) => {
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

/** 新しい接続を、履歴と確定まで書く。 */
async function connectAgain(server: DeviceServer, device: Owner, client: string): Promise<void> {
  const record = connect(client);
  const { jobId } = record;
  const settings = await settingsOf(server, device, {
    outcomes: [
      {
        job_id: jobId,
        state: "completed",
        response_fence: 6,
        response_event_id: jobId,
        session_applied: true,
      },
    ],
  });
  await append(settings, record);
  const history = await settings.log.appendApproval?.(await current(settings.log), {
    kind: "job_history",
    jobId,
    executionFence: 6,
    responseEventId: jobId,
    jobDeadline: settings.api.now() + 300,
    client,
    display: { appName: "app", method: "connect" },
    mode: "manual",
    result: "ok",
  });
  expect(history?.result).toBe("appended");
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

test.skipIf(!available)(
  "t508: the settings page itself settles a connection whose job has ended, so the next change is saved",
  async () => {
    await withApp(async (server, device, client) => {
      const record = connect(client);
      const settings = await settingsOf(server, device, {
        outcomes: [{ job_id: record.jobId, state: "closed", session_applied: false }],
      });
      await append(settings, record);
      const row = await rowOf(settings, client);
      await expect(setSignKind(settings, row, 16, true)).rejects.toMatchObject({
        code: "conflict",
      });
      expect((await current(settings.log)).pending.has(record.jobId)).toBe(false);
      await setSignKind(settings, await rowOf(settings, client), 16, true);
      expect((await rowOf(settings, client)).permissionsV2).toEqual({
        ...before,
        signKinds: [1, 7, 16],
      });
    });
  },
  60_000,
);
