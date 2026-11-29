/* oxlint-disable eslint/max-lines-per-function, eslint/max-lines, import/max-dependencies -- each case walks a real server through display, save and decision */
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { ApiClient } from "../api/index.ts";
import { decide, type Nip46Request } from "../policy/index.ts";
import { sharedEffect } from "../signer/shared-ledger.ts";
import { sharedProposal } from "../signer/shared-proposal.ts";
import { expandTemplate } from "../signer/templates.ts";
import { snapshotOf } from "./client-settings.ts";
import { NarrowedOnly, revokeRange, revokeScope, setSignKind } from "./client-permissions.ts";
import { kindSwitches, largeRanges } from "./client-view.ts";
import {
  approveClient,
  listClients,
  loadPending,
  restrictClient,
  type ClientSettings,
} from "./clients.ts";
import { connected } from "./clients-logout-test-support.ts";
import { logFailingConfirm } from "./session-support.ts";
import { required, stubStorage } from "./flow-support.ts";

beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

const userKey = "ee".repeat(32);
const peer = "12".repeat(32);

/** 画面に出した行の世代（行がまだ無ければ 0。設定の新規作成と同じ）。 */
const generation = (row: { session?: { generation: number } | undefined }): number =>
  row.session?.generation ?? 0;

/** StartSessionRequest（仮の記録のあと、確定の前）が届く直前に、別のタブの操作を一度だけ挟む設定。 */
function beforeStartSession(
  settings: ClientSettings,
  server: DeviceServer,
  between: () => Promise<void>,
): ClientSettings {
  let pending: (() => Promise<void>) | undefined = between;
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

/** 版 1: lib/policy の判断。版 2: 共有の判断（shared-proposal）。どちらも最新のログの投影から。 */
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

test.skipIf(!available)(
  "shared (API 2): kind switches, an individual crypto revoke and an unblock reach the shared decision",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      // 接続済み（kind 1 だけ自動）。
      const { settings, client } = await connected(server, 2);
      let row = await rowOf(settings, client);
      expect(row.permissionsV2).toEqual({ signKinds: [1], crypto: [] });
      expect(await decision(settings, client, sign(6))).toBe("ask");

      // 修正前の画面が送っていた版 1 の形は、版 2 のログに拒否され、conflict になっていた。
      await expect(
        approveClient(
          settings,
          client,
          "reauthorize",
          { methods: ["sign_event"], kinds: [{ from: 6, to: 6 }] },
          generation(row),
        ),
      ).rejects.toMatchObject({ code: "conflict" });

      // ON: 承認し直し（今の集合 ∪ {6}）。conflict にならない。
      await setSignKind(settings, row, 6, true);
      row = await rowOf(settings, client);
      expect(row.permissionsV2).toEqual({ signKinds: [1, 6], crypto: [] });
      expect(await decision(settings, client, sign(6))).toBe("allow");
      expect(await decision(settings, client, sign(1))).toBe("allow");
      expect(row).toMatchObject({ connected: true, session: { state: "known" } });

      // 相手ごとの暗号の許可（確認ページの「今後自動」と同じ形）を足し、ON で残ることを確かめる。
      await approveClient(
        settings,
        client,
        "reauthorize",
        { signKinds: [1, 6], crypto: [{ method: "nip44_encrypt", peer }] },
        generation(row),
        {
          permissions: required(row.permissionsV2, "v2 permissions"),
          connectionSeq: row.connectionSeq,
        },
      );
      row = await rowOf(settings, client);
      expect(await decision(settings, client, encrypt)).toBe("allow");
      await setSignKind(settings, row, 7, true);
      row = await rowOf(settings, client);
      expect(row.permissionsV2).toEqual({
        signKinds: [1, 6, 7],
        crypto: [{ method: "nip44_encrypt", peer }],
      });
      expect(await decision(settings, client, encrypt)).toBe("allow");

      // OFF: その kind だけの取り消し（revoke_scope）。ほかの許可と接続は残る。
      await setSignKind(settings, row, 1, false);
      row = await rowOf(settings, client);
      expect(row.permissionsV2).toEqual({
        signKinds: [6, 7],
        crypto: [{ method: "nip44_encrypt", peer }],
      });
      expect(await decision(settings, client, sign(1))).toBe("ask");
      expect(await decision(settings, client, sign(6))).toBe("allow");

      // 暗号の個別の取り消し。
      await revokeScope(settings, client, { method: "nip44_encrypt", peer });
      row = await rowOf(settings, client);
      expect(row.permissionsV2).toEqual({ signKinds: [6, 7], crypto: [] });
      expect(await decision(settings, client, encrypt)).toBe("ask");
      expect(await decision(settings, client, sign(7))).toBe("allow");
      expect(row.connected).toBe(true);

      // block → 版 2 の解除はテンプレート（基本）の展開。
      await restrictClient(settings, client, "block", generation(row));
      expect(await decision(settings, client, sign(7))).toBe("deny");
      row = await rowOf(settings, client);
      await approveClient(
        settings,
        client,
        "unblock",
        expandTemplate("basic", null),
        generation(row),
      );
      row = await rowOf(settings, client);
      expect(row).toMatchObject({ blocked: false, connected: true });
      expect(row.permissionsV2).toEqual(expandTemplate("basic", null));
      expect(await decision(settings, client, sign(16))).toBe("allow");
      expect(await decision(settings, client, sign(20))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  90_000,
);

test.skipIf(!available)(
  "shared (API 2): a switch shown before another tab's revoke stops with conflict and writes nothing",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client } = await connected(server, 2);
      const shown = await rowOf(settings, client);
      // 画面を出したあとで、別のタブが kind 1 を取り消した（サーバの世代には現れない変更）。
      await revokeScope(settings, client, { signKind: 1 });
      const head = (await snapshotOf(settings.log)).head.seq;
      await expect(setSignKind(settings, shown, 6, true)).rejects.toMatchObject({
        code: "conflict",
      });
      // 何も追記していない（取り消した kind 1 を、古い表示から戻さない）。
      expect((await snapshotOf(settings.log)).head.seq).toBe(head);
      expect(await decision(settings, client, sign(1))).toBe("ask");
      expect(await decision(settings, client, sign(6))).toBe("ask");
      // 取り直した一覧からなら保存できる。
      await setSignKind(settings, await rowOf(settings, client), 6, true);
      expect((await rowOf(settings, client)).permissionsV2).toEqual({ signKinds: [6], crypto: [] });
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "legacy (API 1): kind switches add and split the legacy range and reach lib/policy",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      // 接続済み（sign_event、kind 1）。
      const { settings, client } = await connected(server, 1);
      let row = await rowOf(settings, client);
      expect(row.permissionsV2).toBeUndefined();
      expect(await decision(settings, client, sign(6))).toBe("deny");
      await setSignKind(settings, row, 6, true);
      row = await rowOf(settings, client);
      expect(row.permissions).toEqual({
        methods: ["sign_event"],
        kinds: [
          { from: 1, to: 1 },
          { from: 6, to: 6 },
        ],
      });
      expect(await decision(settings, client, sign(6))).toBe("allow");

      // 範囲を承認し直して（詳しく設定する）、その中の 1 kind を切る → 範囲を分割する。
      await approveClient(
        settings,
        client,
        "reauthorize",
        { methods: ["get_public_key", "sign_event"], kinds: [{ from: 1, to: 10 }] },
        generation(row),
        { permissions: required(row.permissions, "permissions"), connectionSeq: row.connectionSeq },
      );
      row = await rowOf(settings, client);
      await setSignKind(settings, row, 3, false);
      row = await rowOf(settings, client);
      expect(row.permissions).toEqual({
        methods: ["get_public_key", "sign_event"],
        kinds: [
          { from: 1, to: 2 },
          { from: 4, to: 10 },
        ],
      });
      expect(await decision(settings, client, sign(3))).toBe("deny");
      expect(await decision(settings, client, sign(4))).toBe("allow");

      // 古い表示からの保存は conflict（別のタブが先に変えた）。
      const stale = row;
      await setSignKind(settings, row, 5, false);
      await expect(setSignKind(settings, stale, 7, false)).rejects.toMatchObject({
        code: "conflict",
      });
      expect(await decision(settings, client, sign(7))).toBe("allow");
    } finally {
      await server.close();
    }
  },
  90_000,
);

test.skipIf(!available)(
  "shared (API 2): a revoke after the provisional record and before the confirmation cancels the ON with conflict",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client } = await connected(server, 2);
      const shown = await rowOf(settings, client);
      // ON の仮の記録のあと、確定の前に、別のタブが kind 1 を取り消す。
      const racing = beforeStartSession(settings, server, () =>
        revokeScope(settings, client, { signKind: 1 }),
      );
      await expect(setSignKind(racing, shown, 6, true)).rejects.toMatchObject({
        code: "conflict",
      });
      // 仮の記録は取り消され、保留も残らない。取り消しは保たれ、ON は効かない。
      const snapshot = await snapshotOf(settings.log);
      expect([...snapshot.pending.values()].map(({ record }) => record.kind)).not.toContain(
        "approve_session",
      );
      expect(loadPending(settings)).toEqual([]);
      expect(snapshot.permissionsV2?.(client)).toEqual({ signKinds: [], crypto: [] });
      expect(await decision(settings, client, sign(1))).toBe("ask");
      expect(await decision(settings, client, sign(6))).toBe("ask");
      expect((await rowOf(settings, client)).connected).toBe(true);
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "shared (API 2): of two ONs shown from the same list, the one confirmed later fails with conflict instead of dropping the other",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client } = await connected(server, 2);
      const shown = await rowOf(settings, client);
      // タブ A（kind 6）の仮の記録のあと、確定の前に、同じ一覧を見ていたタブ B（kind 7）が最後まで進む。
      const tabA = beforeStartSession(settings, server, () =>
        setSignKind(settings, shown, 7, true),
      );
      await expect(setSignKind(tabA, shown, 6, true)).rejects.toMatchObject({ code: "conflict" });
      const row = await rowOf(settings, client);
      // B の kind 7 は残り、A の古い集合（{1, 6}）で上書きされない。A の保留も残らない。
      expect(row.permissionsV2).toEqual({ signKinds: [1, 7], crypto: [] });
      expect(await decision(settings, client, sign(7))).toBe("allow");
      expect(await decision(settings, client, sign(6))).toBe("ask");
      expect(loadPending(settings)).toEqual([]);
      const snapshot = await snapshotOf(settings.log);
      expect([...snapshot.pending.values()].map(({ record }) => record.kind)).not.toContain(
        "approve_session",
      );
      // 取り直した一覧からなら、A の ON も保存できる。
      await setSignKind(settings, row, 6, true);
      expect((await rowOf(settings, client)).permissionsV2).toEqual({
        signKinds: [1, 6, 7],
        crypto: [],
      });
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "shared (API 2): kinds carried in legacy ranges are listed and revoked from the list, one by one or a large range at once",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client } = await connected(server, 2);
      let row = await rowOf(settings, client);
      // 旧版（版 1）から持ち越した範囲（小さい範囲と大きな範囲）。
      await approveClient(
        settings,
        client,
        "reauthorize",
        {
          signKinds: [1],
          legacyKindRanges: [
            { from: 15, to: 25 },
            { from: 40_000, to: 50_000 },
          ],
          crypto: [],
        },
        generation(row),
        { permissions: required(row.permissionsV2, "v2"), connectionSeq: row.connectionSeq },
      );
      row = await rowOf(settings, client);
      expect(await decision(settings, client, sign(19))).toBe("allow");
      expect(await decision(settings, client, sign(45_000))).toBe("allow");
      // 一覧のスイッチ（画面と同じ組み立て）から kind 19 を切る。
      const kind19 = required(
        kindSwitches(row).find((item) => item.kind === 19),
        "switch for kind 19",
      );
      expect(kind19.on).toBe(true);
      await setSignKind(settings, row, kind19.kind, false);
      row = await rowOf(settings, client);
      expect(row.permissionsV2?.legacyKindRanges).toEqual([
        { from: 15, to: 18 },
        { from: 20, to: 25 },
        { from: 40_000, to: 50_000 },
      ]);
      expect(await decision(settings, client, sign(19))).toBe("ask");
      expect(await decision(settings, client, sign(20))).toBe("allow");
      // 大きな範囲は、一覧の要約からまとめて取り消す。ほかの許可は残る。
      const [wide] = largeRanges(row);
      await revokeRange(settings, row, required(wide, "large range"));
      row = await rowOf(settings, client);
      expect(row.permissionsV2).toEqual({
        signKinds: [1],
        legacyKindRanges: [
          { from: 15, to: 18 },
          { from: 20, to: 25 },
        ],
        crypto: [],
      });
      expect(await decision(settings, client, sign(45_000))).toBe("ask");
      expect(await decision(settings, client, sign(20))).toBe("allow");
      expect(await decision(settings, client, sign(1))).toBe("allow");
    } finally {
      await server.close();
    }
  },
  60_000,
);

// ───── 差し戻し 2（R4a・R2a・R2b） ─────

const narrowingOf = (snapshot: { lastNarrowing?(client: string): number }, client: string) =>
  snapshot.lastNarrowing?.(client) ?? 0;

const request = (client: string) => ({
  client,
  requestId: "ab".repeat(32),
  requestHash: "cd".repeat(32),
  jobId: "ef".repeat(32),
});

test.skipIf(!available)(
  "R4a: revoking a whole legacy range is a narrowing (L17): an approval decided before it can no longer be reused",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client } = await connected(server, 2);
      let row = await rowOf(settings, client);
      await approveClient(
        settings,
        client,
        "reauthorize",
        {
          signKinds: [1],
          legacyKindRanges: [{ from: 40_000, to: 50_000 }],
          crypto: [{ method: "nip44_encrypt", peer }],
        },
        generation(row),
        { permissions: required(row.permissionsV2, "v2"), connectionSeq: row.connectionSeq },
      );
      // 範囲の許可で進んでいる要求（共有の承認・確定した応答の再利用の基準になる判断）。
      const identity = request(client);
      const before = await snapshotOf(settings.log);
      const appended = await settings.log.appendDecision(before, {
        kind: "decision",
        ...identity,
        decision: { kind: "allow" },
      });
      expect(appended.result).toBe("appended");
      const decided = await snapshotOf(settings.log);
      expect(decided.currentRequest(client, identity.requestId)?.narrowed).toBe(false);
      expect(sharedEffect(decided, identity, { version: 2 }, settings.api.now()).kind).toBe(
        "allow",
      );
      const narrowingBefore = narrowingOf(decided, client);

      row = await rowOf(settings, client);
      await revokeRange(settings, row, { from: 40_000, to: 50_000 });

      const after = await snapshotOf(settings.log);
      // 狭める位置が進み、前の判断は L17 で失効する（再利用・認可を止める）。
      expect(narrowingOf(after, client)).toBeGreaterThan(narrowingBefore);
      expect(after.currentRequest(client, identity.requestId)?.narrowed).toBe(true);
      expect(sharedEffect(after, identity, { version: 2 }, settings.api.now())).toEqual({
        kind: "deny",
        reason: "permission_changed",
      });
      // 範囲だけが消え、個別の kind と暗号の許可、接続は残る。
      expect(after.permissionsV2?.(client)).toEqual({
        signKinds: [1],
        crypto: [{ method: "nip44_encrypt", peer }],
      });
      expect(await decision(settings, client, sign(45_000))).toBe("ask");
      expect(await decision(settings, client, sign(1))).toBe("allow");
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
  "R2a: a same-effect narrowing after the provisional record (a duplicate OFF from an old list) cancels the ON with conflict",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client } = await connected(server, 2);
      const shown = await rowOf(settings, client);
      // 古い一覧から、すでに無い kind を OFF にする（権限は変わらないが、狭める位置は進む）。
      const racing = beforeStartSession(settings, server, () =>
        revokeScope(settings, client, { signKind: 99 }),
      );
      await expect(setSignKind(racing, shown, 6, true)).rejects.toMatchObject({
        code: "conflict",
      });
      const snapshot = await snapshotOf(settings.log);
      expect([...snapshot.pending.values()].map(({ record }) => record.kind)).not.toContain(
        "approve_session",
      );
      expect(loadPending(settings)).toEqual([]);
      expect(snapshot.permissionsV2?.(client)).toEqual({ signKinds: [1], crypto: [] });
      expect(await decision(settings, client, sign(6))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  60_000,
);

test.skipIf(!available)(
  "R2b: when the confirmation keeps losing the head race, the saved approval stays at the confirm stage and resumes",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client } = await connected(server, 2);
      const shown = await rowOf(settings, client);
      const losing = { ...settings, log: logFailingConfirm(settings.log) };
      await expect(setSignKind(losing, shown, 6, true)).rejects.toMatchObject({
        code: "conflict",
      });
      // 確定も取り消しも書けていない。保留は confirm の段階で、表示の時点の値と一緒に残る。
      const saved = loadPending(settings);
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({
        stage: "confirm",
        shown: { connectionSeq: shown.connectionSeq },
      });
      expect(
        [...(await snapshotOf(settings.log)).pending.values()].map(({ record }) => record.kind),
      ).toContain("approve_session");
      // 再開で同じ照合をして確定する。
      const { resumeApprovals } = await import("./clients.ts");
      await expect(resumeApprovals(settings)).resolves.toBe(1);
      expect(loadPending(settings)).toEqual([]);
      expect((await rowOf(settings, client)).permissionsV2).toEqual({
        signKinds: [1, 6],
        crypto: [],
      });
      expect(await decision(settings, client, sign(6))).toBe("allow");
    } finally {
      await server.close();
    }
  },
  60_000,
);

// ───── 差し戻し 3（N1）: 2 段の縮小の間の、別のタブの取り消しが勝つ ─────

/**
 * 別のタブ: 自分の restrict revoke が確定したあと、承認し直しの仮の記録（approve_session）を書く直前に、
 * 同じアプリへの取り消しを一度だけ割り込ませる（同じアカウントの同じログを、別の設定から追記する）。
 */
function beforeReapproval(
  settings: ClientSettings,
  between: () => Promise<void>,
  seen: number[],
): ClientSettings {
  let pending: (() => Promise<void>) | undefined = between;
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
          // 割り込む時点で、自分の revoke が確定済み（仮の記録が無い）ことを記録しておく。
          seen.push((await snapshotOf(log)).pending.size);
          await run();
        }
        return log.appendDecision(after, entry);
      },
    },
  };
}

test.skipIf(!available)(
  "N1 shared (API 2): another tab's revoke between my revoke and the re-approval wins; nothing it revoked comes back",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client } = await connected(server, 2);
      let row = await rowOf(settings, client);
      await approveClient(
        settings,
        client,
        "reauthorize",
        {
          signKinds: [1, 6],
          legacyKindRanges: [{ from: 40_000, to: 50_000 }],
          crypto: [{ method: "nip44_encrypt", peer }],
        },
        generation(row),
        { permissions: required(row.permissionsV2, "v2"), connectionSeq: row.connectionSeq },
      );
      row = await rowOf(settings, client);
      expect(await decision(settings, client, sign(6))).toBe("allow");
      // この端末は範囲を取り消す（revoke → 残す {1, 6, 暗号} を承認し直す）。その間に、別のタブが kind 6 を取り消す。
      const seen: number[] = [];
      const racing = beforeReapproval(
        settings,
        () => revokeScope(settings, client, { signKind: 6 }),
        seen,
      );
      await expect(revokeRange(racing, row, { from: 40_000, to: 50_000 })).rejects.toBeInstanceOf(
        NarrowedOnly,
      );
      // 割り込みは、自分の revoke の確定のあと・承認し直しの仮の記録の前に入った。
      expect(seen).toEqual([0]);
      // 後から来た取り消しが勝つ: kind 6 は戻らない（承認し直しは書かれず、許可は取り消したまま）。
      const snapshot = await snapshotOf(settings.log);
      expect([...snapshot.pending.values()].map(({ record }) => record.kind)).not.toContain(
        "approve_session",
      );
      expect(loadPending(settings)).toEqual([]);
      expect(await decision(settings, client, sign(6))).toBe("ask");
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
  "N1 legacy (API 1): another tab's revoke between my revoke and the re-approval wins; the kept range does not come back",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const { settings, client } = await connected(server, 1);
      let row = await rowOf(settings, client);
      await approveClient(
        settings,
        client,
        "reauthorize",
        { methods: ["get_public_key", "sign_event"], kinds: [{ from: 1, to: 10 }] },
        generation(row),
        { permissions: required(row.permissions, "permissions"), connectionSeq: row.connectionSeq },
      );
      row = await rowOf(settings, client);
      expect(await decision(settings, client, sign(4))).toBe("allow");
      // この端末は kind 3 を OFF（revoke → 1-2・4-10 を承認し直す）。その間に、別のタブがこのアプリの許可を取り消す。
      const seen: number[] = [];
      const racing = beforeReapproval(
        settings,
        () => restrictClient(settings, client, "revoke", generation(row)),
        seen,
      );
      await expect(setSignKind(racing, row, 3, false)).rejects.toBeInstanceOf(NarrowedOnly);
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
