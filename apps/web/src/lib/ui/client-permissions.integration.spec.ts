/* oxlint-disable eslint/max-lines-per-function -- each case walks a real server through display, save and decision */
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { available, launchDeviceServer } from "../account/integration-support.ts";
import { decide, type Nip46Request } from "../policy/index.ts";
import { sharedProposal } from "../signer/shared-proposal.ts";
import { expandTemplate } from "../signer/templates.ts";
import { snapshotOf } from "./client-settings.ts";
import { revokeScope, setSignKind } from "./client-permissions.ts";
import { approveClient, listClients, restrictClient, type ClientSettings } from "./clients.ts";
import { connected } from "./clients-logout-test-support.ts";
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
        row.permissionsV2,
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
        row.permissions,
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
