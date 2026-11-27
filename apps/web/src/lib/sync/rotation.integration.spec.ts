import { afterAll, assert, beforeAll, expect, test } from "vite-plus/test";
import { MAX_BODY_BYTES, type EpochPart, type SyncRecords } from "@rime/api-types";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { LogStore } from "./store.ts";
import {
  append,
  current,
  decision,
  dispose,
  owner,
  pair,
  rotate,
  rotationVersion,
} from "./integration-support.ts";

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(1);
}, 15000);
afterAll(async () => {
  if (available) await server?.close();
});

function bodyText(body: RequestInit["body"]): string {
  assert(body instanceof Uint8Array);
  return new TextDecoder().decode(body);
}

function epochTransport(
  handle: (pathname: string, body: string, send: () => Promise<Response>) => Promise<Response>,
): typeof fetch {
  return (input, options) => {
    const path = new URL(requestUrl(input)).pathname;
    const send = () => server.forward(input, options);
    if (options?.method !== "POST" || !path.startsWith("/v1/sync/epochs")) return send();
    return handle(path, bodyText(options.body), send);
  };
}

async function fillCheckpoint(
  log: Awaited<ReturnType<typeof owner>>["log"],
  client: string,
): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    // Deliberately make the deduplication state exceed the size of one HTTP request.
    // oxlint-disable-next-line eslint/no-await-in-loop
    await append(log, {
      ...decision(client, `large-${i}`),
      decision: { kind: "deny", reason: "x".repeat(18000) },
    });
  }
}

test.skipIf(!available)(
  "resumes the exact saved bytes of a large candidate while a second device stages a complete candidate",
  async () => {
    const d1 = await owner(server, 0);
    const d2 = await pair(server, d1.account, d1, d1.anchor);
    try {
      const client = d1.key.publicKey;
      await rotate(d1.log, await rotationVersion(d1.log, client));
      await fillCheckpoint(d1.log, client);
      const d3 = await pair(server, d1.account, d1, (await current(d1.log)).anchor);
      try {
        expect(await compete(d1, d2, d3)).toEqual({
          result: "conflict",
          reason: "server_conflict",
        });
      } finally {
        dispose(d3);
      }
    } finally {
      dispose(d1, d2);
    }
  },
  30000,
);

type Device = Awaited<ReturnType<typeof pair>>;

async function compete(
  d1: Device & { account: string },
  d2: Device,
  d3: Device,
): Promise<Awaited<ReturnType<Device["log"]["rotateEpoch"]>>> {
  const client = d1.key.publicKey;
  const version = await rotationVersion(d1.log, client);
  const parts: string[] = [];
  const first = d1.reopen(
    epochTransport(async (_path, body, send) => {
      parts.push(body);
      const response = await send();
      expect(response.ok).toBe(true);
      await response.body?.cancel();
      throw new Error("device stopped before receiving the staged result");
    }),
  );
  expect(await first.rotateEpoch(version)).toEqual({ result: "unavailable", reason: "transport" });
  expect(await d3.log.catchUp()).toEqual({ result: "unavailable", reason: "no_epoch_keys" });
  expect(await rotationVersion(d2.log, client)).toBe(version);
  d1.db.close();

  const { losing, release } = await pauseAfterStaging(d2, version);
  try {
    const resumed = d1.reopen(
      epochTransport((path, body, send) => {
        if (path.endsWith("/parts")) parts.push(body);
        return send();
      }),
    );
    const published = await rotate(resumed, version);
    expect(parts[1]).toBe(parts[0]);
    expect(parts.length).toBeGreaterThan(3);
    expect(parts.slice(1).reduce((size, part) => size + part.length, 0)).toBeGreaterThan(
      MAX_BODY_BYTES,
    );
    await checkPublished(d1, d3, published.seq, parts[0]);
    expect(await resumed.rotateEpoch(version)).toEqual({ result: "published", head: published });
  } finally {
    release();
  }
  const result = await losing;
  await checkLosingCandidate(d2, d1.account, version);
  return result;
}

async function checkLosingCandidate(d2: Device, accountId: string, version: number): Promise<void> {
  const losingRow = new LogStore({
    db: d2.db,
    origin: server.signed(d2.key).origin,
    accountId,
    deviceKey: d2.key.publicKey,
  });
  expect(await losingRow.readCandidate()).toMatchObject({ invalidated: { reason: "conflict" } });
  expect(await d2.log.rotateEpoch(version)).toEqual({
    result: "conflict",
    reason: "already_current",
  });
}

async function pauseAfterStaging(d2: Device, version: number) {
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const other = d2.reopen(
    epochTransport(async (path, _body, send) => {
      if (path === "/v1/sync/epochs") {
        ready.resolve();
        await release.promise;
      }
      return send();
    }),
  );
  const losing = other.rotateEpoch(version);
  await Promise.race([
    ready.promise,
    losing.then(() => {
      throw new Error("second candidate did not stage");
    }),
  ]);
  return { release: release.resolve, losing };
}

async function checkPublished(
  d1: Device,
  d3: Device,
  seq: number,
  firstPart: string | undefined,
): Promise<void> {
  assert(firstPart !== undefined);
  const draft: unknown = JSON.parse(firstPart);
  assert(draft !== null && typeof draft === "object" && "candidate" in draft);
  const result = await server
    .signed(d1.key)
    .request<SyncRecords>("GET", `/v1/sync/records/after/${seq - 1}`);
  expect(result.records).toHaveLength(1);
  expect(result.records[0]).toMatchObject({
    kind: "checkpoint",
    checkpoint: { candidate: draft.candidate, wrap_count: 3 },
  });
  const part = await server
    .signed(d1.key)
    .request<EpochPart>("GET", `/v1/sync/checkpoints/${seq}/parts/0`);
  expect(part).toEqual(draft);
  expect((await current(d3.log, seq)).head).toEqual(result.head);
}
