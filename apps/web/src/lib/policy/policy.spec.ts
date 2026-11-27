import { expect, test } from "vite-plus/test";
import { decide, type ClientRecord, type Nip46Request } from "./index.ts";

const connect: Nip46Request = {
  method: "connect",
  id: "1",
  signer: "b",
  secret: null,
  requestedPermissions: "sign_event:1",
  metadata: null,
};
const sign = (kind: number): Nip46Request => ({
  method: "sign_event",
  id: "2",
  event: { kind, pubkey: "a", created_at: 1, tags: [], content: "" },
});
const connected: ClientRecord = {
  connected: true,
  blocked: false,
  permissions: {
    methods: ["sign_event", "nip44_encrypt"],
    kinds: [
      { from: 1, to: 3 },
      { from: 24133, to: 24133 },
    ],
  },
};
const encrypt: Nip46Request = { method: "nip44_encrypt", id: "3", peer: "p", plaintext: "" };

test("asks unknown connect and denies signing and ECDH before connect", () => {
  expect(decide(undefined, connect)).toEqual({ kind: "ask" });
  expect(decide(undefined, sign(1))).toEqual({ kind: "deny", reason: "not_connected" });
  expect(decide({ ...connected, connected: false }, encrypt)).toEqual({
    kind: "deny",
    reason: "not_connected",
  });
});

test("enforces the method and kind grants and rejects reserved kind 24133", () => {
  expect(decide(connected, sign(3))).toEqual({ kind: "allow" });
  expect(decide(connected, sign(4))).toEqual({ kind: "deny", reason: "kind_not_permitted" });
  expect(decide(connected, sign(24133))).toEqual({ kind: "deny", reason: "reserved_kind" });
  expect(decide(connected, encrypt)).toEqual({ kind: "allow" });
  expect(decide(connected, { ...encrypt, method: "nip04_encrypt" })).toEqual({
    kind: "deny",
    reason: "method_not_permitted",
  });
  expect(decide(connected, { id: "x", method: "unsupported" })).toEqual({
    kind: "deny",
    reason: "unsupported",
  });
});

test("block wins even over an allowed method or a new connect", () => {
  const blocked = { ...connected, blocked: true };
  expect(decide(blocked, sign(1))).toEqual({ kind: "deny", reason: "blocked" });
  expect(decide(blocked, connect)).toEqual({ kind: "deny", reason: "blocked" });
});

test("allows logout and connected reconnect while a block takes precedence", () => {
  const logout: Nip46Request = { id: "logout", method: "logout" };
  expect(decide(connected, connect)).toEqual({ kind: "allow" });
  expect(decide(connected, logout)).toEqual({ kind: "allow" });
  expect(decide(undefined, logout)).toEqual({ kind: "allow" });
  expect(decide({ ...connected, blocked: true }, logout)).toEqual({
    kind: "deny",
    reason: "blocked",
  });
});
