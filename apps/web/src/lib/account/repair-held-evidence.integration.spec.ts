// oxlint-disable vitest/no-conditional-in-test, eslint/max-lines-per-function -- One real incident; narrowing results is a type guard.
// F9 R-b 追補（t378-2 の高）: 段階 U の保留の判断は、照会の前に同じサーバから受け取った時刻（`/v1/server` の
// `server_time`）が回の固定の期限に達していることと、その後の照会がその回を返したことの両方による。端末の推定の
// 時刻（往復の中点の補正）は使わない。往路だけが遅い通信で推定が先に進んでも、期限の内の通常の回を保留としない。
import { afterEach, expect, test, vi } from "vite-plus/test";
import { freshFactory, tab } from "../storage/test-support.ts";
import { browser, registerOwner, stubStorage } from "../ui/flow-support.ts";
import { syncMembership } from "../ui/membership.ts";
import { available, launchDeviceServer, requestUrl } from "./integration-support.ts";
import { RepairKit } from "./repair-kit.ts";
import {
  appendMarked,
  createKit,
  headAfter,
  kitOrigin,
  kitWasm,
} from "./repair.integration-support.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** `GET /v1/server` の要求がサーバに届くまでの遅れ（秒）。応答はすぐ返る（往路だけが遅い）。 */
const DELAY = 20;

test.skipIf(!available)(
  "a normal round inside its fixed deadline is not taken for a held round when the estimated clock runs ahead",
  async () => {
    const server = await launchDeviceServer(2, kitOrigin, { RIME_JOB_PROTOCOL: "shared" });
    stubStorage();
    const runtime = { ...(await browser(server)), protocol: 2 as const };
    const dbs = [runtime.db, tab(freshFactory()), tab(freshFactory())];
    const [, firstDb, secondDb] = dbs;
    if (firstDb === undefined || secondDb === undefined) throw new Error("no storage");
    try {
      const owner = await registerOwner(server, 0, runtime);
      const first = await createKit(server, owner, "first.rime");
      const second = await createKit(server, owner, "second.rime");
      await syncMembership(owner);
      await appendMarked(owner, await headAfter(owner), Uint8Array.of(0x7b));
      const wasm = await kitWasm();
      const starter = await RepairKit.open(
        wasm,
        firstDb,
        server.publicOrigin,
        first,
        server.forward,
        2,
      );
      let slow = false;
      let clockSample: number | undefined;
      const delayed: typeof fetch = async (input, init) => {
        const clockRequest = requestUrl(input).endsWith("/v1/server");
        if (slow && clockRequest)
          await new Promise<void>((resolve) => {
            setTimeout(resolve, DELAY * 1000);
          });
        const response = await server.forward(input, init);
        if (!clockRequest || clockSample === undefined) return response;
        const info: unknown = await response.json();
        if (typeof info !== "object" || info === null) throw new Error("no server info");
        return Response.json({ ...info, server_time: clockSample }, { status: response.status });
      };
      const other = await RepairKit.open(wasm, secondDb, server.publicOrigin, second, delayed, 2);
      if (starter.kind !== "failed" || other.kind !== "failed") throw new Error("expected X");
      try {
        const begun = await starter.kit.begin();
        if (begun.kind !== "own") throw new Error("expected own round");
        // 期限は、遅れた `/v1/server` の応答の後、照会がサーバに届く時刻より少し先。
        const deadline = Math.floor(Date.now() / 1000) + DELAY + 4;
        server.moveRoundDeadline(deadline);
        slow = true;
        const found = await other.kit.discover();
        slow = false;
        // 推定の時刻は往路の遅れの半分だけ先に進む（期限を過ぎたと推定する）が、照会の時点でサーバの回は期限の内。
        expect(other.kit.now()).toBeGreaterThanOrEqual(deadline);
        expect(Math.floor(Date.now() / 1000)).toBeLessThan(deadline);
        expect(found.round.repair_id).toBe(begun.round.repair_id);
        expect(found.round.expires_at).toBe(deadline);
        expect(found.held).toBe(false);

        // Pin a server clock sample independently of the browser's estimated time.
        const sampleDeadline = Math.floor(Date.now() / 1000) + 60;
        server.moveRoundDeadline(sampleDeadline);
        clockSample = sampleDeadline - 1;
        const before = await other.kit.discover();
        expect(before.round.repair_id).toBe(begun.round.repair_id);
        expect(before.held).toBe(false);
        clockSample = before.round.expires_at;
        const at = await other.kit.discover();
        expect(at.round).toEqual(before.round);
        expect(at.held).toBe(true);
      } finally {
        starter.kit.free();
        other.kit.free();
      }
      owner.key.free();
    } finally {
      for (const db of dbs) db.close();
      await server.close();
    }
  },
  90_000,
);
