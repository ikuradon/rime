/* oxlint-disable eslint/max-lines-per-function, eslint/max-lines, import/max-dependencies -- each case walks a real shared server through a rejected start, another tab and the permission log */
// oxlint-disable vitest/no-conditional-in-test -- fault injection selects the HTTP step and the log record
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { ClientSessionList } from "@rime/api-types";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { ApiClient, opId } from "../api/index.ts";
import type { PermissionLog } from "../sync/index.ts";
import { append, snapshotOf } from "./client-settings.ts";
import { NarrowedOnly, saveGrant } from "./client-permissions.ts";
import type { PendingApproval } from "./client-pending.ts";
import {
  approveClient,
  listClients,
  loadPending,
  reapprovalOutcome,
  resumeApprovals,
  type ClientSettings,
} from "./clients.ts";
import { connected } from "./clients-logout-test-support.ts";
import { required, stubStorage } from "./flow-support.ts";
import { shownAt } from "./session-support.ts";

/*
 * I6 3a（docs/i6-shared-switch.md §6.2「設定の再開・復元」、§2.1、§4 の L78）: 明示の shared（サーバ shared、API 2）で、
 * L78 の二つのタブと古い写しを実サーバで再試験する。「止まった」と言った操作が付与に進まないこと（R1）、
 * ログを追随できない間は送信・確定・取消のどれもせず元の操作を保持すること、の二つを確かめる。
 * legacy（API 1）の同じ断言は client-stop-evidence.integration.spec.ts にある。
 */

beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

const v2Wide = { signKinds: [1, 6], crypto: [] };
const v2Kept = { signKinds: [1], crypto: [] };

async function rowOf(settings: ClientSettings, client: string) {
  return required(
    (await listClients(settings)).find((row) => row.client === client),
    "client row",
  );
}

function isStart(input: string | URL | Request, options?: RequestInit): boolean {
  return new URL(requestUrl(input)).pathname === "/v1/sessions" && options?.method === "POST";
}

function bodyOf(options?: RequestInit): Record<string, unknown> {
  const bytes = options?.body instanceof Uint8Array ? options.body : new Uint8Array();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON request bodies of this API
  return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
}

function withTransport(
  settings: ClientSettings,
  server: DeviceServer,
  hook: (input: string | URL | Request, options?: RequestInit) => Promise<Response | null>,
): ClientSettings {
  const api = new ApiClient(
    settings.api.origin,
    settings.api.protocol,
    settings.api.signer,
    async (input, options) => (await hook(input, options)) ?? server.forward(input, options),
    server.address,
  );
  return { ...settings, api };
}

function countingStarts(settings: ClientSettings, server: DeviceServer) {
  const starts: unknown[] = [];
  const tab = withTransport(settings, server, (input, options) => {
    if (isStart(input, options)) starts.push(bodyOf(options)["op_id"]);
    return Promise.resolve(null);
  });
  return { tab, starts };
}

/** 取り消し（cancel_session）の追記だけが届かないログ。 */
function failingCancel(log: PermissionLog): PermissionLog {
  return {
    ...log,
    catchUp: log.catchUp.bind(log),
    issueBunkerSecret: log.issueBunkerSecret.bind(log),
    rotateEpoch: log.rotateEpoch.bind(log),
    appendDecision: (after, decision) =>
      decision.kind === "cancel_session"
        ? Promise.resolve({ result: "unavailable", reason: "transport" })
        : log.appendDecision(after, decision),
  };
}

/** 追随できないログ（検証に失敗し続ける）。追記の試みを数える。 */
function unreadable(log: PermissionLog) {
  const appends: string[] = [];
  const stopped: PermissionLog = {
    ...log,
    catchUp: () => Promise.resolve({ result: "unavailable", reason: "verification" }),
    issueBunkerSecret: log.issueBunkerSecret.bind(log),
    rotateEpoch: log.rotateEpoch.bind(log),
    appendDecision: (_after, decision) => {
      appends.push(decision.kind);
      return Promise.resolve({ result: "unavailable", reason: "verification" });
    },
  };
  return { log: stopped, appends };
}

function narrowedOnly(error: unknown): NarrowedOnly {
  if (!(error instanceof NarrowedOnly))
    throw new TypeError(`expected NarrowedOnly, got ${String(error)}`);
  return error;
}

async function grantedBy(settings: ClientSettings, op: PendingApproval): Promise<boolean> {
  const snapshot = await snapshotOf(settings.log);
  return (
    !snapshot.pending.has(op.operationId) &&
    op.provisionalSeq !== undefined &&
    snapshot.connectionSeq?.(op.client) === op.provisionalSeq
  );
}

const rejection = (code: string, status: number) =>
  Response.json({ error: { code, message: code } }, { status });

async function sharedWide(server: DeviceServer) {
  const { settings, client } = await connected(server, 2);
  expect(settings.api.protocol).toBe(2);
  const row = await rowOf(settings, client);
  await approveClient(
    settings,
    client,
    "reauthorize",
    v2Wide,
    shownAt(settings, row.session?.generation ?? 0),
    {
      permissions: required(row.permissionsV2, "shown"),
      connectionSeq: row.connectionSeq,
    },
  );
  const widened = await rowOf(settings, client);
  expect(widened.permissionsV2).toMatchObject(v2Wide);
  return { settings, client, row: widened };
}

const shared = () => launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });

test.skipIf(!available)(
  "L78 shared -4: after a transient rejection whose cancel was not written, the screen does not say stopped; another tab's resend may then confirm it",
  async () => {
    const server = await shared();
    try {
      const { settings, client, row } = await sharedWide(server);
      let memory: PendingApproval[] = [];
      let rejected = false;
      const tab1 = withTransport(settings, server, (input, options) => {
        if (!isStart(input, options) || rejected) return Promise.resolve(null);
        rejected = true;
        memory = loadPending(settings);
        return Promise.resolve(rejection("rate_limited", 429));
      });
      const failure = narrowedOnly(
        await saveGrant({ ...tab1, log: failingCancel(settings.log) }, row, v2Kept).catch(
          (error: unknown) => error,
        ),
      );
      const said = failure.state;
      const mine = required(failure.op, "the operation of tab 1");
      const [other] = memory;
      expect(other?.operationId).toBe(mine.operationId);

      const { tab: tab2, starts } = countingStarts(settings, server);
      await reapprovalOutcome(tab2, required(other, "tab 2's copy"));
      await resumeApprovals(tab2).catch(() => null);
      const granted = await grantedBy(settings, mine);

      expect({ said, granted }).not.toEqual({ said: "stopped", granted: true });
      expect(said).not.toBe("stopped");
      expect(starts).toEqual([mine.operationId]);
      expect(granted).toBe(true);
      expect((await rowOf(settings, client)).permissionsV2).toMatchObject(v2Kept);
      expect(await reapprovalOutcome(settings, mine)).toBe("reapproved");
    } finally {
      await server.close();
    }
  },
  90_000,
);

test.skipIf(!available)(
  "L78 shared -4 control: a conflict whose cancel and cancel copy could not be written is not stopped until the log shows it; another tab's resend ends in a verified stop",
  async () => {
    const server = await shared();
    try {
      const { settings, client, row } = await sharedWide(server);
      const shown = required(row.session, "server row");
      const storage = localStorage;
      const broken = {
        getItem: (key: string) => storage.getItem(key),
        key: (index: number) => storage.key(index),
        get length() {
          return storage.length;
        },
        setItem(key: string, value: string) {
          if (value.includes('"cancel"')) throw new Error("quota");
          storage.setItem(key, value);
        },
        removeItem(key: string) {
          if (key.includes("approval")) throw new Error("storage broken");
          storage.removeItem(key);
        },
      };
      let bumped = false;
      const tab1 = withTransport(settings, server, async (input, options) => {
        if (!isStart(input, options) || bumped) return null;
        bumped = true;
        await settings.api.request("POST", "/v1/sessions/end", {
          op_id: opId(),
          account_id: settings.accountId,
          client_key: client,
          end: "logout",
          expected_generation: shown.generation,
        });
        return null;
      });
      const failure = narrowedOnly(
        await saveGrant(
          { ...tab1, log: failingCancel(settings.log), pending: broken },
          row,
          v2Kept,
        ).catch((error: unknown) => error),
      );
      expect(failure.state).not.toBe("stopped");
      const mine = required(failure.op, "the operation of tab 1");

      const { tab: tab2, starts } = countingStarts(settings, server);
      await resumeApprovals(tab2).catch(() => null);
      expect(starts.length).toBeLessThanOrEqual(1);
      expect(await grantedBy(settings, mine)).toBe(false);
      expect(await reapprovalOutcome(settings, mine)).toBe("stopped");
      expect((await rowOf(settings, client)).permissionsV2).not.toMatchObject(v2Kept);
    } finally {
      await server.close();
    }
  },
  90_000,
);

test.skipIf(!available)(
  "L78 shared R2: a saved http copy whose operation another tab already cancelled in the log is not sent and is judged from the log",
  async () => {
    const server = await shared();
    try {
      const { settings, row } = await sharedWide(server);
      const offline = withTransport(settings, server, (input, options) =>
        isStart(input, options) ? Promise.reject(new Error("offline")) : Promise.resolve(null),
      );
      const failure = narrowedOnly(
        await saveGrant(offline, row, v2Kept).catch((error: unknown) => error),
      );
      const mine = required(failure.op, "the operation");
      expect(loadPending(settings).map((op) => op.stage)).toEqual(["http"]);
      await append(settings, { kind: "cancel_session", operationId: mine.operationId });
      const { tab, starts } = countingStarts(settings, server);
      await resumeApprovals(tab).catch(() => null);
      expect(starts).toEqual([]);
      expect(await reapprovalOutcome(settings, mine)).toBe("stopped");
      expect(loadPending(settings)).toEqual([]);
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "settings resume (§6.2, 3a): while the log cannot be followed, an unsent http copy is neither sent, confirmed nor cancelled; it resumes once the log is readable",
  async () => {
    const server = await shared();
    try {
      const { settings, client, row } = await sharedWide(server);
      const before = await settings.api.request<ClientSessionList>("GET", "/v1/sessions");
      const offline = withTransport(settings, server, (input, options) =>
        isStart(input, options) ? Promise.reject(new Error("offline")) : Promise.resolve(null),
      );
      const failure = narrowedOnly(
        await saveGrant(offline, row, v2Kept).catch((error: unknown) => error),
      );
      const mine = required(failure.op, "the operation");
      const copies = loadPending(settings);
      expect(copies.map((op) => op.stage)).toEqual(["http"]);
      const head = (await snapshotOf(settings.log)).head;

      // A follower that stopped (verification): no start request, no append, the same copy stays.
      const { log: stopped, appends } = unreadable(settings.log);
      const { tab, starts } = countingStarts({ ...settings, log: stopped }, server);
      await resumeApprovals(tab).catch(() => null);
      // Neither stopped nor re-approved: the result is not claimed while the log is unread (L73).
      expect(await reapprovalOutcome(tab, mine)).toBe("unconfirmed");
      expect(starts).toEqual([]);
      expect(appends).toEqual([]);
      expect(loadPending(settings)).toEqual(copies);
      expect((await snapshotOf(settings.log)).head).toEqual(head);
      expect(await settings.api.request<ClientSessionList>("GET", "/v1/sessions")).toEqual(before);

      // Once the same chain is readable again, the same operation is sent once and confirmed.
      const { tab: healthy, starts: resent } = countingStarts(settings, server);
      await resumeApprovals(healthy);
      expect(resent).toEqual([mine.operationId]);
      expect(await grantedBy(settings, mine)).toBe(true);
      expect(await reapprovalOutcome(settings, mine)).toBe("reapproved");
      expect((await rowOf(settings, client)).permissionsV2).toMatchObject(v2Kept);
      expect(loadPending(settings)).toEqual([]);
    } finally {
      await server.close();
    }
  },
  60_000,
);
