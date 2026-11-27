import { afterAll, assert, beforeAll, expect, test } from "vite-plus/test";
import type { SyncKeyWraps, SyncRecords } from "@rime/api-types";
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
  permissions,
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

test.skipIf(!available)(
  "rejects changed ciphertext in an unreadable epoch before applying the next valid checkpoint",
  async () => {
    const writer = await owner(server, 0);
    try {
      const client = writer.key.publicKey;
      const old = await rotate(writer.log, await rotationVersion(writer.log, client));
      const connect = decision(client, "old-connect", { kind: "connect", permissions });
      const written = await append(writer.log, connect);
      await append(writer.log, { kind: "confirm", jobId: connect.jobId });

      // Start the new device at genesis so it follows the entire old epoch.
      const reader = await pair(server, writer.account, writer, writer.anchor);
      try {
        const latest = await rotate(writer.log, await rotationVersion(writer.log, client));
        const api = server.signed(reader.key);
        const { wraps } = await api.request<SyncKeyWraps>(
          "GET",
          `/v1/sync/checkpoints/${old.seq}/wraps`,
        );
        expect(wraps.some((wrap) => wrap.recipient_key === reader.key.publicKey)).toBe(false);

        const requests: string[] = [];
        const corrupt = reader.reopen(alterCiphertext(written.seq, requests));
        expect(await corrupt.catchUp(latest.seq)).toEqual({
          result: "unavailable",
          reason: "verification",
        });
        expect(requests).toContain(`/v1/sync/checkpoints/${old.seq}/parts/0`);
        expect(
          requests.some((path) => path.startsWith(`/v1/sync/checkpoints/${latest.seq}/`)),
        ).toBe(false);
        const store = new LogStore({
          db: reader.db,
          origin: api.origin,
          accountId: writer.account,
          deviceKey: reader.key.publicKey,
        });
        expect(await store.read()).toBeUndefined();

        const valid = await current(reader.log, latest.seq);
        expect(valid.head).toEqual(latest);
        expect(valid.clients.get(client)).toMatchObject({ connected: true, permissions });
      } finally {
        dispose(reader);
      }
    } finally {
      dispose(writer);
    }
  },
  30000,
);

function alterCiphertext(seq: number, requests: string[]): typeof fetch {
  return async (input, options) => {
    const path = new URL(requestUrl(input)).pathname;
    requests.push(path);
    const response = await server.forward(input, options);
    if (path !== "/v1/sync/records/after/0" || !response.ok) return response;
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- genuine server response
    const page: SyncRecords = await response.json();
    const target = page.records.find(
      (entry) => entry.kind === "record" && entry.record.header.seq === seq,
    );
    assert(target?.kind === "record");
    const value = target.record.ciphertext;
    // A different, still canonical base64url string, with the signed header intact.
    target.record.ciphertext = (value[0] === "A" ? "B" : "A") + value.slice(1);
    return Response.json(page);
  };
}
