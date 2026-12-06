// oxlint-disable typescript/no-unsafe-type-assertion, typescript/no-base-to-string, vitest/no-conditional-in-test, vitest/require-to-throw-message -- Shared JSON fixtures stand in for the typed wire values; the fake transport answers by call order.
// F9 の制御の本文と応答（docs/i6-log-repair.md の手順 3）。失効の対象は件数と digest だけを送り、
// 応答は形を確かめてから使う。
import { readFileSync } from "node:fs";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { expect, it } from "vite-plus/test";
import {
  isLogRepairReply,
  RepairControl,
  RepairRoundAbsent,
  RepairTakeoverDeclined,
  targetCommitment,
} from "./repair-control.ts";
import type { ApiClient } from "../api/index.ts";

const fixtures = new URL("../../../../../packages/api-types/fixtures/", import.meta.url);
const read = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`${name}.json`, fixtures), "utf8"));

it("commits to the sorted unique keys with the core's domain and big-endian count", () => {
  const a = "0a".repeat(32);
  const b = "0b".repeat(32);
  const expected = sha256
    .create()
    .update(new TextEncoder().encode("rime/sync/v1/repair-targets"))
    .update(Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 2))
    .update(hexToBytes(a))
    .update(hexToBytes(b))
    .digest();
  expect(targetCommitment([b, a, b])).toEqual({ count: 2, digest: bytesToHex(expected) });
  expect(targetCommitment([])).toEqual({
    count: 0,
    digest: bytesToHex(
      sha256
        .create()
        .update(new TextEncoder().encode("rime/sync/v1/repair-targets"))
        .update(new Uint8Array(8))
        .digest(),
    ),
  });
  expect(() => targetCommitment(["xyz"])).toThrow();
});

it.each(["available", "begun", "revoked", "cancelled"])("accepts the %s reply fixture", (name) => {
  expect(isLogRepairReply(read(`LogRepairReply.${name}`))).toBe(true);
});

it("rejects replies with a missing round or a malformed registration", () => {
  const begun = read("LogRepairReply.begun") as Record<string, unknown>;
  expect(isLogRepairReply({ ...begun, round: undefined })).toBe(false);
  expect(isLogRepairReply({ ...begun, registrations: [{ purpose: "user" }] })).toBe(false);
  expect(isLogRepairReply({ result: "revoked" })).toBe(false);
});

it("retries begin once with the generation the server offers, under a new operation", async () => {
  const begun = read("LogRepairReply.begun");
  const sent: Record<string, unknown>[] = [];
  const api = {
    request: (_method: string, _target: string, body: Record<string, unknown>) => {
      sent.push(body);
      return Promise.resolve(sent.length === 1 ? { result: "available", generation: 4 } : begun);
    },
  } as unknown as ApiClient;
  const range = (begun as { round: { range: unknown } }).round.range;
  await expect(new RepairControl(api).begin("44".repeat(32), range as never)).resolves.toEqual(
    begun,
  );
  expect(sent.map((body) => body["generation"])).toEqual([1, 4]);
  expect(sent[0]?.["op_id"]).not.toBe(sent[1]?.["op_id"]);
});

it("sends a takeover as one begin with replace, the next generation and the caller's fixed ids", async () => {
  const begun = read("LogRepairReply.begun") as { round: Record<string, unknown> };
  const replace = { ...(begun.round as object), generation: 3 } as never;
  const repairId = begun.round["repair_id"] as string;
  const sent: Record<string, unknown>[] = [];
  const api = {
    request: (_method: string, _target: string, body: Record<string, unknown>) => {
      sent.push(body);
      return Promise.resolve(begun);
    },
  } as unknown as ApiClient;
  const range = begun.round["range"] as never;
  const control = new RepairControl(api);
  await expect(
    control.takeover("44".repeat(32), range, replace, repairId, "0e".repeat(32)),
  ).resolves.toEqual(begun);
  // 結果が不明な交代の再送は、同じ本文と op_id。
  await control.takeover("44".repeat(32), range, replace, repairId, "0e".repeat(32));
  expect(sent).toEqual([
    {
      action: "begin",
      op_id: "0e".repeat(32),
      account_id: "44".repeat(32),
      repair_id: repairId,
      generation: 4,
      range,
      replace,
    },
    sent[0],
  ]);
});

it("does not retry a takeover under another generation and reports a readable non-takeover reply", async () => {
  const begun = read("LogRepairReply.begun") as { round: Record<string, unknown> };
  const replies: unknown[] = [
    { result: "available", generation: 9 },
    begun,
    { result: "revoked", member_version: 3 },
  ];
  const sent: unknown[] = [];
  const api = {
    request: (_method: string, _target: string, body: unknown) => {
      sent.push(body);
      return Promise.resolve(replies.shift());
    },
  } as unknown as ApiClient;
  const control = new RepairControl(api);
  const range = begun.round["range"] as never;
  const replace = begun.round as never;
  await expect(
    control.takeover("44".repeat(32), range, replace, "0f".repeat(32), "0e".repeat(32)),
  ).rejects.toBeInstanceOf(RepairTakeoverDeclined);
  // 応答の回が送った新しい回でなければ、交代しなかったとサーバが答えた。
  await expect(
    control.takeover("44".repeat(32), range, replace, "0f".repeat(32), "0e".repeat(32)),
  ).rejects.toBeInstanceOf(RepairTakeoverDeclined);
  await expect(
    control.takeover("44".repeat(32), range, replace, "0f".repeat(32), "0e".repeat(32)),
  ).rejects.toThrow("invalid_response");
  expect(sent).toHaveLength(3);
});

it("tells an absent round (available) apart from replies that do not fit the inquiry", async () => {
  const replies: unknown[] = [
    { result: "available", generation: 2 },
    { result: "revoked", member_version: 3 },
  ];
  const api = {
    request: () => Promise.resolve(replies.shift()),
  } as unknown as ApiClient;
  const range = (read("LogRepairReply.begun") as { round: { range: never } }).round.range;
  const control = new RepairControl(api);
  await expect(control.discover("44".repeat(32), range)).rejects.toBeInstanceOf(RepairRoundAbsent);
  const other: unknown = await control.discover("44".repeat(32), range).catch((e: unknown) => e);
  expect(other).toMatchObject({ code: "conflict" });
  expect(other).not.toBeInstanceOf(RepairRoundAbsent);
});

it("keeps the same revoke body for a resend", () => {
  const control = new RepairControl({} as ApiClient);
  const round = (read("LogRepairControl.revoke") as { round: never }).round;
  const body = control.revokeBody(round, 4, ["0a".repeat(32)], [], "01".repeat(32));
  expect(body).toEqual({
    action: "revoke",
    op_id: "01".repeat(32),
    round,
    member_version: 4,
    authors: targetCommitment(["0a".repeat(32)]),
    descendants: targetCommitment([]),
  });
});
