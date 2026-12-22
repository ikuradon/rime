/* oxlint-disable eslint/max-lines-per-function, eslint/max-lines, import/max-dependencies -- each case walks a real server through display, save and decision */
import type { JobOutcome } from "@rime/api-types";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { ApiClient, opId } from "../api/index.ts";
import { decide, type Nip46Request } from "../policy/index.ts";
import { sharedEffect } from "../signer/shared-ledger.ts";
import { sharedProposal } from "../signer/shared-proposal.ts";
import { expandTemplate } from "../signer/templates.ts";
import { openPermissionLog } from "../sync/index.ts";
import { decision as logDecision } from "../sync/integration-support.ts";
import { append, snapshotOf } from "./client-settings.ts";
import {
  narrowTo,
  revokeRange,
  revokeScope,
  setDecryptAll,
  setSignKind,
} from "./client-permissions.ts";
import { kindSwitches, largeRanges } from "./client-view.ts";
import {
  approveClient,
  listClients,
  loadPending,
  restrictClient,
  type ClientSettings,
} from "./clients.ts";
import { connected } from "./clients-logout-test-support.ts";
import { describeError } from "./messages.ts";
import { lockFree, logFailingConfirm, shownAt } from "./session-support.ts";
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
    settings.api.protocol,
    settings.api.signer,
    async (input, options) => {
      const path = new URL(requestUrl(input)).pathname;
      const run = path === "/v1/sessions" && options?.method === "POST" ? pending : undefined;
      pending = undefined;
      await run?.();
      return server.forward(input, options);
    },
    server.address,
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
    ? sharedProposal(snapshot, client, request, {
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
          shownAt(settings, generation(row)),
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
        shownAt(settings, generation(row)),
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
        shownAt(settings, generation(row)),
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
      // B は同じ保存を見る、別のロックの範囲の読み手（同じブラウザのタブなら、A のロックの解放を待つ）。
      const tabA = beforeStartSession(settings, server, () =>
        setSignKind(lockFree(settings), shown, 7, true),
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
  "shared (API 2): DM reading survives the other permission changes, and only its own revocation or a full one ends it",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const { settings, client } = await connected(server, 2);
      let row = await rowOf(settings, client);
      const range = { from: 100, to: 400 };
      await approveClient(
        settings,
        client,
        "reauthorize",
        { signKinds: [], crypto: [], legacyKindRanges: [range] },
        shownAt(settings, generation(row)),
      );
      await setDecryptAll(settings, await rowOf(settings, client), true);
      // 範囲を取り消すと、残る許可は DM の読み取りだけ。「何も残らない」とは扱わない。
      expect(await revokeRange(settings, await rowOf(settings, client), range)).toBe("reapproved");
      row = await rowOf(settings, client);
      expect(row.permissionsV2).toEqual({ signKinds: [], crypto: [], decryptAll: true });
      await setSignKind(settings, row, 7, true);
      row = await rowOf(settings, client);
      expect(row.permissionsV2).toEqual({ signKinds: [7], crypto: [], decryptAll: true });
      // 取り消しの前の一覧からの ON は、別のタブの取り消しを戻さない。
      await setDecryptAll(settings, row, false);
      await expect(setSignKind(settings, row, 1, true)).rejects.toMatchObject({ code: "conflict" });
      row = await rowOf(settings, client);
      expect(row.permissionsV2).toEqual({ signKinds: [7], crypto: [] });
      await setDecryptAll(settings, row, true);
      await restrictClient(settings, client, "revoke", generation(await rowOf(settings, client)));
      expect((await rowOf(settings, client)).permissionsV2).toEqual({
        signKinds: [],
        crypto: [],
      });
    } finally {
      await server.close();
    }
  },
  60_000,
);

const narrowingOf = (snapshot: { lastNarrowing?(client: string): number }, client: string) =>
  snapshot.lastNarrowing?.(client) ?? 0;

const request = (client: string) => ({
  client,
  requestId: "ab".repeat(32),
  requestHash: "cd".repeat(32),
  jobId: "ef".repeat(32),
});

test.skipIf(!available)(
  "shared (API 2): kinds carried in legacy ranges are listed and switched off one by one (a one-step narrowing, L17); a large range is summarised",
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
        shownAt(settings, generation(row)),
        { permissions: required(row.permissionsV2, "v2"), connectionSeq: row.connectionSeq },
      );
      row = await rowOf(settings, client);
      expect(await decision(settings, client, sign(19))).toBe("allow");
      expect(await decision(settings, client, sign(45_000))).toBe("allow");
      // kind 19 の範囲で進んでいる要求の判断（L17 の基準）。
      const identity = request(client);
      const appended = await settings.log.appendDecision(await snapshotOf(settings.log), {
        kind: "decision",
        ...identity,
        decision: { kind: "allow" },
      });
      expect(appended.result).toBe("appended");
      const before = narrowingOf(await snapshotOf(settings.log), client);
      // 一覧のスイッチ（画面と同じ組み立て）から kind 19 を切る（revoke_scope の 1 段）。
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
      // 1 段の取り消しは狭める位置を進め、前の判断は L17 で失効する。
      const after = await snapshotOf(settings.log);
      expect(narrowingOf(after, client)).toBeGreaterThan(before);
      expect(after.currentRequest(client, identity.requestId)?.narrowed).toBe(true);
      expect(sharedEffect(after, identity, { version: 2 }, settings.api.now())).toEqual({
        kind: "deny",
        reason: "permission_changed",
      });
      // 大きな範囲は一つずつには展開しない（要約。まとめての取り消しは client-narrowing の試験）。範囲はそのまま。
      expect(largeRanges(row).map(({ from, to }) => [from, to])).toEqual([[40_000, 50_000]]);
      expect(await decision(settings, client, sign(45_000))).toBe("allow");
    } finally {
      await server.close();
    }
  },
  60_000,
);

// ───── 差し戻し 2（R2a・R2b） ─────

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
      // PR-3: 仮記録を書いた単段の操作は、手元の写しと保存の状況を画面に渡す（保存にあるので、一覧の更新で続く）。
      const failure = await setSignKind(losing, shown, 6, true).catch((error: unknown) => error);
      expect(failure).toMatchObject({ reason: { code: "conflict" }, state: "paused", saved: true });
      // 確定も取り消しも書けていない。保留は confirm の段階で、表示の時点の値と一緒に残る。
      const saved = loadPending(settings);
      expect(saved).toHaveLength(1);
      expect(failure).toMatchObject({ op: { operationId: saved[0]?.operationId } });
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

/**
 * 相手を決めて「今後自動」にした許可を持つアプリ（決定・履歴・確定を、確認ページの後と同じ順に書く）。job の結果だけを
 * 試験の fetch で答える（shared-rotation.integration.spec.ts と同じ）。
 */
async function grantPeers(
  server: DeviceServer,
  { account, settings, client }: Awaited<ReturnType<typeof connected>>,
  method: "nip44_decrypt" | "nip44_encrypt",
  count: number,
): Promise<string[]> {
  const peers = Array.from({ length: count }, (_, index) =>
    (index + 1).toString(16).padStart(64, "0"),
  );
  const grants = [0, 20, 40]
    .map((from) => peers.slice(from, from + 20))
    .filter((group) => group.length > 0)
    .map((group) =>
      logDecision(client, opId(), {
        kind: "grant",
        permissionsV2: { signKinds: [], crypto: group.map((key) => ({ method, peer: key })) },
      }),
    );
  const outcomes: JobOutcome[] = grants.map(({ jobId }) => ({
    job_id: jobId,
    state: "completed",
    response_fence: 6,
    response_event_id: jobId,
    session_applied: false,
  }));
  const fetcher: typeof fetch = (input, init) => {
    const outcome = outcomes.find(({ job_id: job }) =>
      requestUrl(input).endsWith(`/jobs/${job}/outcome`),
    );
    return outcome === undefined
      ? server.forward(input, init)
      : Promise.resolve(Response.json(outcome));
  };
  const log = openPermissionLog({
    wasm: account.rt.wasm,
    api: new ApiClient(server.publicOrigin, 2, account.key, fetcher, server.publicOrigin),
    db: account.rt.db,
    key: account.key,
    accountId: account.accountId,
    anchor: account.identity.anchor,
    signerKey: account.identity.signer.groupKey,
  });
  for (const grant of grants) {
    // oxlint-disable eslint/no-await-in-loop -- 記録は一つずつ、順に足す
    await append({ ...settings, log }, grant);
    const history = await log.appendApproval?.(await snapshotOf(log), {
      kind: "job_history",
      jobId: grant.jobId,
      executionFence: 6,
      responseEventId: grant.jobId,
      jobDeadline: settings.api.now() + 300,
      client,
      display: { appName: "app", method, peer: grant.jobId, recipient: "other" },
      mode: "manual",
      result: "ok",
    });
    expect(history?.result).toBe("appended");
    await append({ ...settings, log }, { kind: "confirm", jobId: grant.jobId });
    // oxlint-enable eslint/no-await-in-loop
  }
  return peers;
}

const decryptFrom = (key: string): Nip46Request => ({
  id: "dec",
  method: "nip44_decrypt",
  peer: key,
  ciphertext: "x",
});

test.skipIf(!available)(
  "t508 (API 2): an app with 60 decrypt grants can be given DM reading, and turning it off asks again for each of those peers",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const app = await connected(server, 2);
      const { settings, client } = app;
      const peers = await grantPeers(server, app, "nip44_decrypt", 60);
      const [kept] = await grantPeers(server, app, "nip44_encrypt", 1);
      const known = required(peers[41], "peer");
      let row = await rowOf(settings, client);
      expect(row.permissionsV2?.crypto).toHaveLength(61);
      expect(await decision(settings, client, decryptFrom(known))).toBe("allow");

      await setDecryptAll(settings, row, true);
      row = await rowOf(settings, client);
      const encryption = [{ method: "nip44_encrypt", peer: kept }];
      expect(row.permissionsV2).toEqual({ signKinds: [1], crypto: encryption, decryptAll: true });
      expect(await decision(settings, client, decryptFrom(known))).toBe("allow");
      expect(await decision(settings, client, decryptFrom("ab".repeat(32)))).toBe("allow");

      await setDecryptAll(settings, row, false);
      expect((await rowOf(settings, client)).permissionsV2).toEqual({
        signKinds: [1],
        crypto: encryption,
      });
      expect(await decision(settings, client, decryptFrom(known))).toBe("ask");
    } finally {
      await server.close();
    }
  },
  90_000,
);

test.skipIf(!available)(
  "t508 (API 2): too many encryption grants for one record stop the change with the reason, and nothing is written",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const app = await connected(server, 2);
      const { settings, client } = app;
      await grantPeers(server, app, "nip44_encrypt", 60);
      const row = await rowOf(settings, client);
      const kept = required(row.permissionsV2, "v2 permissions").crypto;
      const { head } = await snapshotOf(settings.log);
      // 一つのスイッチと、2 段の縮小（1 段目の取り消しも書かない）。
      for (const change of [
        () => setDecryptAll(settings, row, true),
        () => setSignKind(settings, row, 7, true),
        () => narrowTo(settings, row, { signKinds: [], crypto: kept }),
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- 同じ行への操作は一つずつ
        const failure = await change().catch((error: unknown) => error);
        expect(describeError(failure)).toContain("いらないものをいくつか取り消してから");
      }
      expect((await snapshotOf(settings.log)).head).toEqual(head);
      expect((await rowOf(settings, client)).permissionsV2).toEqual(row.permissionsV2);
      expect(loadPending(settings)).toEqual([]);
    } finally {
      await server.close();
    }
  },
  90_000,
);
