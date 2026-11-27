import type { DeviceInfo, DeviceList } from "@rime/api-types";
import { expect, test } from "vite-plus/test";
import { kitGraceMessage, knownShareLoad, MAX_KNOWN_SHARES } from "./devices.ts";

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

const list = (count: number): DeviceList => ({
  account_id: "aa".repeat(32),
  user_key: "bb".repeat(32),
  signer_key: "cc".repeat(32),
  devices: [
    {
      ...kit("active", 0),
      kind: "browser",
      pairs: Array.from({ length: count }, (_, index) => ({
        pair_id: String(index).padStart(64, "0"),
        purpose: "user" as const,
        state: "active" as const,
        device_share: `share-${index}`,
      })),
    },
  ],
});

test("warns before and at the known-share limit", () => {
  expect(knownShareLoad(list(10))).toMatchObject({ near: false, full: false });
  expect(knownShareLoad(list(Math.ceil(MAX_KNOWN_SHARES * 0.9)))).toMatchObject({ near: true });
  expect(knownShareLoad(list(MAX_KNOWN_SHARES))).toMatchObject({ full: true });
});
