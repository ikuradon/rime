/* oxlint-disable eslint/max-lines-per-function, eslint/max-lines, import/max-dependencies -- each case walks a real server through a rejected start, another tab and the permission log */
// oxlint-disable vitest/no-conditional-in-test -- fault injection selects the HTTP step and the log record
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { ClientSession, ClientSessionList } from "@rime/api-types";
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
  listClients,
  loadPending,
  reapprovalOutcome,
  restrictClient,
  resumeApprovals,
  type ClientSettings,
} from "./clients.ts";
import { connected } from "./clients-logout-test-support.ts";
import { required, stubStorage } from "./flow-support.ts";

/*
 * I3b-2t PR-1（設計 5.1.1）: 画面が「止まった」と言うのは、権限ログの証拠（R1）があるときだけ。
 * 差し戻しのレビューの 2 つの経路を実サーバで再現し、「止まった」と言った操作が、そのあと権限ログで付与に進まないことを確かめる。
 * - -4: 別のタブが、メモリに持つ古い http の写しから、開始の要求を送り直す。
 * - -5: サーバの logged_out の行が 30 日で消え、世代が数え直しになったあと、前に conflict を受けた同じ要求が受理される。
 */

beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

const v1Wide = {
  methods: ["get_public_key" as const, "sign_event" as const],
  kinds: [{ from: 1, to: 10 }],
};
const v1Kept = {
  methods: ["get_public_key" as const, "sign_event" as const],
  kinds: [{ from: 1, to: 5 }],
};
const DAY = 24 * 60 * 60;

async function rowOf(settings: ClientSettings, client: string) {
  return required(
    (await listClients(settings)).find((row) => row.client === client),
    "client row",
  );
}

async function sessionOf(
  settings: ClientSettings,
  client: string,
): Promise<ClientSession | undefined> {
  const list = await settings.api.request<ClientSessionList>("GET", "/v1/sessions");
  return list.sessions.find(
    (row) => row.client_key === client && row.signer_key === settings.signerKey,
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

/** 同じ端末の鍵で、通信だけを差し替えた設定（別のタブ・注入の観測）。 */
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

/** 送った開始の要求の op_id を数える別のタブ。 */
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

function narrowedOnly(error: unknown): NarrowedOnly {
  if (!(error instanceof NarrowedOnly))
    throw new TypeError(`expected NarrowedOnly, got ${typeof error}`);
  return error;
}

/** 操作 X の付与がログで起きたか（確定でだけ、接続の位置が X の仮記録の位置になる）。 */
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

async function legacyWide(server: DeviceServer) {
  const { settings, client, account } = await connected(server, 1);
  expect(await saveGrant(settings, await rowOf(settings, client), v1Wide)).toBe("widened");
  return { settings, client, account, row: await rowOf(settings, client) };
}

// ───── -4: 別のタブの再送 ─────

test.skipIf(!available)(
  "-4: after a transient rejection whose cancel was not written, the screen does not say stopped; another tab's resend may then confirm it",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client, row } = await legacyWide(server);
      // 別のタブ: 開始の要求の時点の保存を、メモリに持つ（そのあとの保存の変化を知らない）。
      let memory: PendingApproval[] = [];
      let rejected = false;
      const tab1 = withTransport(settings, server, (input, options) => {
        if (!isStart(input, options) || rejected) return Promise.resolve(null);
        rejected = true;
        memory = loadPending(settings);
        // 一時的な拒否（サーバには届いていない）。同じ要求は、あとで受理されうる。
        return Promise.resolve(rejection("rate_limited", 429));
      });
      const failure = narrowedOnly(
        await saveGrant({ ...tab1, log: failingCancel(settings.log) }, row, v1Kept).catch(
          (error: unknown) => error,
        ),
      );
      const said = failure.state;
      const mine = required(failure.op, "the operation of tab 1");
      const [other] = memory;
      expect(other?.operationId).toBe(mine.operationId);

      // 別のタブが、メモリの写しで照合し直し、再開する。
      const { tab: tab2, starts } = countingStarts(settings, server);
      await reapprovalOutcome(tab2, required(other, "tab 2's copy"));
      await resumeApprovals(tab2).catch(() => null);
      const granted = await grantedBy(settings, mine);

      // 「止まった」と言った操作は、そのあと付与に進まない（main: 拒否で止まったと言い、別のタブの再送で付与される）。
      expect({ said, granted }).not.toEqual({ said: "stopped", granted: true });
      expect(said).not.toBe("stopped");
      // 別のタブは同じ操作を送り直し、残す範囲だけが付与された（取り消した範囲は戻らない）。
      expect(starts).toEqual([mine.operationId]);
      expect(granted).toBe(true);
      expect((await rowOf(settings, client)).permissions).toEqual(v1Kept);
      // そのあと、タブ 1 の照合は確定と出す（止まったとは言わない）。
      expect(await reapprovalOutcome(settings, mine)).toBe("reapproved");
    } finally {
      await server.close();
    }
  },
  90_000,
);

test.skipIf(!available)(
  "-4 control: a conflict whose cancel and cancel copy could not be written is not stopped until the log shows it; another tab's resend ends in a verified stop",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client, row } = await legacyWide(server);
      const shown = required(row.session, "server row");
      const storage = localStorage;
      // タブ 1 の保存: 取り消しの段階の上書きも、写しの削除もできない。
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
        // 開始の要求の直前に、別の端末がサーバの行を変えた（世代が進む）。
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
          v1Kept,
        ).catch((error: unknown) => error),
      );
      expect(failure.state).not.toBe("stopped");
      const mine = required(failure.op, "the operation of tab 1");

      const { tab: tab2, starts } = countingStarts(settings, server);
      await resumeApprovals(tab2).catch(() => null);
      // 別のタブは、ログで X が未解決なので送ることがある。conflict を受け、取り消しをログで確かめて止まる。
      expect(starts.length).toBeLessThanOrEqual(1);
      expect(await grantedBy(settings, mine)).toBe(false);
      expect(await reapprovalOutcome(settings, mine)).toBe("stopped");
      expect((await rowOf(settings, client)).permissions).toEqual({ methods: [], kinds: [] });
    } finally {
      await server.close();
    }
  },
  90_000,
);

// ───── -5: 30 日後の世代の再利用 ─────

test.skipIf(!available)(
  "-5: a conflict is not a stop; after the logged-out row is pruned at exactly 30 days and the generation regrows, the stale start is not granted",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client, row } = await legacyWide(server);
      const shown = required(row.session, "server row");
      expect(shown).toMatchObject({ state: "known", generation: 1 });
      let memory: PendingApproval[] = [];
      let logout: Record<string, unknown> | undefined;
      let ended: ClientSession | undefined;
      const tab1 = withTransport(settings, server, async (input, options) => {
        if (!isStart(input, options) || logout !== undefined) return null;
        memory = loadPending(settings);
        // 別の端末がログアウトした（サーバの行は logged_out、世代 2）。開始の要求は世代の不一致で拒否される。
        logout = {
          op_id: opId(),
          account_id: settings.accountId,
          client_key: client,
          end: "logout",
          expected_generation: shown.generation,
        };
        ended = await settings.api.request<ClientSession>("POST", "/v1/sessions/end", logout);
        return null;
      });
      const failure = narrowedOnly(
        await saveGrant({ ...tab1, log: failingCancel(settings.log) }, row, v1Kept).catch(
          (error: unknown) => error,
        ),
      );
      const said = failure.state;
      const mine = required(failure.op, "the operation of tab 1");
      expect(ended).toMatchObject({ state: "logged_out", generation: 2 });
      expect(memory.map((op) => op.operationId)).toEqual([mine.operationId]);

      // 整理の境界の 1 時間前は消えない。ちょうど 30 日で、通常の保守（1 秒ごと）が消す。
      server.ageClientSession(client, 30 * DAY - 3600);
      await new Promise((done) => {
        setTimeout(done, 2500);
      });
      expect(await sessionOf(settings, client)).toMatchObject({ generation: 2 });
      server.ageClientSession(client, 30 * DAY);
      await expect.poll(() => sessionOf(settings, client), { timeout: 8000 }).toBeUndefined();
      // 対照: 成功の結果を保存した操作は、行が消えたあとも保存した結果を返す（何も変えない）。
      expect(
        await settings.api.request("POST", "/v1/sessions/end", required(logout, "logout")),
      ).toEqual(ended);
      expect(await sessionOf(settings, client)).toBeUndefined();
      // 世代 0 から育て直す（別の操作）。前に見せた世代 1 が、もう一度一致する。
      expect(
        await settings.api.request("POST", "/v1/sessions", {
          op_id: opId(),
          account_id: settings.accountId,
          client_key: client,
          expected_generation: 0,
        }),
      ).toMatchObject({ state: "known", generation: 1 });

      // 別のタブが、メモリの古い写しで照合し直し、再開する。
      const { tab: tab2, starts } = countingStarts(settings, server);
      await reapprovalOutcome(tab2, required(memory[0], "tab 2's copy"));
      await resumeApprovals(tab2).catch(() => null);
      const granted = await grantedBy(settings, mine);

      // main: conflict で「止まった」と言い、世代の再利用のあと別のタブの再送で付与される。
      expect({ said, granted }).not.toEqual({ said: "stopped", granted: true });
      expect(said).not.toBe("stopped");
      expect(starts).toEqual([]);
      expect(granted).toBe(false);
      expect((await rowOf(settings, client)).permissions).toEqual({ methods: [], kinds: [] });
      // 取り消しをログで確かめたあとは、どのタブも「止まった」と出す。
      expect(await reapprovalOutcome(settings, mine)).toBe("stopped");
    } finally {
      await server.close();
    }
  },
  90_000,
);

// ───── R2・R5: 旧い写しと、ログで解決した操作 ─────

const legacyKey = (settings: ClientSettings, operationId: string) =>
  `rime.pending-approval:${settings.accountId}:${operationId}`;

async function provisional(settings: ClientSettings, client: string, expectedGeneration: number) {
  const operationId = opId();
  const provisionalSeq = required(
    await append(settings, {
      kind: "approve_session",
      client,
      operationId,
      expectedGeneration,
      effect: { kind: "reauthorize", permissions: v1Kept },
    }),
    "the provisional position",
  );
  return { operationId, provisionalSeq };
}

test.skipIf(!available)(
  "R5: an old-version http copy is never sent; it is moved to the cancel stage and stopped by the log",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client, row } = await legacyWide(server);
      const generation = required(row.session, "row").generation;
      const { operationId, provisionalSeq } = await provisional(settings, client, generation);
      localStorage.setItem(
        legacyKey(settings, operationId),
        JSON.stringify({
          operationId,
          client,
          expectedGeneration: generation,
          kind: "reauthorize",
          permissions: v1Kept,
          provisionalSeq,
          stage: "http",
        }),
      );
      const { tab, starts } = countingStarts(settings, server);
      await resumeApprovals(tab).catch(() => null);
      // main: 旧い http の写しを、期限なく送る。
      expect(starts).toEqual([]);
      const snapshot = await snapshotOf(settings.log);
      expect(snapshot.pending.has(operationId)).toBe(false);
      expect(snapshot.clients.get(client)?.permissions).toEqual(v1Wide);
      expect(localStorage.getItem(legacyKey(settings, operationId))).toBeNull();
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "R5: an old-version confirm copy is confirmed only when the same log shows its provisional record with the same client, content and position",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client, row } = await legacyWide(server);
      const generation = required(row.session, "row").generation;
      // サーバが受理済みの、旧い confirm の写しが 2 つ。片方は位置が違う（証明できない）。
      const matching = await provisional(settings, client, generation);
      const wrong = await provisional(settings, client, generation);
      for (const [op, at] of [
        [matching, matching.provisionalSeq],
        [wrong, wrong.provisionalSeq - 1],
      ] as const) {
        localStorage.setItem(
          legacyKey(settings, op.operationId),
          JSON.stringify({
            operationId: op.operationId,
            client,
            expectedGeneration: generation,
            kind: "reauthorize",
            permissions: v1Kept,
            provisionalSeq: at,
            stage: "confirm",
          }),
        );
      }
      const { tab, starts } = countingStarts(settings, server);
      await resumeApprovals(tab).catch(() => null);
      // HTTP は送らない（ログ専用の移行）。
      expect(starts).toEqual([]);
      const snapshot = await snapshotOf(settings.log);
      expect(snapshot.pending.has(matching.operationId)).toBe(false);
      expect(snapshot.connectionSeq?.(client)).toBe(matching.provisionalSeq);
      // 証明できない写しは、確定へ進めない（main: shown の無い確定は照合せずに書く）。
      expect(snapshot.pending.has(wrong.operationId)).toBe(true);
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "R2: a saved http copy whose operation another tab already cancelled in the log is not sent and is judged from the log",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, row } = await legacyWide(server);
      // 開始の要求の結果が分からない（届かない）まま、http の写しが残る。
      const offline = withTransport(settings, server, (input, options) =>
        isStart(input, options) ? Promise.reject(new Error("offline")) : Promise.resolve(null),
      );
      const failure = narrowedOnly(
        await saveGrant(offline, row, v1Kept).catch((error: unknown) => error),
      );
      const mine = required(failure.op, "the operation");
      expect(loadPending(settings).map((op) => op.stage)).toEqual(["http"]);
      // 別のタブが X をログで取り消した。
      await append(settings, { kind: "cancel_session", operationId: mine.operationId });
      const { tab, starts } = countingStarts(settings, server);
      await resumeApprovals(tab).catch(() => null);
      // main: ログを照合せずに送る。
      expect(starts).toEqual([]);
      expect(await reapprovalOutcome(settings, mine)).toBe("stopped");
      expect(loadPending(settings)).toEqual([]);
    } finally {
      await server.close();
    }
  },
  60_000,
);

// ───── R3: 開始の要求の期限（期限だけを変えた、同じ形式の有効な写しを対照に置く） ─────

const currentKey = (settings: ClientSettings, operationId: string) =>
  `rime.settings-approval/1/${settings.accountId}/${operationId}`;

test.skipIf(!available)(
  "R3: a copy past its start deadline is not sent and is cancelled; the same copy with a later deadline is sent",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client, row } = await legacyWide(server);
      const generation = required(row.session, "row").generation;
      const expired = await provisional(settings, client, generation);
      const valid = await provisional(settings, client, generation);
      const now = settings.api.now();
      for (const [op, startBy] of [
        [expired, now + 60],
        [valid, now + 3600],
      ] as const) {
        localStorage.setItem(
          currentKey(settings, op.operationId),
          JSON.stringify({
            v: 1,
            operationId: op.operationId,
            accountId: settings.accountId,
            signerKey: settings.signerKey,
            deviceKey: settings.api.signer?.publicKey,
            client,
            expectedGeneration: generation,
            kind: "reauthorize",
            permissions: v1Kept,
            provisionalSeq: op.provisionalSeq,
            provisionalFrom: "append",
            startBy,
            stage: "http",
          }),
        );
      }
      const { tab, starts } = countingStarts(settings, server);
      await resumeApprovals(tab).catch(() => null);
      // ts + 60 < startBy のときだけ送る（ts + 60 = startBy は送らない）。
      expect(starts).toEqual([valid.operationId]);
      const snapshot = await snapshotOf(settings.log);
      expect(snapshot.pending.has(expired.operationId)).toBe(false);
      expect(snapshot.pending.has(valid.operationId)).toBe(false);
      expect(snapshot.connectionSeq?.(client)).toBe(valid.provisionalSeq);
      expect(loadPending(settings)).toEqual([]);
    } finally {
      await server.close();
    }
  },
  60_000,
);

// ───── 差し戻し 1（t221）: 実サーバで先に失敗させる試験 ─────

test.skipIf(!available)(
  "t221-1: a confirm copy whose device key differs is never confirmed; the block stays and the operation is cancelled in the log",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client } = await connected(server, 1);
      const known = required((await rowOf(settings, client)).session, "server row");
      await restrictClient(settings, client, "block", known.generation);
      const blocked = required((await rowOf(settings, client)).session, "blocked row");
      expect(blocked.state).toBe("blocked");
      // 前の端末の鍵で、block の解除の仮記録を書き、開始の要求は受理された。確定の前に中断した。
      const operationId = opId();
      const provisionalSeq = required(
        await append(settings, {
          kind: "approve_session",
          client,
          operationId,
          expectedGeneration: blocked.generation,
          effect: { kind: "unblock", permissions: v1Kept },
        }),
        "the provisional position",
      );
      await settings.api.request("POST", "/v1/sessions", {
        op_id: operationId,
        account_id: settings.accountId,
        client_key: client,
        expected_generation: blocked.generation,
      });
      // 同じブラウザで、同じアカウント・signer に新しい端末の鍵が登録された（写しの端末の鍵は今の鍵と違う）。
      localStorage.setItem(
        `rime.settings-approval/1/${settings.accountId}/${operationId}`,
        JSON.stringify({
          v: 1,
          operationId,
          accountId: settings.accountId,
          signerKey: settings.signerKey,
          deviceKey: "ee".repeat(32),
          client,
          expectedGeneration: blocked.generation,
          kind: "unblock",
          permissions: v1Kept,
          provisionalSeq,
          provisionalFrom: "append",
          startBy: settings.api.now() + 3600,
          stage: "confirm",
        }),
      );
      await resumeApprovals(settings).catch(() => null);
      const snapshot = await snapshotOf(settings.log);
      // 違う端末の鍵の写しは、ログの照合と取り消しだけ（確定に進むと block の解除と許可がログに適用される）。
      expect(snapshot.clients.get(client)?.blocked).toBe(true);
      expect(snapshot.pending.has(operationId)).toBe(false);
      expect(snapshot.connectionSeq?.(client)).not.toBe(provisionalSeq);
    } finally {
      await server.close();
    }
  },
  60_000,
);

/** 仮記録（approve_session）の追記はサーバで確定したが、その応答を失うログ。 */
function losingProvisionalReply(log: PermissionLog): PermissionLog {
  return {
    ...log,
    catchUp: log.catchUp.bind(log),
    issueBunkerSecret: log.issueBunkerSecret.bind(log),
    rotateEpoch: log.rotateEpoch.bind(log),
    async appendDecision(after, decision) {
      const reply = await log.appendDecision(after, decision);
      return decision.kind === "approve_session"
        ? { result: "unavailable", reason: "transport" }
        : reply;
    },
  };
}

test.skipIf(!available)(
  "t221-4: when the provisional record's append result is unknown, the screen does not say the operation was stopped before sending",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client, row } = await legacyWide(server);
      const result = await saveGrant(
        { ...settings, log: losingProvisionalReply(settings.log) },
        row,
        v1Kept,
      ).catch((error: unknown) => error);
      // 仮記録はログにある（送ったか分からない）。「この操作は承認し直しをしていません」とは言わない。
      // PR-2: P は、ログの未解決の仮記録（sentHead の後続）で決まり、同じ操作のまま確定まで進む（L-a）。
      expect(result).not.toMatchObject({ state: "not_written" });
      expect(result).toBe("reapproved");
      expect(
        [...(await snapshotOf(settings.log)).pending.values()].map(({ record }) => record.kind),
      ).not.toContain("approve_session");
      expect((await rowOf(settings, client)).permissions).toEqual(v1Kept);
    } finally {
      await server.close();
    }
  },
  60_000,
);
