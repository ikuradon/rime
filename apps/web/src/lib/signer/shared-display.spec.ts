// L50 の書き手の既定（I6 PR 2）と、申告を自動の許可に使わないこと（docs/i6-shared-switch.md §3）。
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { Nip46Request } from "../policy/index.ts";
import type { PermissionSnapshot } from "../sync/types.ts";
import { sharedClientMetadataWriter, withClaimedClient } from "./shared-display.ts";
import { displayFor, sharedProposal, validSelection } from "./shared-proposal.ts";

const user = "aa".repeat(32);
const signer = "bb".repeat(32);
const client = "cc".repeat(32);
const secret = "dd".repeat(32);

afterEach(() => {
  vi.unstubAllEnvs();
});

function connect(name: string | null, url: string | null): Nip46Request {
  return {
    id: "c1",
    method: "connect",
    signer,
    secret,
    requestedPermissions: "sign_event:1",
    metadata: name === null && url === null ? null : { name, url, image: null },
  };
}

function snapshot(): PermissionSnapshot {
  return {
    head: { seq: 0, hash: secret },
    anchor: new Uint8Array(),
    clients: new Map(),
    permissionsV2: () => {},
    pending: new Map(),
    secrets: new Set([secret]),
    currentRequest() {},
  };
}

test("the writer stays disabled by default, even with API 2 set explicitly", () => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "2");
  expect(sharedClientMetadataWriter()).toBe(false);
  vi.stubEnv("VITE_RIME_SHARED_CLIENT_METADATA", "0");
  expect(sharedClientMetadataWriter()).toBe(false);
  // 隔離した試験だけが明示的に有効にする（製品のビルドでは MODE が test にならない）。
  vi.stubEnv("VITE_RIME_SHARED_CLIENT_METADATA", "1");
  expect(sharedClientMetadataWriter()).toBe(true);
  vi.stubEnv("MODE", "production");
  expect(sharedClientMetadataWriter()).toBe(false);
});

test("the claim changes only the display, never the automatic decision or selections", () => {
  const requests = [
    connect(null, null),
    connect("Example Notes", "https://notes.example"),
    connect("Signer Admin", "https://rime.example"),
  ];
  const decisions = requests.map((request) =>
    sharedProposal(snapshot(), client, signer, request, { now: 1000, userKey: user, relays: [] }),
  );
  expect(decisions[0]).toEqual({ kind: "ask" });
  expect(decisions.slice(1)).toEqual([decisions[0], decisions[0]]);
  for (const request of requests) {
    const display = withClaimedClient(displayFor(client, user, request), request);
    for (const template of ["minimal", "basic", "broad"] as const)
      expect(validSelection(display, { action: "once", template })).toBe(true);
    expect(validSelection(display, { action: "always" })).toBe(
      validSelection(displayFor(client, user, request), { action: "always" }),
    );
  }
});

test("only a connect display carries the claim", () => {
  const sign: Nip46Request = {
    id: "s1",
    method: "sign_event",
    event: { kind: 1, tags: [], pubkey: user, created_at: 1, content: "" },
  };
  const display = displayFor(client, user, sign, "ee".repeat(32));
  expect(withClaimedClient(display, connect("Example Notes", null))).toBe(display);
  expect(withClaimedClient(display, sign)).toBe(display);
});
