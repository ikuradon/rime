/* oxlint-disable eslint/max-lines-per-function -- each case walks a real server through one fixed scenario */
// oxlint-disable vitest/no-conditional-in-test -- the availability guard of the real-server integration tests
// 5.2.1 の 1・4（docs/ui-s6-plan.md、UI-S6b のゲート t322 の G1）: 本物の `client-logout.ts` の流れで、「切断を再試行する」の
// 分岐を固定する。保存した切断の写しがあれば、新しい操作の門（`fresh`）を呼ばずに同じ ID で続ける。写しが無いときだけ、
// ロックの中で新しい ID を作る直前に `fresh` を呼び、`fresh` が断れば ID も写しも作らない。
// 本物のサーバと権限ログ（今の結合試験と同じ偽のサーバ）。作り物（harness）の写しの流れでは、この分岐を見られない。
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { ApiClient } from "../api/index.ts";
import type { LogDecision, PermissionLog } from "../sync/index.ts";
import { loadLogouts } from "./client-logout.ts";
import { listClients, logoutClient, type ClientRow, type ClientSettings } from "./clients.ts";
import { connected } from "./clients-logout-test-support.ts";
import { required, storage, stubStorage } from "./flow-support.ts";

beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

const TIMEOUT = 60_000;

async function rowOf(settings: ClientSettings, client: string): Promise<ClientRow> {
  return required(
    (await listClients(settings)).find((row) => row.client === client),
    "client row",
  );
}

/**
 * 一つの呼び出しの観測: 切断の追記（restrict logout）の operationId と、終了の要求（`/v1/sessions/end`）の op_id。
 * `dropEnd` なら、終了の要求を届かせない（通信の失敗。保存した写しが残る）。
 */
function observed(settings: ClientSettings, server: DeviceServer, dropEnd = false) {
  const appends: string[] = [];
  const ends: string[] = [];
  const api = new ApiClient(
    settings.api.origin,
    settings.api.protocol,
    settings.api.signer,
    (input, options) => {
      if (new URL(requestUrl(input)).pathname === "/v1/sessions/end") {
        ends.push(bodyOp(options));
        if (dropEnd) return Promise.reject(new Error("dropped end"));
      }
      return server.forward(input, options);
    },
    server.address,
  );
  const { log } = settings;
  const watched: PermissionLog = {
    ...log,
    catchUp: log.catchUp.bind(log),
    issueBunkerSecret: log.issueBunkerSecret.bind(log),
    rotateEpoch: log.rotateEpoch.bind(log),
    appendDecision(after, decision: LogDecision) {
      if (decision.kind === "restrict" && decision.effect.kind === "logout")
        appends.push(decision.operationId);
      return log.appendDecision(after, decision);
    },
  };
  return { settings: { ...settings, api, log: watched }, appends, ends };
}

/** 署名した要求の JSON の本文の op_id（読めなければ "?"）。 */
function bodyOp(options?: RequestInit): string {
  try {
    const body = options?.body;
    if (!(body instanceof Uint8Array)) return "?";
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the JSON body of a signed request
    return (JSON.parse(new TextDecoder().decode(body)) as { op_id?: string }).op_id ?? "?";
  } catch {
    return "?";
  }
}

/** 保存した切断の写しを消す（別のタブが片付けた、など）。 */
function dropSavedLogouts(): void {
  const saved = Array.from(storage.keys()).filter((key) => key.startsWith("rime.pending-logout:"));
  for (const key of saved) storage.delete(key);
}

test.skipIf(!available)(
  "5.2.1-1: with the saved logout copy the retry continues the same ID without calling the gate; with the copy gone the gate runs before a new ID",
  async () => {
    if (!available) return;
    const server = await launchDeviceServer(1);
    try {
      const { settings, client } = await connected(server, 1);
      // 写しが無い: 門（fresh）が断れば、ID も写しも作らず、何も送らない。
      const refused = observed(settings, server);
      const gate = vi.fn<() => Promise<void>>(() => Promise.reject(new Error("gate")));
      await expect(
        logoutClient(refused.settings, await rowOf(settings, client), gate),
      ).rejects.toThrow("gate");
      expect(gate).toHaveBeenCalledTimes(1);
      expect(loadLogouts(settings)).toEqual([]);
      expect(refused.appends).toEqual([]);
      expect(refused.ends).toEqual([]);

      // 初回の切断: 門を通り（fresh は一回）、新しい ID で追記し、終了の要求が届かない → 写しが残る。
      const first = observed(settings, server, true);
      const open = vi.fn<() => Promise<void>>(() => Promise.resolve());
      await expect(
        logoutClient(first.settings, await rowOf(settings, client), open),
      ).rejects.toBeDefined();
      expect(open).toHaveBeenCalledTimes(1);
      const [saved] = loadLogouts(settings);
      const id = required(saved, "saved logout").operationId;
      expect(first.appends).toEqual([id]);
      expect(first.ends).toEqual([id]);
      expect(await rowOf(settings, client)).toMatchObject({
        logoutPending: true,
        session: { state: "known" },
      });

      // 写しがある再試行: 門を呼ばず（断る門でも止まらない）、同じ ID で続けて切断を終える。
      const retry = observed(settings, server);
      const never = vi.fn<() => Promise<void>>(() => Promise.reject(new Error("gate")));
      await logoutClient(retry.settings, await rowOf(settings, client), never);
      expect(never).not.toHaveBeenCalled();
      expect(retry.ends).toEqual([id]);
      expect(retry.appends.every((op) => op === id)).toBe(true);
      expect(loadLogouts(settings)).toEqual([]);
      expect(await rowOf(settings, client)).toMatchObject({
        logoutPending: false,
        session: { state: "logged_out" },
      });
    } finally {
      await server.close();
    }
  },
  TIMEOUT,
);

test.skipIf(!available)(
  "5.2.1-1: when the saved copy is gone at the press, the new-ID branch runs the gate first; a refusal makes no ID, and an allowed retry uses a new ID",
  async () => {
    if (!available) return;
    const server = await launchDeviceServer(1);
    try {
      const { settings, client } = await connected(server, 1);
      const first = observed(settings, server, true);
      await expect(
        logoutClient(first.settings, await rowOf(settings, client), () => Promise.resolve()),
      ).rejects.toBeDefined();
      const id = required(loadLogouts(settings)[0], "saved logout").operationId;
      dropSavedLogouts();
      expect(loadLogouts(settings)).toEqual([]);

      // 押した時点で写しが無い: 新しい ID の分岐。門が断れば、ID も写しも作らず、何も送らない。
      const refused = observed(settings, server);
      const gate = vi.fn<() => Promise<void>>(() => Promise.reject(new Error("gate")));
      await expect(
        logoutClient(refused.settings, await rowOf(settings, client), gate),
      ).rejects.toThrow("gate");
      expect(gate).toHaveBeenCalledTimes(1);
      expect(loadLogouts(settings)).toEqual([]);
      expect(refused.appends).toEqual([]);
      expect(refused.ends).toEqual([]);

      // 門が通すと、新しい ID（初回と違う）で終了を要求する。
      const allowed = observed(settings, server);
      const open = vi.fn<() => Promise<void>>(() => Promise.resolve());
      await logoutClient(allowed.settings, await rowOf(settings, client), open);
      expect(open).toHaveBeenCalledTimes(1);
      const [fresh] = allowed.ends;
      expect(fresh).toBeDefined();
      expect(fresh).not.toBe(id);
      expect(allowed.appends.every((op) => op === fresh)).toBe(true);
      expect(await rowOf(settings, client)).toMatchObject({
        logoutPending: false,
        session: { state: "logged_out" },
      });
    } finally {
      await server.close();
    }
  },
  TIMEOUT,
);
