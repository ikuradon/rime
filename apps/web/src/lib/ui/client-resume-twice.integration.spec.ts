/* oxlint-disable eslint/max-lines-per-function, import/max-dependencies -- each case walks a real server through one fixed scenario */
// oxlint-disable vitest/no-conditional-in-test -- fault injection selects the dropped request and the reported operation
// 4.4 の 12b（docs/ui-s6-plan.md 2.3 の (A)、UI-S6b）: 同じ保存済みの operationId を、二つのページで同時に再開する。
// 本物の流れ（`resumeApprovals`、R5 の Web Lock）と、今の結合試験と同じ偽のサーバ・権限ログ。二つのページは、同じ鍵・
// 同じログ・同じ保存（localStorage の作り物）と、同じ Web Lock を使う「文書」。
// 確かめること: その ID の承認と確定の記録は、ログにそれぞれ一つ。両方のページの結果（再開の報告）が、その ID と
// ログの結果（検証済みのスナップショットの許可）に合う。
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { ApiClient } from "../api/index.ts";
import type { LogDecision, PermissionLog } from "../sync/index.ts";
import { loadPending } from "./client-pending.ts";
import { revokeRange, setSignKind } from "./client-permissions.ts";
import { sameDecision, snapshotOf } from "./client-settings.ts";
import {
  approveClient,
  listClients,
  resumeApprovals,
  type ClientRow,
  type ClientSettings,
} from "./clients.ts";
import { connected } from "./clients-logout-test-support.ts";
import { required, stubStorage } from "./flow-support.ts";
import { shownAt } from "./session-support.ts";

beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

const TIMEOUT = 120_000;
const peer = "12".repeat(32);
const wide = {
  signKinds: [1, 6],
  legacyKindRanges: [{ from: 40_000, to: 50_000 }],
  crypto: [{ method: "nip44_encrypt" as const, peer }],
};

interface Append {
  kind: string;
  operationId: string | undefined;
  result: string;
}

/** 一つの「ページ」: 同じ設定で、開始の要求を落とすかを選べ、追記を記録する。 */
function page(settings: ClientSettings, server: DeviceServer, dropStarts: boolean) {
  const appends: Append[] = [];
  const api = new ApiClient(
    settings.api.origin,
    settings.api.protocol,
    settings.api.signer,
    (input, options) => {
      const path = new URL(requestUrl(input)).pathname;
      if (dropStarts && path === "/v1/sessions" && options?.method === "POST")
        return Promise.reject(new Error("dropped start"));
      return server.forward(input, options);
    },
    server.address,
  );
  const { log } = settings;
  const observed: PermissionLog = {
    ...log,
    catchUp: log.catchUp.bind(log),
    issueBunkerSecret: log.issueBunkerSecret.bind(log),
    rotateEpoch: log.rotateEpoch.bind(log),
    async appendDecision(after, decision: LogDecision) {
      const reply = await log.appendDecision(after, decision);
      appends.push({
        kind: decision.kind,
        operationId: "operationId" in decision ? decision.operationId : undefined,
        result:
          reply.result === "tag_taken"
            ? sameDecision(reply.collision, decision)
              ? "tag_taken:same"
              : "tag_taken:other"
            : reply.result,
      });
      return reply;
    },
  };
  return { settings: { ...settings, api, log: observed }, appends };
}

async function rowOf(settings: ClientSettings, client: string): Promise<ClientRow> {
  return required(
    (await listClients(settings)).find((row) => row.client === client),
    "client row",
  );
}

async function wideShared(server: DeviceServer) {
  const { settings, client } = await connected(server, 2);
  const row = await rowOf(settings, client);
  await approveClient(
    settings,
    client,
    "reauthorize",
    wide,
    shownAt(settings, row.session?.generation ?? 0),
    { permissions: required(row.permissionsV2, "shown"), connectionSeq: row.connectionSeq },
  );
  return { settings, client };
}

test.skipIf(!available)(
  "12b: the same saved operationId resumed by two pages at the same time is recorded once, and both pages agree with the log",
  async () => {
    if (!available) return;
    const cases: [
      string,
      (settings: ClientSettings, row: ClientRow) => Promise<unknown>,
      number[],
    ][] = [
      ["kind on (single step)", (c, row) => setSignKind(c, row, 7, true), [1, 6, 7]],
      [
        "revoke range (two-step re-approval)",
        (c, row) => revokeRange(c, row, { from: 40_000, to: 50_000 }),
        [1, 6],
      ],
    ];
    /* oxlint-disable eslint/no-await-in-loop -- one server per case, in order */
    for (const [name, work, kinds] of cases) {
      const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
      try {
        stubStorage();
        const { settings, client } = await wideShared(server);
        // 開始の要求を届かせず、写しを保存に残す（この操作の operationId）。
        const first = page(settings, server, true);
        await work(first.settings, await rowOf(settings, client)).catch(() => {});
        const [saved] = loadPending(settings);
        const id = required(saved, `${name}: saved copy`).operationId;
        // 二つのページが、同じ保存を同時に再開する（R5 の Web Lock が直列にする）。
        const pages = [page(settings, server, false), page(settings, server, false)];
        const reports: string[][] = [[], []];
        const results = await Promise.all(
          pages.map((doc, index) =>
            resumeApprovals(doc.settings, (op, failure) => {
              if (op.operationId === id)
                reports[index]?.push(
                  failure === undefined
                    ? "ok"
                    : failure instanceof Error
                      ? failure.name
                      : "unknown",
                );
            }).then(
              () => "ok",
              (cause: unknown) => (cause instanceof Error ? cause.name : "unknown"),
            ),
          ),
        );
        const all = [...first.appends, ...pages.flatMap((doc) => doc.appends)].filter(
          (entry) => entry.operationId === id,
        );
        const recorded = (kind: string) =>
          all.filter(
            (entry) =>
              entry.kind === kind &&
              (entry.result === "appended" || entry.result === "tag_taken:same"),
          ).length;
        // その ID の承認と確定の記録は、ログにそれぞれ一つ（同じ記録を二度書かない）。
        expect(recorded("approve_session")).toBe(1);
        expect(recorded("confirm_session")).toBe(1);
        // 両方のページの結果は、その ID の確定と合う（どちらも失敗を報告しない。報告したページは ok）。
        expect(results).toEqual(["ok", "ok"]);
        expect(reports.flat().length).toBeGreaterThan(0);
        expect(new Set(reports.flat())).toEqual(new Set(["ok"]));
        expect(loadPending(settings)).toEqual([]);
        // ログの結果（検証済みのスナップショット）も、その承認が効いた許可。
        const snapshot = await snapshotOf(settings.log);
        expect(snapshot.permissionsV2?.(client)?.signKinds.toSorted()).toEqual(kinds);
      } finally {
        await server.close();
      }
    }
    /* oxlint-enable eslint/no-await-in-loop */
  },
  TIMEOUT * 2,
);
