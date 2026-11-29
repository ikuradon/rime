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
    expect(describeRequested(parseRequestedPermissions(null))).toBe(
      "アプリは、求める操作を申告していません",
    );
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

const client = "ab".repeat(32);
const base = `nostrconnect://${client}?relay=wss%3A%2F%2Frelay.example&secret=s`;

test("explicit empty claims suppress metadata fallback for name, URL and permissions", () => {
  const metadata = encodeURIComponent(
    JSON.stringify({ name: "App", url: "https://app.example", perms: "sign_event:1" }),
  );
  expect(readNostrConnect(`${base}&metadata=${metadata}&name=&url=&perms=`)).toMatchObject({
    meta: { name: null, host: null },
    requested: { methods: [], kinds: [] },
  });
});

test("drops isolated surrogates in URI metadata while retaining a valid host", () => {
  const metadata = encodeURIComponent(
    JSON.stringify({
      name: "\uD800",
      url: "https://app.example/path",
      perms: "sign_event:1,nip44_encrypt:\uDC00",
    }),
  );
  expect(readNostrConnect(`${base}&metadata=${metadata}`)).toMatchObject({
    meta: { name: null, host: "app.example" },
    requested: { methods: [], kinds: [] },
  });
});

describe("nostrconnect:// preview", () => {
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
    const perms = encodeURIComponent(`${sign},get_public_key,switch_relays`);
    const preview = readNostrConnect(`${base}&perms=${perms}`);
    expect(preview?.requested).toEqual({
      methods: ["sign_event", "get_public_key", "switch_relays"],
      kinds,
    });
  });
});

describe("nostrconnect:// metadata", () => {
  test("sanitizes metadata JSON and takes unique top-level claims first", () => {
    const metadata = encodeURIComponent(
      JSON.stringify({
        name: "JSON name",
        url: "https://json.example:8443/path?value=private",
        image: "https://json.example/icon.png",
        perms: "sign_event:7",
      }),
    );
    const top = new URLSearchParams({ name: " A\u202Epp ", image: "https://top.example/a.png" });
    expect(readNostrConnect(`${base}&metadata=${metadata}&${top}`)).toEqual({
      client,
      relays: ["wss://relay.example"],
      meta: { name: "App", host: "json.example:8443" },
      requested: { methods: ["sign_event"], kinds: [{ from: 7, to: 7 }] },
      // カードと付与の展開に渡す原文は、署名器の parseUri が選んだものと同じ（JSON から補った値）。
      requestedRaw: "sign_event:7",
    });
    expect(
      readNostrConnect(`${base}&metadata=${metadata}&url=https://top.example/&perms=nip44_encrypt`),
    ).toMatchObject({
      meta: { name: "JSON name", host: "top.example" },
      requested: { methods: ["nip44_encrypt"], kinds: [] },
      requestedRaw: "nip44_encrypt",
    });
    expect(
      readNostrConnect(`${base}&metadata=${metadata}&name=A&name=B&perms=x&perms=y`),
    ).toMatchObject({
      meta: { name: null, host: "json.example:8443" },
      requested: { methods: [], kinds: [] },
      requestedRaw: null,
    });
  });

  test.each(["{", "[]", '{"name":3}', JSON.stringify({ name: "x".repeat(2048) })])(
    "keeps core connection fields when metadata is invalid",
    (value) => {
      expect(readNostrConnect(`${base}&metadata=${encodeURIComponent(value)}`)).toEqual({
        client,
        relays: ["wss://relay.example"],
        meta: { name: null, host: null },
        requested: { methods: [], kinds: [] },
        requestedRaw: null,
      });
    },
  );
});
