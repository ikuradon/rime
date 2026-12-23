// oxlint-disable vitest/no-conditional-in-test -- fault injection wraps the real sync transport
import { currentSyncRules } from "@rime/api-types";
import { assert, expect, test } from "vite-plus/test";
import { available, launchDeviceServer, requestUrl } from "../account/integration-support.ts";
import { isRecord } from "../api/error.ts";
import { snapshotOf } from "../ui/client-settings.ts";
import { describeError } from "../ui/messages.ts";
import {
  append,
  decision,
  dispose,
  owner,
  pair,
  rotate,
  rotationVersion,
} from "./integration-support.ts";
import { namingNewerRules } from "./newer-rules.ts";

const unknown = "ab".repeat(32);
const update =
  "Rime が新しくなりました。この画面を読み込み直すか、Rime を終了して開き直すと、更新が終わります。";
const broken =
  "アプリの許可を確認できなかったため、署名と設定の変更を止めています。接続を確認して、もう一度お試しください。";

test.skipIf(!available).each([
  { advertised: currentSyncRules().rules_id, expected: broken },
  { advertised: undefined, expected: broken },
  { advertised: "invalid", expected: broken },
  { advertised: "offline", expected: broken },
  { advertised: unknown, expected: update },
])(
  "a log that fails verification says $expected (advertised rules: $advertised), and nothing is written",
  async ({ advertised, expected }) => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    const updated = await owner(server, 0);
    const old = await pair(server, updated.account, updated, updated.anchor);
    try {
      await rotate(updated.log, await rotationVersion(updated.log, updated.key.publicKey));
      let spoil = false;
      let writes = 0;
      const fetcher: typeof fetch = async (input, init) => {
        const path = new URL(requestUrl(input)).pathname;
        if (init?.method === "POST") writes += 1;
        const reply = await server.forward(input, init);
        if (path !== "/v1/server" && !(spoil && path.startsWith("/v1/sync/records/"))) return reply;
        const body: unknown = await reply.json();
        assert(isRecord(body));
        if (path !== "/v1/server")
          // A rule that this version does not know, as a later version or a broken log would name it.
          return new Response(
            JSON.stringify(body).replaceAll(currentSyncRules().rules_id, unknown),
          );
        return advertised === "offline"
          ? Response.json({ error: { code: "unavailable" } }, { status: 503 })
          : Response.json({ ...body, rules_id: advertised });
      };
      const log = namingNewerRules(old.reopen(fetcher), server.signed(old.key, fetcher));
      await snapshotOf(log);
      await append(updated.log, decision(updated.key.publicKey, "newer record"));
      spoil = true;
      await expect(snapshotOf(log).catch(describeError)).resolves.toBe(expected);
      expect(writes).toBe(0);
      // The log itself is as it was: the same version reads it once the record is right.
      spoil = false;
      expect((await snapshotOf(log)).head).toEqual((await snapshotOf(updated.log)).head);
    } finally {
      dispose(updated, old);
      await server.close();
    }
  },
  15000,
);
