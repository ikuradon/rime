// oxlint-disable eslint/max-lines -- the policy matrix and its protocol boundaries share signed request fixtures
import type { UnsignedNostrEvent } from "@rime/api-types";
import { describe, expect, test } from "vite-plus/test";
import type { Nip46Request } from "../policy/index.ts";
import { emptyPolicyState } from "../sync/policy-record.ts";
import { appDataKey, scopeKey } from "../sync/scope.ts";
import type { PolicyScope, PolicyState } from "../sync/shared-types.ts";
import type { PermissionSnapshot, PermissionsV2 } from "../sync/types.ts";
import { displayFor, sharedProposal, validSelection } from "./shared-proposal.ts";
import {
  canonicalPermissionClaims,
  expandTemplate,
  parsePermissionClaims,
  templates,
} from "./templates.ts";

const user = "aa".repeat(32);
const client = "cc".repeat(32);
const peer = "dd".repeat(32);
const id = "ee".repeat(32);
const now = 1000;

function sign(
  kind: number,
  tags: string[][] = [],
  changes: Partial<UnsignedNostrEvent> = {},
): Extract<Nip46Request, { method: "sign_event" }> {
  return {
    id,
    method: "sign_event",
    event: { kind, tags, pubkey: user, created_at: now, content: "", ...changes },
  };
}

const empty = { signKinds: [], crypto: [] };
const row = { connected: true, blocked: false, permissions: { methods: [], kinds: [] } };

function snapshot(permissions: PermissionsV2 = empty): PermissionSnapshot {
  return {
    head: { seq: 0, hash: id },
    anchor: new Uint8Array(),
    clients: new Map([
      [client, row],
      [peer, row],
    ]),
    permissionsV2: (key) => (key === client ? permissions : undefined),
    pending: new Map(),
    secrets: new Set(),
    currentRequest() {},
  };
}

function evaluate(
  request: Nip46Request,
  permissions?: PermissionsV2,
  policy?: PolicyState,
  relays: string[] = [],
  app = client,
) {
  return sharedProposal(snapshot(permissions), app, request, {
    now,
    userKey: user,
    relays,
    ...(policy === undefined ? {} : { policy }),
  });
}

function authority(scope: PolicyScope) {
  const policy = emptyPolicyState();
  policy.scopes.set(client, new Map([[scopeKey(scope), scope]]));
  return policy;
}

const zap = sign(9734, [
  ["p", peer],
  ["amount", "90071992547409931234"],
]);
const relay = sign(22242, [
  ["relay", "WSS://Example.org:443/auth/"],
  ["challenge", "opaque"],
]);
const http = (url: string, method: string, tags: string[][] = []) =>
  sign(27235, [["u", url], ["method", method], ...tags]);
const blossom = (duration: number, op = "get", createdAt = now) =>
  sign(
    24242,
    [
      ["t", op],
      ["expiration", String(now + duration)],
    ],
    { created_at: createdAt },
  );
const appData = (d: string) => sign(30078, [["d", d]]);

describe("§5.1 sign kind matrix (all templates × legacy range × explicit kind)", () => {
  const always = [0, 3, 5, 13, 1059, 7375, 7376, 10000, 10002, 10050, 17375].map((kind) =>
    sign(kind),
  );
  const specials = [
    sign(62, [["relay", "ALL_RELAYS"]]),
    relay,
    http("https://example.org/", "GET"),
    zap,
    appData("app"),
  ];
  for (const [template, list] of Object.entries(templates)) {
    const preset: readonly number[] = list;
    /* oxlint-disable vitest/no-conditional-in-test -- deterministic matrix inputs and expected results */
    test(`template ${template}`, () => {
      for (const range of [false, true]) {
        for (const explicit of [false, true]) {
          const policy = (kind: number) => ({
            signKinds: [...preset, ...(explicit ? [kind] : [])],
            crypto: [],
            ...(range ? { legacyKindRanges: [{ from: 0, to: 65535 }] } : {}),
          });
          for (const request of [...always, ...specials]) {
            expect(evaluate(request, policy(request.event.kind)).kind).toBe("ask");
            expect(
              validSelection(displayFor(client, user, request, id), { action: "always" }),
            ).toBe(false);
          }
          for (const kind of [...templates.broad, 43000])
            expect(evaluate(sign(kind), policy(kind)).kind).toBe(
              range || explicit || preset.includes(kind) ? "allow" : "ask",
            );
          expect(evaluate(blossom(300), policy(24242)).kind).toBe("allow");
          expect(evaluate(blossom(301), policy(24242)).kind).toBe("ask");
          expect(evaluate(sign(24133), policy(24133))).toEqual({
            kind: "deny",
            reason: "reserved_kind",
          });
        }
      }
    });
    /* oxlint-enable vitest/no-conditional-in-test */
  }
});

test("perms intersects only declared well-formed known kinds and keeps crypto for explanation", () => {
  const claims =
    " sign_event:1 ,sign_event:20,nip44_encrypt,sign_event,sign_event:6-7,sign_event:9999,sign_event:1:5,sign_event:+6,nip04_encrypt:5";
  expect(parsePermissionClaims(claims)).toEqual({
    declared: true,
    signKinds: [1, 20],
    anySign: false,
    crypto: ["nip44_encrypt"],
  });
  expect(expandTemplate("minimal", claims).signKinds).toEqual([]);
  expect(expandTemplate("basic", claims).signKinds).toEqual([1]);
  expect(expandTemplate("broad", claims).signKinds).toEqual([1, 20]);
  expect(expandTemplate("basic", "").signKinds).toEqual(templates.basic);
  expect(expandTemplate("basic", "a,".repeat(64) + "sign_event:1").signKinds).toEqual([]);
  expect(expandTemplate("basic", "sign_event:1," + "あ".repeat(683)).signKinds).toEqual([]);
});

test("t508: a bare sign_event names no kind, so the template stays whole; nothing else widens or adds DM reading", () => {
  for (const raw of ["sign_event", " sign_event ,nip44_decrypt", "unknown,sign_event"]) {
    expect(expandTemplate("basic", raw)).toEqual({ signKinds: templates.basic, crypto: [] });
    expect(expandTemplate("minimal", raw)).toEqual({ signKinds: [], crypto: [] });
    // What the approval keeps and shows expands to the same scope.
    const kept = canonicalPermissionClaims(raw);
    expect(kept).toContain("sign_event");
    expect(expandTemplate("basic", String(kept)).signKinds).toEqual(templates.basic);
  }
  // A named kind still narrows, and what Rime does not know neither widens nor counts as unspecified.
  expect(expandTemplate("basic", "sign_event,sign_event:7").signKinds).toEqual([7]);
  for (const raw of ["unknown", "sign_event:9999", "nip44_decrypt", "decryptAll", ","])
    expect(expandTemplate("basic", raw)).toEqual({ signKinds: [], crypto: [] });
});

test("62 displays each Relay or ALL_RELAYS and rejects invalid or missing destinations", () => {
  const multi = sign(62, [
    ["relay", "wss://first.example"],
    ["relay", "wss://SECOND.example:443/path/"],
  ]);
  const all = sign(62, [...multi.event.tags, ["relay", "ALL_RELAYS"]]);
  expect(evaluate(multi).detail).toEqual({
    type: "vanish",
    relays: ["wss://first.example", "wss://second.example/path"],
  });
  expect(evaluate(all).detail).toEqual({
    type: "vanish",
    relays: ["wss://first.example", "wss://second.example/path", "ALL_RELAYS"],
  });
  for (const bad of [sign(62), sign(62, [["relay"]]), sign(62, [["relay", "ws://bad"]])])
    expect(evaluate(bad).kind).toBe("deny");
});

test("AUTH normalizes default port and keeps Relay and app permissions separate", () => {
  const policy = authority({ relayUrl: "wss://example.org/auth" });
  expect(evaluate(relay, empty, policy).kind).toBe("allow");
  expect(evaluate(relay, empty, policy, [], peer).kind).toBe("ask");
  expect(
    evaluate(
      sign(22242, [
        ["relay", "wss://example.org/other"],
        ["challenge", "x"],
      ]),
      empty,
      policy,
    ).kind,
  ).toBe("ask");
  for (const bad of [
    sign(22242),
    sign(22242, [...relay.event.tags, ["relay", "wss://example.org"]]),
    sign(22242, [...relay.event.tags, ["challenge", "x"]]),
    sign(22242, relay.event.tags, { content: "invalid" }),
    sign(22242, [
      ["relay", "wss://u@example.org/#"],
      ["challenge", "x"],
    ]),
    sign(22242, [
      ["relay", "wss://example.org"],
      ["challenge", ""],
    ]),
  ])
    expect(evaluate(bad).kind).toBe("deny");
});

test("HTTP host/effective port and method; GET+payload and NIP-86 always prompt", () => {
  const policy = authority({ httpHost: "api.example:443" });
  const read = http("https://API.example:443/read", "GET");
  expect(evaluate(read, empty, policy).kind).toBe("allow");
  for (const event of [
    http("https://other.example/read", "GET"),
    http("https://api.example:8443/read", "GET"),
    http("http://api.example:443/read", "GET"),
    http("https://api.example/read", "DELETE"),
    http("https://api.example/read", "GET", [["payload", id]]),
    http("https://api.example/", "POST", [["payload", id]]),
  ])
    expect(evaluate(event, empty, policy).kind).toBe("ask");
  expect(evaluate(read, empty, policy, ["wss://api.example/read"]).kind).toBe("ask");
  policy.scopes.set(peer, new Map([["relay", { relayUrl: "wss://api.example/read" }]]));
  expect(evaluate(read, empty, policy).kind).toBe("ask");
  expect(evaluate(http("https://api.example/read#", "GET")).kind).toBe("deny");
  expect(evaluate(http("https://api.example/read", "get")).kind).toBe("deny");
  expect(evaluate(http("https://api.example/read", "GET", [["method", "GET"]])).kind).toBe("deny");
  expect(evaluate(sign(27235, read.event.tags, { created_at: now - 61 })).kind).toBe("deny");
  expect(evaluate(sign(27235, read.event.tags, { created_at: now - 60 })).kind).toBe("ask");
});

test("Blossom checks both 300-second bounds, recognized operations and delete", () => {
  for (const op of ["get", "upload", "list"]) expect(evaluate(blossom(300, op)).kind).toBe("allow");
  for (const req of [
    blossom(301),
    blossom(300, "get", now - 1),
    blossom(300, "delete"),
    blossom(300, "other"),
  ])
    expect(evaluate(req).kind).toBe("ask");
  expect(evaluate(blossom(0)).kind).toBe("deny");
  expect(
    evaluate(
      sign(24242, [
        ["t", "get"],
        ["t", "list"],
        ["expiration", "1300"],
      ]),
    ).kind,
  ).toBe("deny");
});

function evaluateAt(request: Nip46Request, time: number) {
  return sharedProposal(snapshot(), client, request, {
    now: time,
    userKey: user,
    relays: [],
  });
}

test.each([
  [http("https://api.example/path", "GET"), http("https://api.example/path", "get"), now + 61],
  [
    blossom(100, "delete"),
    sign(24242, [
      ["t", "get"],
      ["expiration", "bad"],
    ]),
    now + 100,
  ],
] as const)(
  "time-bound sign request distinguishes unavailable time from malformed and expired",
  (valid, invalid, expiry) => {
    expect(evaluateAt(valid, Number.NaN)).toEqual({ kind: "wait" });
    expect(evaluateAt(invalid, Number.NaN)).toEqual({ kind: "deny", reason: "invalid_request" });
    expect(evaluateAt(valid, now).kind).toBe("ask");
    expect(evaluateAt(valid, expiry)).toEqual({ kind: "deny", reason: "request_expired" });
  },
);

test("Zap requires one recipient and preserves millisats, scopes automatic Zap to one app", () => {
  const policy = authority({ zap: true });
  const missing = sign(9734, [["p", peer]]);
  expect(evaluate(zap, { signKinds: [9734], crypto: [] }).kind).toBe("ask");
  expect(evaluate(zap, empty, policy)).toMatchObject({
    kind: "allow",
    detail: { peer, amount: "90071992547409931234" },
  });
  expect(evaluate(zap, empty, policy, [], peer).kind).toBe("ask");
  expect(evaluate(missing, empty, policy)).toMatchObject({
    kind: "ask",
    detail: { peer, amount: null },
  });
  for (const amount of ["0", "1.5", "-1"])
    expect(
      evaluate(
        sign(9734, [
          ["p", peer],
          ["amount", amount],
        ]),
      ).kind,
    ).toBe("deny");
  expect(evaluate(sign(9734)).kind).toBe("deny");
  expect(evaluate(sign(9734, [...zap.event.tags, ["amount", "2"]])).kind).toBe("deny");
});

test("app data preserves exact d bytes, limits length and distinguishes author and competing apps", () => {
  const scope = { appData: { userKey: user, d: "é" } };
  const policy = authority(scope);
  policy.appData.set(appDataKey(scope.appData), { ...scope.appData, eventId: id, client });
  expect(evaluate(appData("é"), empty, policy).kind).toBe("allow");
  expect(evaluate(appData("e\u0301"), empty, policy).kind).toBe("ask");
  expect(evaluate(appData("é"), empty, policy, [], peer)).toMatchObject({
    kind: "ask",
    detail: { conflict: true },
  });
  expect(
    sharedProposal(snapshot(), client, appData("é"), {
      now,
      userKey: peer,
      relays: [],
      policy,
    }).kind,
  ).toBe("ask");
  expect(evaluate(appData("")).kind).toBe("ask");
  expect(evaluate(appData("あ".repeat(85) + "a")).kind).toBe("ask");
  expect(evaluate(appData("あ".repeat(86))).kind).toBe("deny");
  expect(evaluate(sign(30078)).kind).toBe("deny");
  expect(
    evaluate(
      sign(30078, [
        ["d", "one"],
        ["d", "two"],
      ]),
    ).kind,
  ).toBe("deny");
});

test("DM and crypto grant only the exact app, method and self/other key", () => {
  const crypto = {
    signKinds: [],
    crypto: [{ method: "nip44_encrypt", peer }],
  } satisfies PermissionsV2;
  const request = { id, method: "nip44_encrypt", peer, plaintext: "private DM" } as const;
  expect(evaluate(request, crypto).kind).toBe("allow");
  expect(evaluate({ ...request, method: "nip04_encrypt" }, crypto).kind).toBe("ask");
  expect(evaluate({ ...request, method: "nip44_decrypt", ciphertext: "cipher" }, crypto).kind).toBe(
    "ask",
  );
  expect(evaluate({ ...request, peer: user }, crypto).kind).toBe("ask");
  expect(evaluate(request, crypto, undefined, [], peer).kind).toBe("ask");
  const display = displayFor(client, user, request);
  expect(display).toMatchObject({ recipient: "other", peer });
  expect(validSelection(display, { action: "always" })).toBe(false);
  expect(validSelection(display, { action: "always", peerWarningAccepted: true })).toBe(true);
  expect(
    validSelection(displayFor(client, user, { ...request, peer: user }), { action: "always" }),
  ).toBe(true);
  for (const kind of [13, 10050, 1059])
    expect(displayFor(client, user, sign(kind), id).summary).toMatch(/DM|送信元/u);
});

test("t508: DM reading allows decryption for any peer of that app, and neither encryption nor a signature", () => {
  const reads = { signKinds: [], crypto: [], decryptAll: true } satisfies PermissionsV2;
  for (const from of [peer, user, "12".repeat(32)]) {
    for (const method of ["nip44_decrypt", "nip04_decrypt"] as const) {
      const request = { id, method, peer: from, ciphertext: "cipher" };
      expect(evaluate(request, reads).kind).toBe("allow");
      expect(evaluate(request).kind).toBe("ask");
      expect(evaluate(request, reads, undefined, [], peer).kind).toBe("ask");
    }
    for (const method of ["nip44_encrypt", "nip04_encrypt"] as const)
      expect(evaluate({ id, method, peer: from, plaintext: "text" }, reads).kind).toBe("ask");
  }
  for (const kind of [1, 13, 1059, 10050]) expect(evaluate(sign(kind), reads).kind).toBe("ask");
});

test("t508: while a new connection of the app is approved but not settled, its requests are asked", () => {
  const before = {
    signKinds: [1],
    crypto: [{ method: "nip44_encrypt", peer }],
    decryptAll: true,
  } satisfies PermissionsV2;
  const requests: Nip46Request[] = [
    sign(1),
    { id, method: "nip44_decrypt", peer, ciphertext: "cipher" },
    { id, method: "nip44_encrypt", peer, plaintext: "text" },
  ];
  const approved = (app: string): PermissionSnapshot => ({
    ...snapshot(before),
    pending: new Map([
      [
        id,
        {
          originSeq: 9,
          version: 2,
          record: {
            kind: "decision",
            client: app,
            requestId: id,
            requestHash: id,
            jobId: id,
            decision: { kind: "allow" },
            effect: { kind: "connect", permissionsV2: { signKinds: [], crypto: [] } },
          },
        },
      ],
    ]),
  });
  const context = { now, userKey: user, relays: [] };
  for (const request of requests) {
    expect(sharedProposal(snapshot(before), client, request, context).kind).toBe("allow");
    expect(sharedProposal(approved(client), client, request, context).kind).toBe("ask");
    expect(sharedProposal(approved(peer), client, request, context).kind).toBe("allow");
  }
});

test("session control, unknown methods, and connect keep their policy order", () => {
  for (const method of ["get_public_key", "ping", "switch_relays", "logout"] as const)
    expect(evaluate({ id, method }).kind).toBe("allow");
  expect(evaluate({ id, method: "unsupported" }).kind).toBe("deny");
  const connect = {
    id,
    method: "connect",
    secret: null,
    requestedPermissions: null,
    metadata: null,
  } as const;
  expect(evaluate(connect)).toEqual({ kind: "deny", reason: "secret_required" });
  expect(evaluate({ ...connect, secret: "not-issued" })).toEqual({
    kind: "deny",
    reason: "secret_invalid",
  });
});

describe("t507: a connection by bunker URI", () => {
  const secret = "5e".repeat(32);
  const author = "ab".repeat(32);
  const bunker = {
    secret,
    author,
    expiresAt: now + 1,
    permissions: { signKinds: [1, 7], crypto: [] },
  };
  const base = { ...snapshot(), members: [author], bunker };
  const stranger = "bb".repeat(32);
  const pair = (
    from: PermissionSnapshot,
    {
      at = now,
      perms = null,
      app = stranger,
    }: { at?: number; perms?: string | null; app?: string } = {},
  ) =>
    sharedProposal(
      from,
      app,
      { id, method: "connect", secret, requestedPermissions: perms, metadata: null },
      { now: at, userKey: user, relays: [] },
    );
  const refused = { kind: "deny", reason: "secret_invalid" };

  test("grants the scope of the URI without asking, and the app can only narrow it", () => {
    expect(pair(base)).toEqual({ kind: "allow", pairing: bunker.permissions });
    expect(pair(base, { perms: "sign_event:7,sign_event:0,nip44_encrypt" })).toEqual({
      kind: "allow",
      pairing: { signKinds: [7], crypto: [] },
    });
  });

  test("refuses from the deadline on, waits without a clock, and refuses a revoked issuer", () => {
    expect(pair(base, { at: bunker.expiresAt })).toEqual(refused);
    expect(pair(base, { at: Number.NaN })).toEqual({ kind: "wait" });
    expect(pair({ ...base, members: [user] })).toEqual(refused);
  });

  test("a blocked app stays refused", () => {
    const blocked = { ...base, clients: new Map([[client, { ...row, blocked: true }]]) };
    expect(pair(blocked, { app: client })).toEqual({ kind: "deny", reason: "blocked" });
  });
});
