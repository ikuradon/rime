import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
    SealedCheckpoint: ["anchor", "parts", "publish", "takeKeys", "wraps"],
    SignerConversationKey: ["purpose"],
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
    "grantRecovery",
    "importNsec",
    "initSync",
    "knownSharesDigest",
    "newCandidate",
    "nip04Decrypt",
    "nip04Encrypt",
    "nip44DecryptNip46",
    "nip44DecryptRpc",
    "nip44EncryptNip46",
    "nip44EncryptRpc",
    "open",
    "openCheckpoint",
    "openRecord",
    "openWrap",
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
