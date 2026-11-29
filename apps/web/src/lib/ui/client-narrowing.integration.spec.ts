/* oxlint-disable eslint/max-lines-per-function, eslint/max-lines, import/max-dependencies -- each case walks a real server through display, two-step narrowing and decision */
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { ApiClient, opId } from "../api/index.ts";
import { decide, type Nip46Request } from "../policy/index.ts";
import { checkInherited } from "../signer/ledger.ts";
import { sharedEffect } from "../signer/shared-ledger.ts";
import { sharedProposal } from "../signer/shared-proposal.ts";
import type { Account } from "./account-flow.ts";
import { snapshotOf } from "./client-settings.ts";
import {
  NarrowedOnly,
  RevokeUnsettled,
  revokeRange,
  revokeScope,
  saveGrant,
  setSignKind,
} from "./client-permissions.ts";
import { ApprovalStopped, CancelPending, cancelRejected } from "./client-reapproval.ts";
import type { PendingApproval } from "./client-pending.ts";
import { largeRanges } from "./client-view.ts";
import { savePending } from "./client-pending.ts";
import {
  ApprovalPending,
  ApprovalUnconfirmed,
  approveClient,
  listClients,
  loadPending,
  reapprovalOutcome,
  restrictClient,
  resumeApprovals,
  type ClientSettings,
} from "./clients.ts";
import { connected } from "./clients-logout-test-support.ts";
import { addDevice, pollJoining, startJoining } from "./device-flow.ts";
import { browser, required, stubStorage } from "./flow-support.ts";
import { syncMembership } from "./membership.ts";
import { logFailingConfirm, settingsOf } from "./session-support.ts";

/*
 * I3b-2t: 合計の許可が減る操作（版 2 の範囲のまとめての取り消し、版 1 の狭める編集）は 2 段の縮小
 * （restrict revoke → 残す許可の reauthorize）。実サーバで、
 * - L17: 狭める位置が進み、前の判断（処理中の承認・成功した応答の再利用）が止まる。
 * - N1: 2 段の間（revoke と仮の記録の間、仮の記録と確定の間）に、別のタブ・別の端末の取り消しが入ると、取り消しが勝つ。
 */

beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

const userKey = "ee".repeat(32);
const peer = "12".repeat(32);

const generation = (row: { session?: { generation: number } | undefined }): number =>
  row.session?.generation ?? 0;

async function rowOf(settings: ClientSettings, client: string) {
  return required(
    (await listClients(settings)).find((row) => row.client === client),
    "client row",
  );
}

const sign = (kind: number): Nip46Request => ({
  id: `sign-${kind}`,
  method: "sign_event",
  event: { kind, created_at: 1, tags: [], content: "", pubkey: userKey },
});
const encrypt: Nip46Request = { id: "enc", method: "nip44_encrypt", peer, plaintext: "x" };

async function decision(settings: ClientSettings, client: string, request: Nip46Request) {
  const snapshot = await snapshotOf(settings.log);
  return settings.api.protocol === 2
    ? sharedProposal(snapshot, client, settings.signerKey, request, {
        now: settings.api.now(),
        userKey,
        relays: [],
      }).kind
    : decide(snapshot.clients.get(client), request).kind;
}

const narrowingOf = (snapshot: { lastNarrowing?(client: string): number }, client: string) =>
  snapshot.lastNarrowing?.(client) ?? 0;

const identityOf = (client: string) => ({
  client,
  requestId: "ab".repeat(32),
  requestHash: "cd".repeat(32),
  jobId: "ef".repeat(32),
});

/** いまの許可で決まった、処理中の要求の判断（L17 の基準）を書く。 */
async function decideAllow(settings: ClientSettings, client: string) {
  const record = { kind: "decision", ...identityOf(client), decision: { kind: "allow" } } as const;
  const appended = await settings.log.appendDecision(await snapshotOf(settings.log), record);
  expect(appended.result).toBe("appended");
  return record;
}

async function pendingKinds(settings: ClientSettings): Promise<string[]> {
  return [...(await snapshotOf(settings.log)).pending.values()].map(({ record }) => record.kind);
}

/**
 * 別のタブ: 自分の restrict revoke が確定したあと、承認し直しの仮の記録（approve_session）を書く直前に、
 * 一度だけ別の操作を割り込ませる（同じアカウントの同じログへ、別の設定から追記する）。
 * `seen` には割り込みの時点の未解決の仮の記録の数（0 なら、自分の revoke のあと・仮の記録の前）を入れる。
 */
function beforeReapproval(
  settings: ClientSettings,
  between: () => Promise<unknown>,
  seen: number[],
): ClientSettings {
  let pending: (() => Promise<unknown>) | undefined = between;
  const { log } = settings;
  return {
    ...settings,
    log: {
      ...log,
      catchUp: log.catchUp.bind(log),
      issueBunkerSecret: log.issueBunkerSecret.bind(log),
      rotateEpoch: log.rotateEpoch.bind(log),
      async appendDecision(after, entry) {
        const run = entry.kind === "approve_session" ? pending : undefined;
        if (run !== undefined) {
          pending = undefined;
          seen.push((await snapshotOf(log)).pending.size);
          await run();
        }
        return log.appendDecision(after, entry);
      },
    },
  };
}

/** StartSessionRequest（仮の記録のあと、確定の前）の直前に、別の操作を一度だけ挟む。 */
function beforeStartSession(
  settings: ClientSettings,
  server: DeviceServer,
  between: () => Promise<unknown>,
): ClientSettings {
  let pending: (() => Promise<unknown>) | undefined = between;
  const api = new ApiClient(
    settings.api.origin,
    settings.api.signer,
    async (input, options) => {
      const path = new URL(requestUrl(input)).pathname;
      const run = path === "/v1/sessions" && options?.method === "POST" ? pending : undefined;
      pending = undefined;
      await run?.();
      return server.forward(input, options);
    },
    server.address,
    settings.api.protocol,
  );
  return { ...settings, api };
}

/** 同じアカウントの 2 台目の端末（別の IndexedDB と端末鍵。ペアリングで加わる）。 */
async function secondDevice(
  server: DeviceServer,
  owner: Account,
  protocol: 1 | 2,
): Promise<ClientSettings> {
  const runtime = { ...(await browser(server)), protocol };
  const joining = required(await startJoining(runtime), "a pairing attempt");
  const offered = await addDevice(owner, joining.invite, "Tablet", "browser");
  const joined = required(await pollJoining(runtime, joining.attempt), "an active second device");
  await offered.finish();
  await syncMembership(owner);
  return settingsOf(joined.account);
}

function narrowedOnly(error: unknown): NarrowedOnly {
  if (!(error instanceof NarrowedOnly)) throw new TypeError("expected NarrowedOnly");
  return error;
}

const v2Wide = {
  signKinds: [1, 6],
  legacyKindRanges: [{ from: 40_000, to: 50_000 }],
  crypto: [{ method: "nip44_encrypt" as const, peer }],
};
const v1Wide = {
  methods: ["get_public_key" as const, "sign_event" as const],
  kinds: [{ from: 1, to: 10 }],
};
const v1Kept = {
  methods: ["get_public_key" as const, "sign_event" as const],
  kinds: [{ from: 1, to: 5 }],
};

async function sharedWithRange(server: DeviceServer) {
  const { settings, client, account } = await connected(server, 2);
  const row = await rowOf(settings, client);
  await approveClient(settings, client, "reauthorize", v2Wide, generation(row), {
    permissions: required(row.permissionsV2, "v2"),
    connectionSeq: row.connectionSeq,
  });
  return { settings, client, account, row: await rowOf(settings, client) };
}

async function legacyWithRange(server: DeviceServer) {
  const { settings, client, account } = await connected(server, 1);
  const row = await rowOf(settings, client);
  await approveClient(settings, client, "reauthorize", v1Wide, generation(row), {
    permissions: required(row.permissions, "permissions"),
    connectionSeq: row.connectionSeq,
  });
  return { settings, client, account, row: await rowOf(settings, client) };
}

// ───── L17: 2 段の縮小は狭める位置を進め、前の判断の再利用を止める ─────

test.skipIf(!available)(
  "L17 shared (API 2): revoking a whole legacy range from the list summary stops the reuse of an earlier approval; the other grants stay",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await sharedWithRange(server);
      expect(await decision(settings, client, sign(45_000))).toBe("allow");
      const identity = await decideAllow(settings, client);
      const decided = await snapshotOf(settings.log);
      expect(decided.currentRequest(client, identity.requestId)?.narrowed).toBe(false);
      expect(sharedEffect(decided, identity, { version: 2 }, settings.api.now()).kind).toBe(
        "allow",
      );
      const before = narrowingOf(decided, client);

      // 画面と同じ組み立て（一覧の要約）から、範囲をまとめて取り消す。
      const [wide] = largeRanges(row);
      await expect(revokeRange(settings, row, required(wide, "large range"))).resolves.toBe(
        "reapproved",
      );

      const after = await snapshotOf(settings.log);
      expect(narrowingOf(after, client)).toBeGreaterThan(before);
      // 古い承認・成功の応答の再利用は L17 で止まる。
      expect(after.currentRequest(client, identity.requestId)?.narrowed).toBe(true);
      expect(sharedEffect(after, identity, { version: 2 }, settings.api.now())).toEqual({
        kind: "deny",
        reason: "permission_changed",
      });
      // 範囲だけが消え、個別の kind・暗号の許可・接続は残る。保留も残らない。
      expect(after.permissionsV2?.(client)).toEqual({
        signKinds: [1, 6],
        crypto: [{ method: "nip44_encrypt", peer }],
      });
      expect(await decision(settings, client, sign(45_000))).toBe("ask");
      expect(await decision(settings, client, sign(6))).toBe("allow");
      expect(await decision(settings, client, encrypt)).toBe("allow");
      expect((await rowOf(settings, client)).connected).toBe(true);
      expect(loadPending(settings)).toEqual([]);
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "L17 legacy (API 1): a narrowing edit advances the narrowing and stops the reuse of an earlier approval; a widening edit does not",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client, row } = await legacyWithRange(server);
      const identity = await decideAllow(settings, client);
      const republish = { kind: "republish", eventId: "aa".repeat(32), record: identity } as const;
      expect(await checkInherited(settings.log, republish, sign(3))).toEqual(republish);
      const before = narrowingOf(await snapshotOf(settings.log), client);

      // 「詳しく設定する」で範囲を 1-10 から 1-5 に狭める。
      await expect(saveGrant(settings, row, v1Kept)).resolves.toBe("reapproved");

      const after = await snapshotOf(settings.log);
      expect(narrowingOf(after, client)).toBeGreaterThan(before);
      expect(after.currentRequest(client, identity.requestId)?.narrowed).toBe(true);
      // 版 1 の署名器は、狭める変更より前の判断で、成功の応答を再公開しない。
      expect(await checkInherited(settings.log, republish, sign(3))).toEqual({
        kind: "deny",
        reason: "permissions_changed",
      });
      const narrowed = await rowOf(settings, client);
      expect(narrowed.permissions).toEqual(v1Kept);
      expect(narrowed.connected).toBe(true);
      expect(await decision(settings, client, sign(3))).toBe("allow");
      expect(await decision(settings, client, sign(7))).toBe("deny");
      expect(loadPending(settings)).toEqual([]);

      // 広げる編集は承認し直しだけで、狭める位置を進めない。
      const position = narrowingOf(await snapshotOf(settings.log), client);
      await expect(saveGrant(settings, narrowed, v1Wide)).resolves.toBe("widened");
      expect(narrowingOf(await snapshotOf(settings.log), client)).toBe(position);
      expect(await decision(settings, client, sign(7))).toBe("allow");
    } finally {
      await server.close();
    }
  },
  90_000,
);

// ───── N1: 2 段の間の、別のタブ・別の端末の取り消しが勝つ ─────

test.skipIf(!available)(
  "N1 shared (API 2): another tab's revoke between my revoke and the re-approval wins; nothing it revoked comes back",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await sharedWithRange(server);
      expect(await decision(settings, client, sign(6))).toBe("allow");
      const seen: number[] = [];
      const racing = beforeReapproval(
        settings,
        () => revokeScope(settings, client, { signKind: 6 }),
        seen,
      );
      const failure = await revokeRange(racing, row, { from: 40_000, to: 50_000 }).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(NarrowedOnly);
      expect(failure).toMatchObject({ pending: false, client });
      // 割り込みは、自分の revoke の確定のあと・承認し直しの仮の記録の前に入った。
      expect(seen).toEqual([0]);
      // 承認し直しは書かれず、許可は取り消したまま（kind 6 は戻らない）。
      expect(await pendingKinds(settings)).not.toContain("approve_session");
      expect(loadPending(settings)).toEqual([]);
      expect(await decision(settings, client, sign(6))).toBe("ask");
      expect(await decision(settings, client, sign(1))).toBe("ask");
      expect(await decision(settings, client, sign(45_000))).toBe("ask");
      expect(await decision(settings, client, encrypt)).toBe("ask");
      expect((await rowOf(settings, client)).connected).toBe(true);
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "N1 shared (API 2): another device's revoke between the re-approval's provisional record and its confirmation wins",
  async () => {
    const server = await launchDeviceServer(2, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, account, row } = await sharedWithRange(server);
      const other = await secondDevice(server, account, 2);
      const shown = await rowOf(settings, client);
      expect(shown.permissionsV2).toEqual(row.permissionsV2);
      // 承認し直しの仮の記録のあと、確定の前に、2 台目の端末が kind 6 を取り消す。
      const racing = beforeStartSession(settings, server, async () => {
        expect(await pendingKinds(other)).toContain("approve_session");
        await revokeScope(other, client, { signKind: 6 });
      });
      const failure = await revokeRange(racing, shown, { from: 40_000, to: 50_000 }).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(NarrowedOnly);
      expect(failure).toMatchObject({ pending: false, reason: { code: "conflict" } });
      // 確定は書かれず、仮の記録は取り消された。どちらの端末でも、kind 6 も残す許可も戻らない。
      expect(await pendingKinds(settings)).not.toContain("approve_session");
      expect(loadPending(settings)).toEqual([]);
      for (const device of [settings, other]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- two devices, in order
        expect(await decision(device, client, sign(6))).toBe("ask");
        // oxlint-disable-next-line eslint/no-await-in-loop -- two devices, in order
        expect(await decision(device, client, sign(1))).toBe("ask");
        // oxlint-disable-next-line eslint/no-await-in-loop -- two devices, in order
        expect(await decision(device, client, encrypt)).toBe("ask");
      }
    } finally {
      await server.close();
    }
  },
  90_000,
);

test.skipIf(!available)(
  "N1 legacy (API 1): another tab's revoke between my revoke and the re-approval wins; the kept range does not come back",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client, row } = await legacyWithRange(server);
      expect(await decision(settings, client, sign(4))).toBe("allow");
      const seen: number[] = [];
      const racing = beforeReapproval(
        settings,
        () => restrictClient(settings, client, "revoke", generation(row)),
        seen,
      );
      const failure = await saveGrant(racing, row, v1Kept).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(NarrowedOnly);
      expect(failure).toMatchObject({ pending: false });
      expect(seen).toEqual([0]);
      expect(loadPending(settings)).toEqual([]);
      expect(await decision(settings, client, sign(4))).toBe("deny");
      expect(await decision(settings, client, sign(1))).toBe("deny");
      expect((await rowOf(settings, client)).permissions).toEqual({ methods: [], kinds: [] });
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "N1 legacy (API 1): another device's narrowing between the re-approval's provisional record and its confirmation wins",
  async () => {
    const server = await launchDeviceServer(2);
    try {
      const { settings, client, account } = await legacyWithRange(server);
      const other = await secondDevice(server, account, 1);
      const shown = await rowOf(settings, client);
      const racing = beforeStartSession(settings, server, async () => {
        expect(await pendingKinds(other)).toContain("approve_session");
        await restrictClient(other, client, "revoke", generation(shown));
      });
      const failure = await saveGrant(racing, shown, v1Kept).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(NarrowedOnly);
      expect(failure).toMatchObject({ pending: false, reason: { code: "conflict" } });
      expect(await pendingKinds(settings)).not.toContain("approve_session");
      expect(loadPending(settings)).toEqual([]);
      for (const device of [settings, other]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- two devices, in order
        expect(await decision(device, client, sign(3))).toBe("deny");
      }
      expect((await rowOf(settings, client)).permissions).toEqual({ methods: [], kinds: [] });
    } finally {
      await server.close();
    }
  },
  90_000,
);

// ───── 保留の再開: 自分の revoke の位置に結び付いた承認し直し ─────

test.skipIf(!available)(
  "a re-approval left at the confirm stage is pending, keeps my revoke's position, and resumes only while no newer narrowing exists",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await sharedWithRange(server);
      const losing = { ...settings, log: logFailingConfirm(settings.log) };
      const failure = await revokeRange(losing, row, { from: 40_000, to: 50_000 }).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(NarrowedOnly);
      const { narrowedAt } = narrowedOnly(failure);
      // 最新のログで仮の記録だけと確かめたので「止まっている」と言える（M1）。
      expect(failure).toMatchObject({ pending: true, state: "paused" });
      // 同じ検証済みのスナップショットで、仮の記録と、revoke のあとの空の許可・同じ接続の位置を確かめた。
      await expect(
        reapprovalOutcome(settings, required(narrowedOnly(failure).op, "my operation")),
      ).resolves.toBe("paused");
      expect(loadPending(settings)).toMatchObject([{ stage: "confirm", shown: { narrowedAt } }]);
      // その間、残す許可も止まっている（安全側）。
      expect(await decision(settings, client, sign(6))).toBe("ask");
      // 再開で同じ照合をして確定し、結果を一件ずつ伝える。
      const settled: [number | undefined, unknown][] = [];
      await expect(
        resumeApprovals(settings, (op, error) => {
          settled.push([op.shown?.narrowedAt, error]);
        }),
      ).resolves.toBe(1);
      expect(settled).toEqual([[narrowedAt, undefined]]);
      expect(loadPending(settings)).toEqual([]);
      expect(await decision(settings, client, sign(6))).toBe("allow");
      expect(await decision(settings, client, sign(45_000))).toBe("ask");

      // 保留のあいだに別のタブが取り消したら、再開は取り消しに負けて止まる（保留も消える）。
      const again = await rowOf(settings, client);
      await approveClient(settings, client, "reauthorize", v2Wide, generation(again), {
        permissions: required(again.permissionsV2, "v2"),
        connectionSeq: again.connectionSeq,
      });
      const failed = await revokeRange(losing, await rowOf(settings, client), {
        from: 40_000,
        to: 50_000,
      }).catch((error: unknown) => error);
      expect(failed).toMatchObject({ pending: true });
      await revokeScope(settings, client, { signKind: 6 });
      const stopped: unknown[] = [];
      await expect(
        resumeApprovals(settings, (_, error) => {
          stopped.push(error);
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(stopped).toMatchObject([{ code: "conflict" }]);
      expect(loadPending(settings)).toEqual([]);
      expect(await decision(settings, client, sign(6))).toBe("ask");
      expect(await decision(settings, client, sign(1))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  90_000,
);

// ───── 差し戻し 1（t182）: 自分の操作について検証できた事実だけを言い切る ─────

/**
 * 確定（confirm_session）の追記はサーバに届いて記録されるが、その応答と、そのあとの照合（ログの読み直し）を失う
 * （応答の消失・追記のあとの検証の失敗）。
 */
function losingConfirmReply(settings: ClientSettings): ClientSettings {
  const { log } = settings;
  let lost = false;
  return {
    ...settings,
    log: {
      ...log,
      catchUp: () =>
        lost
          ? Promise.resolve({ result: "unavailable", reason: "transport" } as const)
          : log.catchUp(),
      issueBunkerSecret: log.issueBunkerSecret.bind(log),
      rotateEpoch: log.rotateEpoch.bind(log),
      async appendDecision(after, entry) {
        const reply = await log.appendDecision(after, entry);
        if (entry.kind !== "confirm_session" || reply.result !== "appended") return reply;
        lost = true;
        return { result: "unavailable", reason: "transport" } as const;
      },
    },
  };
}

test.skipIf(!available)(
  "M1 shared (API 2): when the confirmation's reply and its check are both lost, the saved re-approval is unconfirmed, not paused; resuming verifies this operation's confirmation",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await sharedWithRange(server);
      const failure = await revokeRange(losingConfirmReply(settings), row, {
        from: 40_000,
        to: 50_000,
      }).catch((error: unknown) => error);
      const { narrowedAt } = narrowedOnly(failure);
      expect(failure).toMatchObject({ pending: true, state: "unconfirmed" });
      // サーバには確定が記録され、残す許可はもう有効（「止まっている」と言うと誤り）。
      expect(await decision(settings, client, sign(6))).toBe("allow");
      expect(await decision(settings, client, encrypt)).toBe("allow");
      expect(await decision(settings, client, sign(45_000))).toBe("ask");
      // 保存は再開用のデータとして残り、仮の記録だけとは言えない。
      expect(loadPending(settings)).toMatchObject([{ stage: "confirm", shown: { narrowedAt } }]);
      expect(typeof loadPending(settings)[0]?.provisionalSeq).toBe("number");
      // 続ける: この操作の確定（接続の位置＝この操作の仮の記録の位置）を確かめて成功にする。
      const settled: unknown[] = [];
      await expect(
        resumeApprovals(settings, (_, error) => {
          settled.push(error);
        }),
      ).resolves.toBe(1);
      expect(settled).toEqual([undefined]);
      expect(loadPending(settings)).toEqual([]);
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "M1 legacy (API 1): when the confirmation's reply and its check are both lost, the saved re-approval is unconfirmed, not paused",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client, row } = await legacyWithRange(server);
      const failure = await saveGrant(losingConfirmReply(settings), row, v1Kept).catch(
        (error: unknown) => error,
      );
      narrowedOnly(failure);
      expect(failure).toMatchObject({ pending: true, state: "unconfirmed" });
      expect(await decision(settings, client, sign(3))).toBe("allow");
      expect(await decision(settings, client, sign(7))).toBe("deny");
      await expect(resumeApprovals(settings)).resolves.toBe(1);
      expect(loadPending(settings)).toEqual([]);
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "M2: a saved re-approval cancelled by a later revoke is never reported as done, even after another operation re-approves the same set",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await sharedWithRange(server);
      const losing = { ...settings, log: logFailingConfirm(settings.log) };
      const failure = await revokeRange(losing, row, { from: 40_000, to: 50_000 }).catch(
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ state: "paused" });
      // A タブが保存を読む。
      const readByA = required(loadPending(settings)[0], "saved re-approval");
      // 後から同じアプリの取り消しが入り、B タブが同じ保存を再開して conflict（仮の記録を取り消す）。
      await revokeScope(settings, client, { signKind: 6 });
      await expect(resumeApprovals(settings)).rejects.toMatchObject({ code: "conflict" });
      expect(loadPending(settings)).toEqual([]);
      expect(await pendingKinds(settings)).not.toContain("approve_session");

      // A が読み取り済みの保存を続ける: 自分の操作は効いていない（取り消し）と確かめて conflict。
      savePending(settings, readByA);
      const first: unknown[] = [];
      await expect(
        resumeApprovals(settings, (_, error) => {
          first.push(error);
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(first).toMatchObject([{ code: "conflict" }]);

      // 別の操作で同じ集合を承認し直す（A の操作とは別の確定）。
      const current = await rowOf(settings, client);
      await approveClient(
        settings,
        client,
        "reauthorize",
        readByA.permissions,
        generation(current),
        {
          permissions: required(current.permissionsV2, "v2"),
          connectionSeq: current.connectionSeq,
        },
      );
      expect(await decision(settings, client, sign(6))).toBe("allow");
      // A がもう一度続けても、いまの権限の集合との一致では成功にしない（この操作の確定は確かめられない）。
      savePending(settings, readByA);
      const second: unknown[] = [];
      const resumed = await resumeApprovals(settings, (_, error) => {
        second.push(error);
      }).catch((error: unknown) => error);
      expect(resumed).toBeInstanceOf(ApprovalUnconfirmed);
      expect(second).toHaveLength(1);
      expect(second[0]).toBeInstanceOf(ApprovalUnconfirmed);
      expect(loadPending(settings)).toEqual([]);
    } finally {
      await server.close();
    }
  },
  90_000,
);

test.skipIf(!available)(
  "N1 shared (API 2): another device's revoke between my revoke and the re-approval's provisional record wins",
  async () => {
    const server = await launchDeviceServer(2, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, account } = await sharedWithRange(server);
      const other = await secondDevice(server, account, 2);
      const shown = await rowOf(settings, client);
      const seen: number[] = [];
      const racing = beforeReapproval(
        settings,
        () => revokeScope(other, client, { signKind: 6 }),
        seen,
      );
      const failure = await revokeRange(racing, shown, { from: 40_000, to: 50_000 }).catch(
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ state: "stopped" });
      expect(seen).toEqual([0]);
      expect(await pendingKinds(settings)).not.toContain("approve_session");
      for (const device of [settings, other]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- two devices, in order
        expect(await decision(device, client, sign(6))).toBe("ask");
        // oxlint-disable-next-line eslint/no-await-in-loop -- two devices, in order
        expect(await decision(device, client, sign(1))).toBe("ask");
      }
    } finally {
      await server.close();
    }
  },
  90_000,
);

test.skipIf(!available)(
  "N1 legacy (API 1): another device's revoke between my revoke and the re-approval's provisional record wins",
  async () => {
    const server = await launchDeviceServer(2);
    try {
      const { settings, client, account } = await legacyWithRange(server);
      const other = await secondDevice(server, account, 1);
      const shown = await rowOf(settings, client);
      const seen: number[] = [];
      const racing = beforeReapproval(
        settings,
        () => restrictClient(other, client, "revoke", generation(shown)),
        seen,
      );
      const failure = await saveGrant(racing, shown, v1Kept).catch((error: unknown) => error);
      expect(failure).toMatchObject({ state: "stopped" });
      expect(seen).toEqual([0]);
      for (const device of [settings, other]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- two devices, in order
        expect(await decision(device, client, sign(3))).toBe("deny");
      }
    } finally {
      await server.close();
    }
  },
  90_000,
);

// ───── 差し戻し 2（t182-2）: 「この操作の結果」と「この許可の今の効力」を分ける ─────

/** 取り消し（cancel_session）の追記だけが一時的に失敗する（ログは読める）。 */
function failingCancel(settings: ClientSettings): ClientSettings {
  const { log } = settings;
  return {
    ...settings,
    log: {
      ...log,
      catchUp: log.catchUp.bind(log),
      issueBunkerSecret: log.issueBunkerSecret.bind(log),
      rotateEpoch: log.rotateEpoch.bind(log),
      appendDecision: (after, entry) =>
        entry.kind === "cancel_session"
          ? Promise.resolve({ result: "unavailable", reason: "transport" } as const)
          : log.appendDecision(after, entry),
    },
  };
}

test.skipIf(!available)(
  "M1a: when another tab's ON took effect, a remaining provisional record of mine is not reported as paused",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await sharedWithRange(server);
      // A: revoke と承認し直しの仮の記録。確定は保留（head の競合が続く）。
      const losing = { ...settings, log: logFailingConfirm(settings.log) };
      const failure = await revokeRange(losing, row, { from: 40_000, to: 50_000 }).catch(
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ state: "paused" });
      // B: 最新の空の許可から、通常の kind ON を確定する。
      await setSignKind(settings, await rowOf(settings, client), 6, true);
      expect(await decision(settings, client, sign(6))).toBe("allow");
      // A の再開: 確定は競合し（許可と接続の位置が変わった）、取り消しの追記も一時的に失敗する。
      const settled: [PendingApproval, unknown][] = [];
      await expect(
        resumeApprovals(failingCancel(settings), (op, error) => {
          settled.push([op, error]);
        }),
      ).rejects.toMatchObject({ code: "unavailable" });
      const [[op, error] = []] = settled;
      // 仮の記録は残るが、許可は B の ON で有効。「止まっています」とは言わない（未確定）。
      expect(await pendingKinds(settings)).toContain("approve_session");
      await expect(reapprovalOutcome(settings, required(op, "my operation"), error)).resolves.toBe(
        "unconfirmed",
      );
      expect(await decision(settings, client, sign(6))).toBe("allow");
      // 続けると、取り消しを書いて、この操作の停止を明示的に確かめる。B の ON は残る。
      const stopped = await resumeApprovals(settings).catch((cause: unknown) => cause);
      expect(stopped).toBeInstanceOf(ApprovalStopped);
      await expect(
        reapprovalOutcome(settings, required(op, "my operation"), stopped),
      ).resolves.toBe("stopped");
      expect(await decision(settings, client, sign(6))).toBe("allow");
      expect(await pendingKinds(settings)).not.toContain("approve_session");
    } finally {
      await server.close();
    }
  },
  60_000,
);

/**
 * A の confirm_session はサーバで確定し、A は応答を失う。その間に B（同じブラウザの別のタブ）が、共有の保存から
 * 同じ operationId を再開し、この操作の確定を確かめて正常に終え、保存を消す（`resumedByB` に B の件数）。
 */
function lostConfirmFinishedElsewhere(
  settings: ClientSettings,
): ClientSettings & { resumedByB: number[] } {
  const { log } = settings;
  const resumedByB: number[] = [];
  return {
    ...settings,
    resumedByB,
    log: {
      ...log,
      catchUp: log.catchUp.bind(log),
      issueBunkerSecret: log.issueBunkerSecret.bind(log),
      rotateEpoch: log.rotateEpoch.bind(log),
      async appendDecision(after, entry) {
        const reply = await log.appendDecision(after, entry);
        if (entry.kind !== "confirm_session" || reply.result !== "appended") return reply;
        resumedByB.push(await resumeApprovals(settings));
        return { result: "unavailable", reason: "transport" } as const;
      },
    },
  };
}

test.skipIf(!available)(
  "M2a: when another tab finishes the same operation and clears the saved data, my lost confirmation reply is still verified as re-approved",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await sharedWithRange(server);
      const tabA = lostConfirmFinishedElsewhere(settings);
      // A が失敗を処理する: 保存は無いが、手元の操作で確定を確かめる（「承認し直していません」にしない）。
      await expect(revokeRange(tabA, row, { from: 40_000, to: 50_000 })).resolves.toBe(
        "reapproved",
      );
      expect(tabA.resumedByB).toEqual([1]);
      expect(loadPending(settings)).toEqual([]);
      expect(await decision(settings, client, sign(6))).toBe("allow");
      expect(await decision(settings, client, encrypt)).toBe("allow");
      expect(await decision(settings, client, sign(45_000))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  60_000,
);

// ───── I3b-2t+（t189 L-a・L-c）: 追記があいまいに失敗したら、この操作の記録の有無をログで照合する ─────

/** 実際に追記する（あとで応答だけを失う）。確定しなければ試験の前提が崩れている。 */
async function appendedOrThrow(
  log: ClientSettings["log"],
  after: Parameters<ClientSettings["log"]["appendDecision"]>[0],
  entry: Parameters<ClientSettings["log"]["appendDecision"]>[1],
): Promise<void> {
  const reply = await log.appendDecision(after, entry);
  if (reply.result !== "appended") throw new Error(`expected appended, got ${reply.result}`);
}

/**
 * `kind` の追記の結果を、あいまいにする（appendDecision が unavailable を返す）。
 * - lost: 最初の一回だけ、サーバには届いて確定し、応答（と追記のあとの照合）を失う。
 * - unsent: 最初の一回だけ、届かない。失敗を返す前に `between`（別のタブの操作。head が進む）を挟む。
 * - down: この kind の追記は、ずっと届かない（あとの照合の送り直しも）。
 * - lostThenDown: 最初の一回はサーバに届いて確定し、応答を失う。そのあとの送り直し（照合）は、ずっと届かない。
 */
function ambiguousAppend(
  settings: ClientSettings,
  kind: "restrict" | "approve_session",
  mode: "lost" | "unsent" | "down" | "lostThenDown",
  between?: () => Promise<unknown>,
): ClientSettings & { failed: number[] } {
  const { log } = settings;
  const failed: number[] = [];
  return {
    ...settings,
    failed,
    log: {
      ...log,
      catchUp: log.catchUp.bind(log),
      issueBunkerSecret: log.issueBunkerSecret.bind(log),
      rotateEpoch: log.rotateEpoch.bind(log),
      async appendDecision(after, entry) {
        const always = mode === "down" || mode === "lostThenDown";
        if (entry.kind !== kind || (!always && failed.length > 0))
          return log.appendDecision(after, entry);
        failed.push(after.head.seq);
        if (mode === "lost" || (mode === "lostThenDown" && failed.length === 1))
          await appendedOrThrow(log, after, entry);
        else await between?.();
        return { result: "unavailable", reason: "transport" } as const;
      },
    },
  };
}

test.skipIf(!available)(
  "L-a shared (API 2): the re-approval's provisional record reached the server but its reply was lost; the operation is not reported as stopped and goes on to re-approve",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await sharedWithRange(server);
      const lossy = ambiguousAppend(settings, "approve_session", "lost");
      const result = await revokeRange(lossy, row, { from: 40_000, to: 50_000 }).catch(
        (error: unknown) => error,
      );
      expect(lossy.failed).toHaveLength(1);
      // 修正の前は、仮の記録がログにあるのに state: "stopped"（画面は「止めたと確かめました」）だった。
      expect(result).not.toMatchObject({ state: "stopped" });
      // 仮の記録があると確かめたので、通常どおり StartSessionRequest と確定へ進む。
      expect(result).toBe("reapproved");
      expect(await pendingKinds(settings)).not.toContain("approve_session");
      expect(loadPending(settings)).toEqual([]);
      expect(await decision(settings, client, sign(6))).toBe("allow");
      expect(await decision(settings, client, encrypt)).toBe("allow");
      expect(await decision(settings, client, sign(45_000))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "L-a legacy (API 1): a lost reply of the provisional record is checked against the log, not reported as stopped",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client, row } = await legacyWithRange(server);
      const lossy = ambiguousAppend(settings, "approve_session", "lost");
      const result = await saveGrant(lossy, row, v1Kept).catch((error: unknown) => error);
      expect(result).not.toMatchObject({ state: "stopped" });
      expect(result).toBe("reapproved");
      expect(await decision(settings, client, sign(3))).toBe("allow");
      expect(await decision(settings, client, sign(7))).toBe("deny");
      expect(loadPending(settings)).toEqual([]);
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "L-a: a provisional record that never reached the server, verified absent after the head moved, is reported as not applied (not 'stopped by a conflict')",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await sharedWithRange(server);
      // 届かなかった間に、別のタブが kind 1 を取り消す（head が進む）。
      const lossy = ambiguousAppend(settings, "approve_session", "unsent", () =>
        revokeScope(settings, client, { signKind: 1 }),
      );
      const failure = await revokeRange(lossy, row, { from: 40_000, to: 50_000 }).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(NarrowedOnly);
      expect(failure).toMatchObject({ state: "not_applied", pending: false, client });
      expect(narrowedOnly(failure).op).toBeUndefined();
      // この操作の仮の記録は無く、保存も残らない。許可は取り消したまま。
      expect(await pendingKinds(settings)).not.toContain("approve_session");
      expect(loadPending(settings)).toEqual([]);
      expect(await decision(settings, client, sign(6))).toBe("ask");
      expect(await decision(settings, client, encrypt)).toBe("ask");
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "L-a: when the provisional record cannot be checked, the re-approval is unconfirmed and resumable; resuming verifies or writes it and confirms",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await sharedWithRange(server);
      const down = ambiguousAppend(settings, "approve_session", "down");
      const failure = await revokeRange(down, row, { from: 40_000, to: 50_000 }).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(NarrowedOnly);
      const { narrowedAt } = narrowedOnly(failure);
      // 照合（同じ記録の送り直し）も届かない: 止まったとも、保留とも言わない。続けられる。
      expect(failure).toMatchObject({ state: "unconfirmed", pending: true });
      expect(down.failed.length).toBeGreaterThanOrEqual(2);
      expect(loadPending(settings)).toMatchObject([
        { stage: "provisional", client, shown: { narrowedAt } },
      ]);
      expect(await decision(settings, client, sign(6))).toBe("ask");
      // 続ける（ログに届くようになった）: 仮の記録を確かめて（無ければ同じ照合で書いて）、確定まで進める。
      const settled: unknown[] = [];
      await expect(
        resumeApprovals(settings, (_, error) => {
          settled.push(error);
        }),
      ).resolves.toBe(1);
      expect(settled).toEqual([undefined]);
      expect(loadPending(settings)).toEqual([]);
      expect(await pendingKinds(settings)).not.toContain("approve_session");
      expect(await decision(settings, client, sign(6))).toBe("allow");
      expect(await decision(settings, client, sign(45_000))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "L-a: a resumable provisional record that another tab's revoke overtook is resumed as stopped; nothing it revoked comes back",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await sharedWithRange(server);
      const down = ambiguousAppend(settings, "approve_session", "down");
      const failure = await revokeRange(down, row, { from: 40_000, to: 50_000 }).catch(
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ state: "unconfirmed", pending: true });
      // 保留のあいだに、別のタブが同じアプリを取り消す（後から来た取り消しが勝つ）。
      await revokeScope(settings, client, { signKind: 6 });
      const stopped: unknown[] = [];
      await expect(
        resumeApprovals(settings, (_, error) => {
          stopped.push(error);
        }),
      ).rejects.toBeInstanceOf(ApprovalStopped);
      expect(stopped).toHaveLength(1);
      await expect(
        reapprovalOutcome(settings, required(narrowedOnly(failure).op, "my operation"), stopped[0]),
      ).resolves.toBe("stopped");
      expect(loadPending(settings)).toEqual([]);
      expect(await pendingKinds(settings)).not.toContain("approve_session");
      expect(await decision(settings, client, sign(6))).toBe("ask");
      expect(await decision(settings, client, sign(1))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "L-c shared (API 2): the first step's revoke reached the server but its reply was lost; it is verified and the kept grants are re-approved, not silently lost",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await sharedWithRange(server);
      const before = narrowingOf(await snapshotOf(settings.log), client);
      const lossy = ambiguousAppend(settings, "restrict", "lost");
      // 修正の前は、汎用のエラー（unavailable）だけで、残す許可は取り消されたまま黙って失われた。
      await expect(revokeRange(lossy, row, { from: 40_000, to: 50_000 })).resolves.toBe(
        "reapproved",
      );
      expect(lossy.failed).toHaveLength(1);
      expect(narrowingOf(await snapshotOf(settings.log), client)).toBeGreaterThan(before);
      expect(await decision(settings, client, sign(6))).toBe("allow");
      expect(await decision(settings, client, encrypt)).toBe("allow");
      expect(await decision(settings, client, sign(45_000))).toBe("ask");
      expect(loadPending(settings)).toEqual([]);
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "L-c: a revoke that never reached the server, verified absent, changed nothing; one that cannot be checked is unconfirmed",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await sharedWithRange(server);
      // 届かなかった間に、別のタブが別のアプリの許可を変える代わりに、同じアプリの kind 1 を取り消す（head が進む）。
      const unsent = ambiguousAppend(settings, "restrict", "unsent", () =>
        revokeScope(settings, client, { signKind: 1 }),
      );
      const absent = await revokeRange(unsent, row, { from: 40_000, to: 50_000 }).catch(
        (error: unknown) => error,
      );
      expect(absent).toBeInstanceOf(RevokeUnsettled);
      expect(absent).toMatchObject({ client, recorded: false });
      // この操作は何も変えていない: 範囲と kind 6・暗号は残る（kind 1 は別のタブの取り消し）。
      expect(await decision(settings, client, sign(45_000))).toBe("allow");
      expect(await decision(settings, client, sign(6))).toBe("allow");
      expect(await decision(settings, client, sign(1))).toBe("ask");
      expect(loadPending(settings)).toEqual([]);

      const shown = await rowOf(settings, client);
      const down = ambiguousAppend(settings, "restrict", "down");
      const unknown = await revokeRange(down, shown, { from: 40_000, to: 50_000 }).catch(
        (error: unknown) => error,
      );
      expect(unknown).toBeInstanceOf(RevokeUnsettled);
      expect(unknown).toMatchObject({ client, recorded: undefined });
      expect(loadPending(settings)).toEqual([]);
    } finally {
      await server.close();
    }
  },
  60_000,
);

// ───── 差し戻し 1（t198）: 新しい位置に仮記録を書く再開の条件、保存の障害、世代の交代 ─────

/** この端末の保存（localStorage）のうち、承認の保存だけが書けない（容量超過などを模す）。 */
function failingPendingStorage(): NonNullable<ClientSettings["pending"]> {
  return {
    getItem: (key) => localStorage.getItem(key),
    removeItem: (key) => {
      localStorage.removeItem(key);
    },
    key: (index) => localStorage.key(index),
    get length() {
      return localStorage.length;
    },
    setItem: (key, value) => {
      if (key.startsWith("rime.pending-approval:")) throw new Error("QuotaExceededError");
      localStorage.setItem(key, value);
    },
  };
}

/** スナップショットのログの世代（memberVersion。無ければ null）。 */
const memberVersionOf = (snapshot: { memberVersion?: number }): number | null =>
  snapshot.memberVersion ?? null;

/** approve_session の追記の結果（appended などの result）を集める。 */
function countingProvisional(settings: ClientSettings): ClientSettings & { results: string[] } {
  const { log } = settings;
  const results: string[] = [];
  return {
    ...settings,
    results,
    log: {
      ...log,
      catchUp: log.catchUp.bind(log),
      issueBunkerSecret: log.issueBunkerSecret.bind(log),
      rotateEpoch: log.rotateEpoch.bind(log),
      async appendDecision(after, entry) {
        const reply = await log.appendDecision(after, entry);
        if (entry.kind === "approve_session") results.push(reply.result);
        return reply;
      },
    },
  };
}

test.skipIf(!available)(
  "t198-1 shared (API 2): a kind ON whose provisional record could not be checked is not resumed past a later revoke of the same kind",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await sharedWithRange(server);
      expect(await decision(settings, client, sign(7))).toBe("ask");
      // kind 7 の ON: 仮の記録が届かず、照合もできない（provisional で保存する）。
      const down = ambiguousAppend(settings, "approve_session", "down");
      await expect(setSignKind(down, row, 7, true)).rejects.toMatchObject({ code: "unavailable" });
      expect(loadPending(settings)).toMatchObject([{ stage: "provisional", client }]);
      // 別の端末（タブ）が、まだ OFF の kind 7 を取り消す。表示した許可の集合と接続の位置は同じで、狭める位置だけが進む。
      const before = await snapshotOf(settings.log);
      await revokeScope(settings, client, { signKind: 7 });
      const after = await snapshotOf(settings.log);
      expect(narrowingOf(after, client)).toBeGreaterThan(narrowingOf(before, client));
      expect(after.permissionsV2?.(client)).toEqual(before.permissionsV2?.(client));
      expect(after.connectionSeq?.(client)).toBe(before.connectionSeq?.(client));
      // 再開（ページを開いたときの自動の再開と同じ）は、後から来た取り消しを越えて書かない。
      const resumed = await resumeApprovals(settings).catch((error: unknown) => error);
      expect(resumed).toBeInstanceOf(ApprovalStopped);
      expect(await pendingKinds(settings)).not.toContain("approve_session");
      expect(loadPending(settings)).toEqual([]);
      expect(await decision(settings, client, sign(7))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "t198-2: when the reply is lost, the check cannot run and the saved data cannot be written, the re-approval is held and resumable in the page, never 'not written'",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await sharedWithRange(server);
      const storage = failingPendingStorage();
      const lossy = {
        ...ambiguousAppend(settings, "approve_session", "lostThenDown"),
        pending: storage,
      };
      const failure = await revokeRange(lossy, row, { from: 40_000, to: 50_000 }).catch(
        (error: unknown) => error,
      );
      // 仮の記録はログにある。修正の前は、保存の例外で op が無いまま not_applied（書かれていない）だった。
      expect(await pendingKinds(settings)).toContain("approve_session");
      expect(failure).toBeInstanceOf(NarrowedOnly);
      // 手元の操作で照合する: ログは読めて、この操作の仮の記録が未解決で残る（照合済みの「保留」）。
      expect(failure).toMatchObject({ state: "paused", pending: true });
      const op = required(narrowedOnly(failure).op, "the operation held in memory");
      expect(op).toMatchObject({ stage: "provisional", client });
      // 保存はできていない（再読み込みでは引き継げない）。
      expect(loadPending(settings)).toEqual([]);
      // ページの中の再試行: 手元の操作を渡して続ける（保存はまだ書けない）。
      const retrying = { ...settings, pending: storage };
      await expect(resumeApprovals(retrying, undefined, [op])).resolves.toBe(1);
      expect(await pendingKinds(settings)).not.toContain("approve_session");
      expect(await decision(settings, client, sign(6))).toBe("allow");
      expect(await decision(settings, client, sign(45_000))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "t198-3: a provisional record another tab resolved is not written again by a tab that read the same saved operation, after the log's epoch changed",
  async () => {
    const server = await launchDeviceServer(2, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, account, row } = await sharedWithRange(server);
      const sent = await snapshotOf(settings.log);
      const shown = {
        permissions: required(row.permissionsV2, "v2"),
        connectionSeq: row.connectionSeq,
      };
      // 送ったが確かめられなかった kind 7 の ON（サーバの世代は古く、StartSessionRequest は拒否される）。
      const saved: PendingApproval = {
        operationId: opId(),
        client,
        expectedGeneration: generation(row) + 9,
        kind: "reauthorize",
        permissions: { ...shown.permissions, signKinds: [1, 6, 7] },
        shown,
        sentAfter: sent.head.seq,
        sentHead: sent.head,
        stage: "provisional",
      };
      savePending(settings, saved);
      const readByA = required(loadPending(settings)[0], "the saved operation");
      // B タブの再開: 仮の記録を書き、サーバが拒否し、取り消して解決する。
      await expect(resumeApprovals(settings)).rejects.toBeInstanceOf(ApprovalStopped);
      expect(loadPending(settings)).toEqual([]);
      expect(await pendingKinds(settings)).not.toContain("approve_session");
      // ログの世代が交代する（端末が加わる）。解決した操作の一意のタグは、新しい世代に持ち越されない。
      await secondDevice(server, account, 2);
      expect(memberVersionOf(await snapshotOf(settings.log))).not.toBe(memberVersionOf(sent));
      // A タブが、読み込み済みの同じ保存を続ける: 元の記録の有無を確かめられないので、新しい位置に書かない。
      savePending(settings, readByA);
      const tabA = countingProvisional(settings);
      const resumed = await resumeApprovals(tabA).catch((error: unknown) => error);
      expect(tabA.results).not.toContain("appended");
      expect(resumed).toBeInstanceOf(ApprovalStopped);
      expect(loadPending(settings)).toEqual([]);
      expect(await pendingKinds(settings)).not.toContain("approve_session");
      expect(await decision(settings, client, sign(7))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  90_000,
);

// ───── 差し戻し 2（t198-2）: 取消の後始末をメモリで引き継ぐ、同じ位置と証明できない再開は書かない ─────

/** 取り消し（cancel_session）の追記を受け付けないログ（ほかは通す）。 */
function refusingCancel(settings: ClientSettings): ClientSettings {
  const { log } = settings;
  return {
    ...settings,
    log: {
      ...log,
      catchUp: log.catchUp.bind(log),
      issueBunkerSecret: log.issueBunkerSecret.bind(log),
      rotateEpoch: log.rotateEpoch.bind(log),
      appendDecision: (after, entry) =>
        entry.kind === "cancel_session"
          ? Promise.resolve({ result: "unavailable", reason: "transport" } as const)
          : log.appendDecision(after, entry),
    },
  };
}

test.skipIf(!available)(
  "t198-2 N3: when the saved data cannot be written and the log refuses the cancellation after a server refusal, the cleanup stays in memory and can be retried",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await sharedWithRange(server);
      const storage = failingPendingStorage();
      // 表示した行のサーバの世代が古い: StartSessionRequest ははっきり拒否される（この操作は効かない）。
      const stale = {
        ...row,
        session: { ...required(row.session, "server row"), generation: generation(row) + 9 },
      };
      const blocked = { ...refusingCancel(settings), pending: storage };
      const failure = await revokeRange(blocked, stale, { from: 40_000, to: 50_000 }).catch(
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ state: "stopped" });
      // 承認は止まったが、仮の記録の取り消し（後始末）は残っている。保存には無い。
      const cleanup = narrowedOnly(failure).reason;
      expect(cleanup).toBeInstanceOf(CancelPending);
      const { op } = cancelPending(cleanup);
      expect(op).toMatchObject({ stage: "cancel", client });
      expect(loadPending(settings)).toEqual([]);
      expect(await pendingKinds(settings)).toContain("approve_session");
      // 同じ順序で、手元の操作から: 取り消しはまだ受け付けられない（後始末は残る）。
      await expect(cancelRejected(blocked, op)).rejects.toBeInstanceOf(CancelPending);
      await expect(reapprovalOutcome(blocked, op, cleanup)).resolves.toBe("stopped");
      // ログが受け付けるようになったら、ページの中の再試行で取り消しを書く（保存はまだ書けない）。
      const retrying = { ...settings, pending: storage };
      const settled: unknown[] = [];
      const resumed = await resumeApprovals(
        retrying,
        (_, error) => {
          settled.push(error);
        },
        [op],
      ).catch((error: unknown) => error);
      expect(resumed).toBeInstanceOf(ApprovalStopped);
      expect(resumed).not.toBeInstanceOf(CancelPending);
      expect(settled).toHaveLength(1);
      expect(await pendingKinds(settings)).not.toContain("approve_session");
      expect(await decision(settings, client, sign(6))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  60_000,
);

/** 送ったが確かめられなかった kind 7 の ON（サーバの世代は今のまま）。`extra` で保存の項目を変える。 */
function savedKindOn(
  sent: Awaited<ReturnType<typeof snapshotOf>>,
  client: string,
  row: Awaited<ReturnType<typeof rowOf>>,
  extra: Partial<PendingApproval>,
): PendingApproval {
  const shown = {
    permissions: required(row.permissionsV2, "v2"),
    connectionSeq: row.connectionSeq,
  };
  return {
    operationId: opId(),
    client,
    expectedGeneration: generation(row),
    kind: "reauthorize",
    permissions: { ...shown.permissions, signKinds: [1, 6, 7] },
    shown,
    sentAfter: sent.head.seq,
    stage: "provisional",
    ...extra,
  };
}

/** スナップショットからログの世代の手がかり（memberVersion）を隠す（両時点で不明を模す）。 */
function hidingMemberVersion(settings: ClientSettings): ClientSettings {
  const { log } = settings;
  return {
    ...settings,
    log: {
      ...log,
      async catchUp(minimumSeq) {
        const result = await log.catchUp(minimumSeq);
        if (result.result === "current")
          delete (result.snapshot as { memberVersion?: number }).memberVersion;
        return result;
      },
      appendDecision: log.appendDecision.bind(log),
      issueBunkerSecret: log.issueBunkerSecret.bind(log),
      rotateEpoch: log.rotateEpoch.bind(log),
    },
  };
}

type Sent = Awaited<ReturnType<typeof snapshotOf>>;

/** 関係の無い記録（bunker の秘密の発行）で head を進める（move が false なら何もしない）。 */
async function moveHeadIf(settings: ClientSettings, move: boolean): Promise<string> {
  if (!move) return "appended";
  return (await settings.log.issueBunkerSecret(await snapshotOf(settings.log))).result;
}

function cancelPending(error: unknown): CancelPending {
  if (!(error instanceof CancelPending)) throw new TypeError("expected CancelPending");
  return error;
}
/** 差し戻し 1 の形の保存（送った時点の memberVersion だけを持ち、head を持たない）も作れる。 */
type SavedFields = Partial<PendingApproval> & { sentMemberVersion?: number | null };

/** 同じ位置と証明できない再開の 3 つの場合: [名前, 再開するタブ, 保存の項目, 関係の無い記録で head を進めるか]。 */
const unprovable: [
  string,
  (settings: ClientSettings) => ClientSettings,
  (sent: Sent) => SavedFields,
  boolean,
][] = [
  // 同じメンバー版のまま head が進む（同じメンバー版の次の正規のチェックポイントでも、こうなり得る。タグの鍵は変わる）。
  [
    "the same member version after the head moved",
    (settings) => settings,
    (sent) => ({ sentMemberVersion: memberVersionOf(sent), sentHead: sent.head }),
    true,
  ],
  // 送った時点も再開の時点も、世代が分からない。
  [
    "an unknown epoch on both sides",
    hidingMemberVersion,
    () => ({ sentMemberVersion: null }),
    true,
  ],
  // 旧い保存（送った時点の head が無い）。head が動いていなくても、同じ位置と証明できない。
  [
    "an old save",
    (settings) => settings,
    (sent) => ({ sentMemberVersion: memberVersionOf(sent) }),
    false,
  ],
];

for (const [label, tabOf, extra, moveHead] of unprovable) {
  test.skipIf(!available)(
    `t198-2 epoch: with ${label}, a resume cannot prove the same log epoch and writes nothing at a new position`,
    async () => {
      const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
      try {
        const { settings, client, row } = await sharedWithRange(server);
        const tab = tabOf(settings);
        const sent = await snapshotOf(tab.log);
        savePending(settings, savedKindOn(sent, client, row, extra(sent)));
        // 関係の無い記録（このアプリの狭める記録・接続は変わらない）で head を進める。
        expect(await moveHeadIf(settings, moveHead)).toBe("appended");
        const counting = countingProvisional(tab);
        const resumed = await resumeApprovals(counting).catch((error: unknown) => error);
        expect(counting.results).toEqual([]);
        expect(resumed).toBeInstanceOf(ApprovalStopped);
        expect(loadPending(settings)).toEqual([]);
        expect(await pendingKinds(settings)).not.toContain("approve_session");
        expect(await decision(settings, client, sign(7))).toBe("ask");
      } finally {
        await server.close();
      }
    },
    60_000,
  );
}

// ───── 差し戻し 3（t198-3）: 同じ操作では、メモリの取消の段階を保存の古い段階より優先する ─────

/** 承認の保存のうち、取消の段階（stage: cancel）の書き込みだけが失敗する（それより前の段階は書ける）。 */
function failingCancelStageStorage(): NonNullable<ClientSettings["pending"]> {
  return {
    getItem: (key) => localStorage.getItem(key),
    removeItem: (key) => {
      localStorage.removeItem(key);
    },
    key: (index) => localStorage.key(index),
    get length() {
      return localStorage.length;
    },
    setItem: (key, value) => {
      if (key.startsWith("rime.pending-approval:") && value.includes('"stage":"cancel"'))
        throw new Error("QuotaExceededError");
      localStorage.setItem(key, value);
    },
  };
}

/** StartSessionRequest（POST /v1/sessions）を数える。 */
function countingSessions(
  settings: ClientSettings,
  server: DeviceServer,
): ClientSettings & { sessions: number[] } {
  const sessions: number[] = [];
  const api = new ApiClient(
    settings.api.origin,
    settings.api.signer,
    (input, options) => {
      const path = new URL(requestUrl(input)).pathname;
      if (path === "/v1/sessions" && options?.method === "POST") sessions.push(sessions.length);
      return server.forward(input, options);
    },
    server.address,
    settings.api.protocol,
  );
  return { ...settings, api, sessions };
}

test.skipIf(!available)(
  "t198-3 N3: when only the cancel stage could not be saved over the older http stage, the in-page retry cancels and never returns to the start request",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await sharedWithRange(server);
      const storage = failingCancelStageStorage();
      const stale = {
        ...row,
        session: { ...required(row.session, "server row"), generation: generation(row) + 9 },
      };
      const failure = await revokeRange({ ...refusingCancel(settings), pending: storage }, stale, {
        from: 40_000,
        to: 50_000,
      }).catch((error: unknown) => error);
      expect(failure).toMatchObject({ state: "stopped" });
      const { op } = cancelPending(narrowedOnly(failure).reason);
      // 保存には、同じ操作の古い段階（http）だけが残る。
      expect(loadPending(settings)).toMatchObject([{ operationId: op.operationId, stage: "http" }]);
      expect(await pendingKinds(settings)).toContain("approve_session");
      // ページの中の再試行（ログは取消を受け付けるようになった。取消の段階はまだ保存できない）。
      const retrying = countingSessions({ ...settings, pending: storage }, server);
      const resumed = await resumeApprovals(retrying, undefined, [op]).catch(
        (error: unknown) => error,
      );
      expect(resumed).toBeInstanceOf(ApprovalStopped);
      expect(resumed).not.toBeInstanceOf(CancelPending);
      // 開始の要求に戻らない（再付与の経路を通らない）。仮の記録は取り消され、許可は戻らない。
      expect(retrying.sessions).toEqual([]);
      expect(await pendingKinds(settings)).not.toContain("approve_session");
      expect(loadPending(settings)).toEqual([]);
      expect(await decision(settings, client, sign(6))).toBe("ask");
      expect(await decision(settings, client, encrypt)).toBe("ask");
    } finally {
      await server.close();
    }
  },
  60_000,
);

// ───── 差し戻し 4（t198-4）: 送り直しても受理されないと証明できる拒否だけを終端にする ─────

type SessionFailure = { status: number; code: string } | "sign";

/**
 * StartSessionRequest（POST /v1/sessions）を、`failing.now` が有るあいだ失敗させる（サーバには届かないか、拒否を
 * 記録しない一時的な失敗）。"sign" は端末の要求の署名の失敗（送る前に止まる）。
 */
function failingSessions(
  settings: ClientSettings,
  server: DeviceServer,
  failing: { now: SessionFailure | undefined },
): ClientSettings {
  const { signer } = settings.api;
  const api = new ApiClient(
    settings.api.origin,
    signer === undefined
      ? signer
      : {
          publicKey: signer.publicKey,
          signRequest: (request) => {
            if (failing.now === "sign" && request.target === "/v1/sessions")
              throw new Error("signing failed");
            return signer.signRequest(request);
          },
        },
    (input, options) => {
      const path = new URL(requestUrl(input)).pathname;
      const failure = failing.now;
      if (
        path !== "/v1/sessions" ||
        options?.method !== "POST" ||
        failure === undefined ||
        failure === "sign"
      )
        return server.forward(input, options);
      return Promise.resolve(
        new Response(JSON.stringify({ error: { code: failure.code } }), {
          status: failure.status,
          headers: { "content-type": "application/json" },
        }),
      );
    },
    server.address,
    settings.api.protocol,
  );
  return { ...settings, api };
}

test.skipIf(!available)(
  "t198-4: after a transient refusal whose cancellation could not be written, the page does not say stopped; another tab completes it with only the kept grants",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client, row } = await sharedWithRange(server);
      const failing: { now: SessionFailure | undefined } = {
        now: { status: 429, code: "rate_limited" },
      };
      // 開始の要求が一時的に断られ（サーバは拒否を記録しない）、取消の追記と取消の段階の保存も書けない。
      const tab = {
        ...failingSessions(refusingCancel(settings), server, failing),
        pending: failingCancelStageStorage(),
      };
      const failure = await revokeRange(tab, row, { from: 40_000, to: 50_000 }).catch(
        (error: unknown) => error,
      );
      failing.now = undefined;
      expect(failure).toBeInstanceOf(NarrowedOnly);
      // 修正の前は stopped（「この操作で許可が付与されることはありません」）と言い切った。
      expect(failure).not.toMatchObject({ state: "stopped" });
      expect(failure).toMatchObject({ pending: true });
      expect(narrowedOnly(failure).reason).toBeInstanceOf(ApprovalPending);
      expect(loadPending(settings)).toMatchObject([{ stage: "http", client }]);
      // 別のタブ（または古いコピー）が保存から再開して、操作を完了する。
      await expect(resumeApprovals(settings)).resolves.toBe(1);
      expect(loadPending(settings)).toEqual([]);
      expect(await pendingKinds(settings)).not.toContain("approve_session");
      // 付与されるのは、利用者が残すと決めた範囲だけ。取り消した範囲は戻らない。
      expect(await decision(settings, client, sign(6))).toBe("allow");
      expect(await decision(settings, client, encrypt)).toBe("allow");
      expect(await decision(settings, client, sign(45_000))).toBe("ask");
      expect((await snapshotOf(settings.log)).permissionsV2?.(client)).toEqual({
        signKinds: [1, 6],
        crypto: [{ method: "nip44_encrypt", peer }],
      });
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "t198-4: only a refusal proven never to be accepted on a resend (a generation conflict) ends the operation; transient failures keep it saved and resumable",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client } = await sharedWithRange(server);
      const transient: [number, SessionFailure][] = [
        [7, { status: 429, code: "rate_limited" }],
        [8, { status: 403, code: "forbidden" }],
        [9, { status: 400, code: "bad_request" }],
        [10, { status: 401, code: "unauthorized" }],
        [11, "sign"],
      ];
      /* oxlint-disable eslint/no-await-in-loop -- one kind at a time */
      for (const [kind, reason] of transient) {
        const failing: { now: SessionFailure | undefined } = { now: reason };
        const row = await rowOf(settings, client);
        const failure = await setSignKind(
          failingSessions(settings, server, failing),
          row,
          kind,
          true,
        ).catch((error: unknown) => error);
        failing.now = undefined;
        // 終端（止まった・付与されない）とは言わない。保存した操作から続けられる。
        expect([kind, failure instanceof ApprovalStopped]).toEqual([kind, false]);
        expect([kind, failure]).toEqual([kind, expect.any(ApprovalPending)]);
        expect(loadPending(settings)).toMatchObject([{ stage: "http", client }]);
        await expect(resumeApprovals(settings)).resolves.toBe(1);
        expect(await decision(settings, client, sign(kind))).toBe("allow");
      }
      /* oxlint-enable eslint/no-await-in-loop */
      // 世代の不一致（サーバの世代は単調に増える）は、送り直しても受理されない: 終端。
      const row = await rowOf(settings, client);
      const stale = {
        ...row,
        session: { ...required(row.session, "server row"), generation: generation(row) + 9 },
      };
      const refused = await setSignKind(settings, stale, 12, true).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ApprovalStopped);
      expect(refused).toMatchObject({ code: "conflict" });
      expect(loadPending(settings)).toEqual([]);
      expect(await decision(settings, client, sign(12))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  90_000,
);
