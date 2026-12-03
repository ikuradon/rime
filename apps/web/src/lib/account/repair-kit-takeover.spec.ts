// oxlint-disable typescript/no-unsafe-type-assertion, typescript/no-unsafe-assignment, typescript/no-unsafe-member-access -- The kit is built around a fake transport and fake Wasm members; JSON fixtures stand in for the typed wire values.
// F9 R-b 追補 4 直し 1（t391 の P2）: 交代の応答（同じ要求の再送では保存済みの応答）からは、今の占有も保留も言わない。
// 今の回は、確定の後に同じサーバから受け取った時刻とその後の照会（#167 と同じ根拠）で確かめる。結果が分からない
// 交代の再送は、送る前の規則の確認の失敗で止めない（規則が違えばサーバが拒否する）。
import { readFileSync } from "node:fs";
import { currentSyncRules } from "@rime/api-types";
import { expect, test, vi } from "vite-plus/test";
import { ApiFailure } from "../api/index.ts";
import { RepairRoundAbsent } from "../sync/repair-control.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import { RepairKit } from "./repair-kit.ts";

type Reply = {
  kit: string;
  round: {
    account_id: string;
    repair_id: string;
    generation: number;
    expires_at: number;
    range: { previous: unknown; failed: unknown; head: unknown };
  };
};

const reply = JSON.parse(
  readFileSync(
    new URL(
      "../../../../../packages/api-types/fixtures/LogRepairReply.begun.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as Reply;

/** 偽の通信と Wasm で、このキット（応答の `kit`）を作る。範囲の S と D は空（このキットは T の外）。 */
function kitWith(answers: unknown[], serverTime: number, rules = currentSyncRules().rules_id) {
  const range = reply.round.range;
  const request = vi.fn<
    (method: string, target: string, body: Record<string, unknown>) => Promise<unknown>
  >(() => Promise.resolve(answers.shift()));
  const server = vi.fn<() => Promise<{ rules_id: string; server_time: number }>>(() =>
    Promise.resolve({ rules_id: rules, server_time: serverTime }),
  );
  const kit = Reflect.construct(RepairKit, [
    {
      TrustAnchor: { fromBytes: () => ({ free() {} }) },
      checkRepairRange: () => ({ authors: [], descendants: [], free() {} }),
    },
    tab(freshFactory()),
    { server, request, now: () => serverTime, origin: "https://server.example" },
    { accountId: reply.round.account_id, key: { publicKey: reply.kit } },
    reply.kit,
    {
      previous: { head: range.previous, anchor: new Uint8Array() },
      failed: range.failed,
      head: range.head,
      entries: [],
    },
  ]) as RepairKit;
  return { kit, request, server };
}

const takeoverOf = () => ({
  replace: {
    ...reply.round,
    repair_id: "ab".repeat(32),
    generation: reply.round.generation - 1,
  } as never,
  repairId: reply.round.repair_id,
  operation: "ac".repeat(32),
});

test("a saved takeover reply past its deadline is not read as a hold: the current round comes from a fresh inquiry", async () => {
  // 交代の応答は期限の後に届いた保存済みのもの。その後の照会では回が無い（期限で閉じた）。
  const { kit, request, server } = kitWith(
    [reply, { result: "available", generation: reply.round.generation + 1 }],
    reply.round.expires_at + 1,
  );
  await expect(kit.takeover(takeoverOf())).resolves.toBeUndefined();
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]?.[2]).toHaveProperty("replace");
  // 今の回は、新しい server_time とその後の照会（世代 0。新しい回は始めない）で確かめる。
  await expect(kit.current()).rejects.toBeInstanceOf(RepairRoundAbsent);
  expect(server).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1]?.[2]).toMatchObject({ action: "begin", generation: 0 });
  expect(request.mock.calls[1]?.[2]).not.toHaveProperty("replace");
});

test("the takeover's own ordinary round is accepted from the fresh inquiry before its deadline", async () => {
  const { kit } = kitWith([reply, reply], reply.round.expires_at - 600);
  await kit.takeover(takeoverOf());
  await expect(kit.current()).resolves.toMatchObject({ kind: "own", round: reply.round });
});

test("a resend of an unknown takeover is not stopped by the rules check before sending", async () => {
  // 送る前の規則の確認（GET /v1/server）が別の規則を返しても、同じ交代の本文と op_id は送る。
  const { kit, request, server } = kitWith([reply], reply.round.expires_at - 600, "ff".repeat(32));
  const request0 = takeoverOf();
  await expect(kit.takeover(request0)).resolves.toBeUndefined();
  expect(server).not.toHaveBeenCalled();
  expect(request.mock.calls[0]?.[2]).toMatchObject({
    op_id: request0.operation,
    repair_id: request0.repairId,
  });
});

test("an HTTP 409 to the inquiry after a takeover is not taken as an absent round (t391 recheck)", async () => {
  const { kit, request } = kitWith([reply], reply.round.expires_at - 600);
  await kit.takeover(takeoverOf());
  request.mockRejectedValueOnce(new ApiFailure("conflict", 409));
  const cause: unknown = await kit.current().catch((error: unknown) => error);
  expect(cause).toMatchObject({ code: "conflict", status: 409 });
  expect(cause).not.toBeInstanceOf(RepairRoundAbsent);
});
