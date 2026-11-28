import { describe, expect, test } from "vite-plus/test";
import {
  buildPermissions,
  describePermissions,
  describeRequested,
  parseKindRanges,
  parseRequestedPermissions,
  readNostrConnect,
} from "./permissions.ts";

describe("requested permissions", () => {
  test("reads the NIP-46 perms string and keeps only methods the user can grant", () => {
    expect(parseRequestedPermissions("sign_event:1,sign_event:7,nip44_encrypt,bogus")).toEqual({
      methods: ["sign_event", "nip44_encrypt"],
      kinds: [
        { from: 1, to: 1 },
        { from: 7, to: 7 },
      ],
    });
  });

  test("unreadable kinds never widen the signing range", () => {
    expect(parseRequestedPermissions("sign_event:abc,sign_event:99999")).toEqual({
      methods: ["sign_event"],
      kinds: [],
    });
  });

  test("a bare sign_event asks for every kind; none asked gives no kinds", () => {
    expect(parseRequestedPermissions("sign_event").kinds).toEqual([{ from: 0, to: 65_535 }]);
    expect(parseRequestedPermissions(null)).toEqual({ methods: [], kinds: [] });
    expect(describeRequested(parseRequestedPermissions(null))).toBe("申告なし");
  });

  test("rejects malformed kind ranges", () => {
    expect(parseKindRanges("1, 3-7")).toEqual([
      { from: 1, to: 1 },
      { from: 3, to: 7 },
    ]);
    expect(parseKindRanges("7-3")).toBeNull();
    expect(parseKindRanges("abc")).toBeNull();
    expect(parseKindRanges("70000")).toBeNull();
  });

  test("builds permissions without kinds when sign_event is not granted", () => {
    expect(buildPermissions(new Set(["nip44_encrypt"]), [{ from: 1, to: 1 }])).toEqual({
      methods: ["nip44_encrypt"],
      kinds: [],
    });
    expect(describePermissions({ methods: [], kinds: [] })).toBe("許可なし");
  });
});

describe("nostrconnect:// preview", () => {
  const client = "ab".repeat(32);

  test("shows the self-declared name and requested permissions", () => {
    const uri = `nostrconnect://${client}?relay=wss%3A%2F%2Frelay.example&secret=s&name=App&perms=sign_event%3A1`;
    expect(readNostrConnect(uri)).toMatchObject({
      client,
      relays: ["wss://relay.example"],
      meta: { name: "App", host: null },
      requested: { methods: ["sign_event"] },
    });
  });

  test("refuses a wrong scheme, a bad key or a missing relay/secret", () => {
    expect(readNostrConnect("bunker://x")).toBeNull();
    expect(readNostrConnect(`nostrconnect://zz?relay=wss://a&secret=s`)).toBeNull();
    expect(readNostrConnect(`nostrconnect://${client}?secret=s`)).toBeNull();
  });

  test.each([
    ["sign_event", [{ from: 0, to: 65535 }]],
    ["sign_event:42424", [{ from: 42424, to: 42424 }]],
  ] as const)("legacy preview displays %s and the session-control methods", (sign, kinds) => {
    const relays = "relay=wss%3A%2F%2Frelay.example";
    const perms = encodeURIComponent(`${sign},get_public_key,switch_relays`);
    const preview = readNostrConnect(`nostrconnect://${client}?${relays}&secret=s&perms=${perms}`);
    expect(preview?.requested).toEqual({
      methods: ["sign_event", "get_public_key", "switch_relays"],
      kinds,
    });
  });
});
