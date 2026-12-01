// oxlint-disable typescript/no-unsafe-type-assertion, typescript/no-base-to-string, vitest/no-conditional-in-test, vitest/require-to-throw-message -- Shared JSON fixtures stand in for the typed wire values; the fake transport answers by call order.
// F9 の制御の本文と応答（docs/i6-log-repair.md の手順 3）。失効の対象は件数と digest だけを送り、
// 応答は形を確かめてから使う。
import { readFileSync } from "node:fs";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { expect, it } from "vite-plus/test";
import { isLogRepairReply, RepairControl, targetCommitment } from "./repair-control.ts";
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
