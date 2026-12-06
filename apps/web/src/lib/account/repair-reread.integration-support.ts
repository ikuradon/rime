// oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function, vitest/no-standalone-expect, typescript/no-unsafe-type-assertion -- Shared R-c2 fixtures against the real server (responses are rewritten as the server's own JSON).
// F9 R-c2 の結合試験の共通の準備（試験だけ。製品には入らない）。
import { expect } from "vite-plus/test";
import { currentSyncRules, type JobOutcome, type SyncHead } from "@rime/api-types";
import { ApiClient, ApiFailure, opId } from "../api/index.ts";
import { loadPairingIdentity, STORES, type Connection } from "../storage/index.ts";
import { pairingKey } from "../storage/pairing.ts";
import { freshFactory, rawPut, tab } from "../storage/test-support.ts";
import { openPermissionLog } from "../sync/index.ts";
import {
  append,
  current as snapshotOf,
  decision,
  rotate,
  rotationVersion,
} from "../sync/integration-support.ts";
import type { HistoryCandidate } from "../sync/shared-types.ts";
import { recordTags } from "../sync/state.ts";
import { LogStore, type LocalLog } from "../sync/store.ts";
import type { RepairCapsule } from "../sync/repair-capsule.ts";
import type { LogRecord } from "../sync/types.ts";
import { encode } from "../sync/wire.ts";
import type { Account } from "../ui/account-flow.ts";
import { requestUrl } from "./integration-support.ts";
import { RepairKit } from "./repair-kit.ts";
import { kitWasm, newBrowser, v2, type Server } from "./repair.integration-support.ts";

export type Wasm = Awaited<ReturnType<typeof kitWasm>>;

export async function savedRow(account: Account): Promise<LocalLog> {
  const row = await new LogStore({
    db: account.rt.db,
    origin: account.api.origin,
    accountId: account.accountId,
    deviceKey: account.key.publicKey,
  }).read();
  if (row === undefined) throw new Error("no saved log");
  return row;
}

/** 試験だけの書き手: 印を付けた、本当に読める記録（タグも正しく付ける）。 */
export async function appendReadable(owner: Account, after: SyncHead, record: LogRecord) {
  const wasm = await kitWasm();
  const { wraps } = await owner.api.request<{ wraps: Parameters<Wasm["openWrap"]>[2][] }>(
    "GET",
    "/v1/sync/keys/self",
  );
  const wrap = wraps.at(-1);
  if (!wrap) throw new Error("no epoch keys");
  const keys = wasm.openWrap(owner.key, owner.accountId, wrap);
  try {
    const sealed = wasm.sealRecord(
      owner.key,
      keys,
      {
        after,
        created_at: owner.api.now(),
        unique_tags: recordTags(keys, record),
        rules_id: currentSyncRules().rules_id,
      },
      encode(record),
    );
    const reply = await owner.api.request<{ result: string }>("POST", "/v1/sync/records", {
      op_id: opId(),
      record: sealed,
    });
    expect(reply.result).toBe("appended");
  } finally {
    keys.free();
  }
}

export type Rewrite = (path: string, body: unknown, count: number) => unknown;

/** GET の応答を書き換える fetch（`seen` に要求の経路を残す）。`Response` を返せばそのまま返す。 */
export function rewriting(server: Server, rewrite: Rewrite = (_path, body) => body) {
  const counts = new Map<string, number>();
  const seen: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const path = new URL(requestUrl(input)).pathname;
    seen.push(path);
    const response = await server.forward(input, init);
    if ((init?.method ?? "GET") !== "GET" || !path.startsWith("/v1/sync/") || !response.ok)
      return response;
    const count = (counts.get(path) ?? 0) + 1;
    counts.set(path, count);
    const body: unknown = await response.json();
    const next = rewrite(path, body, count);
    if (next instanceof Response) return next;
    return new Response(JSON.stringify(next), {
      status: response.status,
      headers: response.headers,
    });
  };
  return { fetcher, seen };
}

export function unavailable(): Response {
  return new Response(JSON.stringify({ error: { code: "unavailable", message: "held" } }), {
    status: 503,
    headers: { "content-type": "application/json" },
  });
}

export function headOfAnchor(wasm: Wasm, bytes: Uint8Array): SyncHead {
  const anchor = wasm.TrustAnchor.fromBytes(bytes);
  try {
    return anchor.head;
  } finally {
    anchor.free();
  }
}

/**
 * 照合済みの確定の履歴を作る: grant の決定と job_history を書き、メンバーを変えて（`change`）世代を公開する。公開の
 * 照合の結果（job の outcome）だけを試験の fetch で答える（shared-rotation.integration.spec.ts と同じ）。
 */
export async function reconciledHistory(
  server: Server,
  owner: Account,
  change: () => Promise<void>,
): Promise<{ jobId: string; candidate: HistoryCandidate }> {
  const wasm = await kitWasm();
  const grant = decision(owner.key.publicKey, opId(), {
    kind: "grant",
    permissionsV2: { signKinds: [1], crypto: [] },
  });
  const responseId = opId();
  const outcome: JobOutcome = {
    job_id: grant.jobId,
    state: "completed",
    response_fence: 6,
    response_event_id: responseId,
    session_applied: false,
  };
  const fetcher: typeof fetch = (input, init) =>
    requestUrl(input).endsWith(`/jobs/${grant.jobId}/outcome`)
      ? Promise.resolve(Response.json(outcome))
      : server.forward(input, init);
  const log = openPermissionLog({
    wasm,
    api: new ApiClient(server.publicOrigin, 2, owner.key, fetcher, server.publicOrigin),
    db: owner.rt.db,
    key: owner.key,
    accountId: owner.accountId,
    anchor: owner.identity.anchor,
    signerKey: owner.identity.signer.groupKey,
  });
  await append(log, grant);
  const candidate: HistoryCandidate = {
    kind: "job_history",
    jobId: grant.jobId,
    executionFence: 6,
    responseEventId: responseId,
    jobDeadline: owner.api.now() + 300,
    client: grant.client,
    display: { appName: "app", method: "sign_event", eventKind: 1, summary: "one post" },
    mode: "manual",
    result: "ok",
  };
  const position = await log.appendApproval?.(await snapshotOf(log), candidate);
  expect(position?.result).toBe("appended");
  await change();
  await rotate(log, await rotationVersion(log, owner.key.publicKey));
  const snapshot = await snapshotOf(log);
  expect(snapshot.shared?.history.has(grant.jobId)).toBe(true);
  return { jobId: grant.jobId, candidate };
}

/** R-b の回を通す（K の診断・開始・失効・N への再共有・公開）。 */
export async function runRepair(
  server: Server,
  file: Uint8Array,
  kitDb: Connection,
  laterAnchor?: Uint8Array,
) {
  const wasm = await kitWasm();
  const repairOpened = await RepairKit.open(
    wasm,
    kitDb,
    server.publicOrigin,
    file,
    server.forward,
    2,
  );
  if (repairOpened.kind !== "failed") throw new Error("expected a diagnosed failure");
  const kit = repairOpened.kit;
  try {
    const begun = await kit.begin();
    if (begun.kind !== "own") throw new Error("expected own round");
    await kit.revoke();
    const webDb = tab(freshFactory());
    const syncWrites: string[] = [];
    const capture: typeof fetch = (input, init) => {
      const path = new URL(requestUrl(input)).pathname;
      if (path.startsWith("/v1/sync/") && init?.method === "POST") syncWrites.push(path);
      return server.forward(input, init);
    };
    const n = await newBrowser(server, webDb, capture);
    try {
      await kit.offer(n.opened.recipient());
      await n.opened.activateRepair();
      const capsule = await kit.handoff();
      if (laterAnchor !== undefined) {
        await rejectAnchorAfterP(server, n, webDb, capsule, laterAnchor);
        expect(syncWrites).toEqual([]);
      }
      const published = await n.opened.publishRepair(capsule);
      await kit.finish();
      return { published, n: { key: n.key, db: webDb }, diagnosis: kit.diagnosis };
    } finally {
      await n.opened.release();
      n.opened.free();
    }
  } finally {
    kit.free();
  }
}

async function rejectAnchorAfterP(
  server: Server,
  n: Awaited<ReturnType<typeof newBrowser>>,
  db: Connection,
  capsule: RepairCapsule,
  anchor: Uint8Array,
) {
  const { publicOrigin: origin } = server;
  const deviceKey = n.key.publicKey;
  const identity = await loadPairingIdentity(db, origin, deviceKey);
  if (identity === undefined) throw new Error("N has no recorded handoff");
  const store = new LogStore({ db, origin, accountId: identity.accountId, deviceKey });
  const saved = await store.read();
  const id = pairingKey(origin, deviceKey);
  await rawPut(db, STORES.meta, id, { ...identity, anchor });
  try {
    await expect(n.opened.publishRepair(capsule)).rejects.toEqual(new ApiFailure("conflict"));
    expect(await store.read()).toEqual(saved);
    await expect(
      v2(server, n.key).request("GET", "/v1/sync/records/after/0"),
    ).resolves.toMatchObject({
      head: capsule.round.range.head,
    });
  } finally {
    await rawPut(db, STORES.meta, id, identity);
  }
}
