import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

const declarations = readFileSync(new URL("../pkg/rime_wasm.d.ts", import.meta.url), "utf8");

test("only the reviewed handle methods cross the JS boundary", () => {
  const handles = {
    Binding: [],
    DeviceKey: ["export", "generate", "open", "publicKey", "signRequest"],
    DeviceShare: ["export", "open", "pairId", "publicKey", "purpose", "verifyingShare"],
    DkgSession: ["finish", "round1", "round2", "start"],
    EnrollmentResult: ["binding", "share"],
    EpochKeys: ["accountId", "epoch", "generate", "requestTag", "retryTag", "secretTag", "uniqueTag"],
    ImportResult: ["binding", "forServer", "share", "takeover"],
    OpenedCheckpoint: [
      "anchor",
      "carriedTags",
      "members",
      "provisionalAt",
      "provisionalCount",
      "state",
      "takeKeys",
    ],
    OpenedRecord: ["head", "plaintext"],
    PairingResult: ["accountId", "anchor", "binding", "groupKey", "senderKey", "share"],
    PairingSession: ["create", "invite", "openBundle"],
    Provisional: ["content", "create", "jobId", "originSeq"],
    RecoveryGrant: ["fromBytes", "toBytes"],
    ReshareResult: ["forNewDevice", "forServer"],
    SasAttempt: ["acceptSource", "confirmLocal", "emojiIndices", "finish", "receive", "startRecipient"],
    SasMessage: ["kind", "sid", "value"],
    SasRecipient: ["openBundle"],
    SasSource: ["recipientKey", "sealBundle"],
    SealedCheckpoint: ["anchor", "parts", "publish", "takeKeys", "wraps"],
    SignerConversationKey: ["purpose", "responseBinding"],
    SigningRound: ["aggregateEvent", "commit", "commitment", "signEvent"],
    TrustAnchor: ["extend", "first", "follow", "fromBytes", "head", "open", "toBytes"],
    UserConversationKey: ["purpose"],
  };
  const classes = [...declarations.matchAll(/^export class (\w+) \{\n([\s\S]*?)^\}/gm)];
  assert.deepEqual(classes.map((match) => match[1]).sort(), Object.keys(handles).sort());
  for (const [, name, body] of classes) {
    const methods = [...body.matchAll(/^\s+(?:(?:private|static|readonly) )?(\w+)[(:]/gm)].map(
      (match) => match[1],
    );
    assert.match(body, /private constructor\(\);/);
    assert.deepEqual(methods.sort(), [...handles[name], "constructor", "free"].sort(), name);
    if (name === "UserConversationKey" || name === "SignerConversationKey") {
      const purpose = name === "UserConversationKey" ? "user" : "signer";
      assert.ok(body.includes(`readonly purpose: "${purpose}";`));
    }
  }
});

test("the storage call owns the read-back and the exported function surface is bounded", () => {
  assert.match(
    declarations,
    /^export function storeAndRespond\(share: DeviceShare, store: JsShareStore, binding: Binding, challenge: Uint8Array\): Promise<Uint8Array>;$/m,
  );
  const functions = [...declarations.matchAll(/^export function (\w+)\(/gm)].map((match) => match[1]);
  assert.deepEqual(functions.sort(), [
    "checkCheckpointInfo",
    "ecdhComplete",
    "eventId",
    "grantRecovery",
    "importNsec",
    "initSync",
    "isNip04Content",
    "knownSharesDigest",
    "newCandidate",
    "nip04Decrypt",
    "nip04Encrypt",
    "nip44DecryptNip46",
    "nip44DecryptRpc",
    "nip44EncryptNip46",
    "nip44EncryptRpc",
    "nip46Response",
    "open",
    "openCheckpoint",
    "openRecord",
    "openWrap",
    "parseNip46Request",
    "reshareContext",
    "reshareStart",
    "seal",
    "sealBundle",
    "sealCheckpoint",
    "sealRecord",
    "storeAndRespond",
    "verifySignature",
    "version",
    "wrapKeys",
  ]);
});

test("array inputs retain their element types in the generated declarations", () => {
  assert.match(declarations, /write\(pairIdHex: string, bytes: Uint8Array\): Promise<void>;/);
  assert.match(declarations, /body: Uint8Array;/);
  assert.match(declarations, /uniqueTag\(label: string, parts: Uint8Array\[\]\): string;/);
  assert.match(declarations, /knownSharesDigest\(known_shares: string\[\]\): string;/);
  assert.match(declarations, /reshareContext\([^\n]+known_shares: string\[\]\)/);
  assert.match(declarations, /reshareStart\([^\n]+known_shares: string\[\]\)/);
  assert.match(
    declarations,
    /static startRecipient\(key: DeviceKey, origin: string, sid: string\): \[SasAttempt, SasMessage\];/,
  );
});

test("SAS bindings expose the authenticated A/B handles after both confirmations", async () => {
  const { initSync, DeviceKey, SasAttempt, SasRecipient, SasSource } = await import("../pkg/rime_wasm.js");
  initSync({ module: readFileSync(new URL("../pkg/rime_wasm_bg.wasm", import.meta.url)) });
  const origin = "https://pairing.example:8443";
  const account = "ab".repeat(32);
  const sid = randomBytes(16).toString("hex");
  const key1 = DeviceKey.generate();
  const key2 = DeviceKey.generate();
  assert.throws(() => SasAttempt.startRecipient(key2, origin, sid + "0"));
  const [d2, c2] = SasAttempt.startRecipient(key2, origin, sid);
  assert.equal(c2.sid, sid);
  const [d1, c1] = SasAttempt.acceptSource(key1, origin, sid, account, c2.value);
  const pass = (to, message) => to.receive(message.sid, message.kind, message.value);

  const p2 = pass(d2, c1);
  const p1 = pass(d1, p2);
  assert.equal(pass(d2, p1), undefined);
  assert.deepEqual(d1.emojiIndices(), d2.emojiIndices());
  const mac1 = d1.confirmLocal();
  assert.equal(pass(d2, mac1), undefined);
  const mac2 = d2.confirmLocal();
  assert.equal(pass(d1, mac2), undefined);
  const source = d1.finish();
  const recipient = d2.finish();
  assert.ok(source instanceof SasSource);
  assert.ok(recipient instanceof SasRecipient);
  assert.equal(source.recipientKey, key2.publicKey);
  for (const handle of [c2, c1, p2, p1, mac1, mac2, source, recipient, key1, key2]) handle.free();
});

test("SAS startRecipient enforces the shared HTTPS origin contract", async () => {
  const fixture = JSON.parse(readFileSync(
    new URL("../../rime-core/tests/fixtures/sas-v1.json", import.meta.url),
    "utf8",
  ));
  const { initSync, DeviceKey, SasAttempt } = await import("../pkg/rime_wasm.js");
  initSync({ module: readFileSync(new URL("../pkg/rime_wasm_bg.wasm", import.meta.url)) });
  const key = DeviceKey.generate();
  const sid = fixture.vectors[0].sid;
  try {
    for (const origin of fixture.browserOrigins) {
      const [attempt, commit] = SasAttempt.startRecipient(key, origin, sid);
      attempt.free();
      commit.free();
    }
    for (const origin of fixture.rejectedOrigins) {
      assert.throws(
        () => SasAttempt.startRecipient(key, origin, sid),
        /expected a canonical HTTPS origin/,
        origin,
      );
    }
  } finally {
    key.free();
  }
});

test("NIP-46 wasm uses the same event ID as nostr-tools", async () => {
  const vector = JSON.parse(readFileSync(
    new URL("../../rime-core/src/nip46/event-vector.json", import.meta.url),
    "utf8",
  ));
  const { initSync, eventId, isNip04Content, nip46Response, parseNip46Request } =
    await import("../pkg/rime_wasm.js");
  initSync({ module: readFileSync(new URL("../pkg/rime_wasm_bg.wasm", import.meta.url)) });
  const { getEventHash } = createRequire(
    new URL("../../../packages/crypto-interop/package.json", import.meta.url),
  )("nostr-tools/pure");

  const request = parseNip46Request(
    JSON.stringify({ id: "test", method: "sign_event", params: [JSON.stringify(vector.draft)] }),
    vector.pubkey,
  );
  assert.deepEqual(request.event, { ...vector.draft, pubkey: vector.pubkey });
  assert.equal(eventId(request.event), vector.id);
  assert.equal(getEventHash(request.event), vector.id);
  const unknown = parseNip46Request(
    JSON.stringify({ id: "other", method: "future", params: [] }),
    vector.pubkey,
  );
  assert.deepEqual(unknown, { id: "other", method: "unsupported" });
  assert.deepEqual(JSON.parse(nip46Response(unknown.id, undefined, "unsupported")), {
    id: "other",
    error: "unsupported",
  });
  assert.deepEqual(JSON.parse(nip46Response(request.id, "ok")), { id: "test", result: "ok" });
  assert.throws(() => nip46Response("test", "ok", "unsupported"));
  assert.throws(() => nip46Response("test"));
  assert.equal(isNip04Content("eA==?iv=eA=="), true);
  assert.equal(isNip04Content("YWJj"), false);
});

test("NIP-46 wasm parse errors preserve only a validated outer request ID", async () => {
  const { initSync, parseNip46Request } = await import("../pkg/rime_wasm.js");
  initSync({ module: readFileSync(new URL("../pkg/rime_wasm_bg.wasm", import.meta.url)) });
  const pubkey = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
  const draft = JSON.stringify({
    kind: 24133, created_at: 1, tags: [], content: "private-event-marker",
  });
  for (const [input, expectedId] of [
    [{ id: "request-id", method: "sign_event", params: [draft] }, "request-id"],
    [{ id: "connect-id", method: "connect", params: [pubkey, "private-secret-marker", "", 0] }, "connect-id"],
    [{ id: "", method: "sign_event", params: [draft] }, undefined],
    [{ method: "sign_event", params: [draft] }, undefined],
  ]) {
    assert.throws(() => parseNip46Request(JSON.stringify(input), pubkey), (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.id, expectedId);
      assert.doesNotMatch(error.message, /private-(event|secret)-marker/);
      return true;
    });
  }
});
