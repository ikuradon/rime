// oxlint-disable import/max-dependencies, vitest/no-conditional-in-test -- fault injection wraps the real sync transport
import { currentSyncRules } from "@rime/api-types";
import { assert, expect, test } from "vite-plus/test";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { isRecord } from "../api/error.ts";
import { describeError } from "../ui/messages.ts";
import {
  current,
  decision,
  dispose,
  owner,
  rotate,
  rotationVersion,
} from "./integration-support.ts";
import { publishMembership } from "./membership.ts";
import { wasmForSync } from "./signed-record-support.ts";

const update =
  "Rime が新しくなりました。この画面を読み込み直すか、Rime を終了して開き直すと、更新が終わります。";
const conflict = "ほかの操作と重なりました。一覧を更新して、もう一度試してください。";
const nextRules = "ab".repeat(32);

function refuseWrite(server: DeviceServer, target: string, advertised: string | undefined) {
  let lookups = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const path = new URL(requestUrl(input)).pathname;
    if (init?.method === "POST" && path === target)
      return Response.json({ error: { code: "conflict" } }, { status: 409 });
    const reply = await server.forward(input, init);
    if (path !== "/v1/server") return reply;
    lookups += 1;
    if (advertised === "offline") {
      await reply.body?.cancel();
      return Response.json({ error: { code: "unavailable" } }, { status: 503 });
    }
    const info: unknown = await reply.json();
    assert(isRecord(info));
    return Response.json({ ...info, rules_id: advertised });
  };
  return { fetcher, lookups: () => lookups };
}

test.skipIf(!available).each([
  {
    advertised: nextRules,
    expected: update,
  },
  {
    advertised: currentSyncRules().rules_id,
    expected: conflict,
  },
  {
    advertised: undefined,
    expected: conflict,
  },
  {
    advertised: "invalid",
    expected: conflict,
  },
  {
    advertised: "offline",
    expected: conflict,
  },
])(
  "a page shows $expected after a membership write is refused (advertised rules: $advertised)",
  async ({ advertised, expected }) => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    const device = await owner(server, 0);
    try {
      const rejected = refuseWrite(server, "/v1/sync/records", advertised);
      const options = {
        api: server.signed(device.key, rejected.fetcher),
        wasm: await wasmForSync(),
        db: device.db,
        key: device.key,
        accountId: device.account,
        anchor: device.anchor,
      };
      const view = await publishMembership(options).catch(describeError);
      expect(view).toBe(expected);
      expect(rejected.lookups()).toBe(1);
    } finally {
      dispose(device);
      await server.close();
    }
  },
  15000,
);

test.skipIf(!available)(
  "writes against newer rules preserve the verified log and surface an update from append and epoch publish",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    const device = await owner(server, 0);
    try {
      const version = await rotationVersion(device.log, device.key.publicKey);
      const epoch = refuseWrite(server, "/v1/sync/epochs", nextRules);
      const oldPublisher = device.reopen(epoch.fetcher);
      await expect(oldPublisher.rotateEpoch(version).catch(describeError)).resolves.toBe(update);
      expect(epoch.lookups()).toBe(1);
      expect(oldPublisher.diagnostic?.()).toMatchObject({ reason: "protocol_mismatch" });

      const head = await rotate(device.log, version);
      const append = refuseWrite(server, "/v1/sync/records", nextRules);
      const oldWriter = device.reopen(append.fetcher);
      const snapshot = await current(oldWriter);
      const result = oldWriter.appendDecision(
        snapshot,
        decision(device.key.publicKey, "stale-rule"),
      );
      await expect(result.catch(describeError)).resolves.toBe(update);
      expect(append.lookups()).toBe(1);
      expect(oldWriter.diagnostic?.()).toMatchObject({
        reason: "protocol_mismatch",
        verifiedHead: head,
      });
      expect((await current(device.log)).head).toEqual(head);
    } finally {
      dispose(device);
      await server.close();
    }
  },
  15000,
);
