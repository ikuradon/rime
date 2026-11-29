import { expect, test } from "vite-plus/test";
import { sharedProposal } from "../signer/shared-proposal.ts";
import type { PermissionSnapshot } from "../sync/index.ts";
import type { PermissionsV2 } from "../sync/types.ts";
import { kindSwitches, largeRanges, lastUsedText } from "./client-view.ts";
import type { ClientRow } from "./clients.ts";

const client = "ab".repeat(32);
const base: ClientRow = {
  client,
  connected: true,
  blocked: false,
  permissions: { methods: [], kinds: [] },
  session: undefined,
  connectionSeq: 1,
  logoutPending: false,
};
const v2 = (permissionsV2: PermissionsV2): ClientRow => ({ ...base, permissionsV2 });

/** 版 2 の判断（shared-proposal）で、この許可のとき kind が確認なしで許されるか。 */
function autoSigned(permissions: PermissionsV2, kind: number): boolean {
  const snapshot: PermissionSnapshot = {
    head: { seq: 1, hash: "00".repeat(32) },
    anchor: new Uint8Array(),
    clients: new Map([
      [client, { connected: true, blocked: false, permissions: { methods: [], kinds: [] } }],
    ]),
    permissionsV2: () => permissions,
    pending: new Map(),
    secrets: new Set(),
    currentRequest: () => {},
  };
  const request = {
    id: "r",
    method: "sign_event" as const,
    event: { kind, created_at: 1, tags: [], content: "", pubkey: "ee".repeat(32) },
  };
  return (
    sharedProposal(snapshot, client, "cc".repeat(32), request, {
      now: 1,
      userKey: "ee".repeat(32),
      relays: [],
    }).kind === "allow"
  );
}

test("every switch that is ON is a kind the shared decision really signs automatically, legacy ranges included", () => {
  const permissions = { signKinds: [1, 9802], legacyKindRanges: [{ from: 0, to: 25 }], crypto: [] };
  const switches = kindSwitches(v2(permissions));
  const kinds = Array.from({ length: 26 }, (_, index) => index).concat([9802, 30023]);
  const onKinds = new Set(switches.filter((item) => item.on).map((item) => item.kind));
  expect(kinds.filter((kind) => onKinds.has(kind))).toEqual(
    kinds.filter((kind) => autoSigned(permissions, kind)),
  );
  expect(switches.map((item) => item.kind)).toContain(19);
  expect(largeRanges(v2(permissions))).toEqual([]);
});

test("a large legacy range is not expanded one by one; named kinds get switches and the rest is counted", () => {
  const permissions = { signKinds: [], legacyKindRanges: [{ from: 0, to: 65_535 }], crypto: [] };
  const switches = kindSwitches(v2(permissions));
  expect(switches.length).toBeLessThan(40);
  expect(switches.every((item) => item.on === autoSigned(permissions, item.kind))).toBe(true);
  const [summary] = largeRanges(v2(permissions));
  expect(summary?.from).toBe(0);
  expect(summary?.hidden).toBeGreaterThan(65_000);
});

test("legacy (API 1): kinds in the range are listed as the legacy decision signs them (kind 3 too, 24133 never)", () => {
  const row = {
    ...base,
    permissions: { methods: ["sign_event" as const], kinds: [{ from: 1, to: 5 }] },
  };
  const switches = kindSwitches(row);
  expect(switches.find((item) => item.kind === 3)?.on).toBe(true);
  expect(switches.find((item) => item.kind === 6)?.on).toBe(false);
  const wide = {
    ...base,
    permissions: { methods: ["sign_event" as const], kinds: [{ from: 24_000, to: 25_000 }] },
  };
  expect(kindSwitches(wide).some((item) => item.kind === 24_133)).toBe(false);
});

test("last used is labelled by what was done", () => {
  expect(lastUsedText(base, 100)).toBe("記録なし");
  expect(lastUsedText({ ...base, lastUsed: { at: 100, method: "nip44_decrypt" } }, 100)).toMatch(
    /（復号（NIP-44））$/u,
  );
});
