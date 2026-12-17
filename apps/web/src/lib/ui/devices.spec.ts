import type { DeviceInfo, DeviceList } from "@rime/api-types";
import { expect, test } from "vite-plus/test";
import { kitGraceEnded, kitGraceMessage, knownShareLoad, MAX_KNOWN_SHARES } from "./devices.ts";

const kit = (state: DeviceInfo["state"], at: number): DeviceInfo => ({
  device_key: "11".repeat(32),
  name: "kit",
  kind: "recovery_kit",
  state,
  created_at: 0,
  revocation_at: at,
  pairs: [],
});

test("the grace message names the days left and tells the user to cancel", () => {
  const now = 1_000_000;
  expect(kitGraceMessage(kit("revocation_pending", now + 3 * 86_400), now)).toBe(
    "キットの失効が 3 日後 に効きます。心当たりがなければ取り消してください",
  );
  expect(kitGraceMessage(kit("revocation_pending", now + 3600), now)).toContain("あと 1 時間");
  expect(kitGraceMessage(kit("active", now), now)).toBeUndefined();
});

test("the grace message says nothing while the server time is unknown", () => {
  const pending = kit("revocation_pending", 1_000_000 + 3 * 86_400);
  expect(kitGraceMessage(pending, 0)).toBeUndefined();
  expect(kitGraceMessage(pending, -1)).toBeUndefined();
  expect(kitGraceMessage(pending, Number.NaN)).toBeUndefined();
  expect(kitGraceMessage(pending, Number.POSITIVE_INFINITY)).toBeUndefined();
});

test("the grace message gives days and hours once the server time is known", () => {
  const now = 1_000_000;
  expect(kitGraceMessage(kit("revocation_pending", now + 3 * 86_400), now)).toContain("3 日後");
  expect(kitGraceMessage(kit("revocation_pending", now + 5 * 3600), now)).toContain("あと 5 時間");
  expect(kitGraceMessage(kit("revocation_pending", now + 1), now)).toContain("あと 1 時間");
});

test("an unknown server time does not claim that the grace has ended", () => {
  expect(kitGraceEnded(kit("revocation_pending", 1_000_000), 0)).toBe(false);
  expect(kitGraceEnded(kit("revocation_pending", 0), 0)).toBe(false);
});

const pairsOf = (count: number, purpose: "user" | "signer") =>
  Array.from({ length: count }, (_, index) => ({
    pair_id: `${purpose}${index}`.padStart(64, "0"),
    purpose,
    state: "active" as const,
    device_share: `${purpose}-share-${index}`,
  }));

const listOf = (pairs: ReturnType<typeof pairsOf>): DeviceList => ({
  account_id: "aa".repeat(32),
  user_key: "bb".repeat(32),
  signer_key: "cc".repeat(32),
  devices: [{ ...kit("active", 0), kind: "browser", pairs }],
});

test("warns before and at the known-share limit", () => {
  expect(knownShareLoad(listOf(pairsOf(10, "user")))).toMatchObject({ near: false, full: false });
  expect(knownShareLoad(listOf(pairsOf(Math.ceil(MAX_KNOWN_SHARES * 0.9), "user")))).toMatchObject({
    near: true,
  });
  expect(knownShareLoad(listOf(pairsOf(MAX_KNOWN_SHARES, "signer")))).toMatchObject({ full: true });
});

test("A and B are counted separately: 512 each is far from the limit", () => {
  const both = [...pairsOf(512, "user"), ...pairsOf(512, "signer")];
  expect(knownShareLoad(listOf(both))).toMatchObject({ count: 512, near: false, full: false });
});

test("a kit whose grace has ended is not shown as still revocable", () => {
  const now = 1_000_000;
  expect(kitGraceEnded(kit("revocation_pending", now), now)).toBe(true);
  expect(kitGraceMessage(kit("revocation_pending", now), now)).toBeUndefined();
  expect(kitGraceEnded(kit("revocation_pending", now + 1), now)).toBe(false);
});
