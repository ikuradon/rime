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
    PairingPin: ["verify"],
    PairingResult: ["accountId", "anchor", "binding", "groupKey", "senderKey", "share"],
    PairingSession: ["create", "createWithPin", "invite", "openBundle"],
    Provisional: ["content", "create", "jobId", "originSeq"],
    RecoveryGrant: ["fromBytes", "toBytes"],
    ReshareResult: ["forNewDevice", "forServer"],
    SasAttempt: [
      "acceptSource", "confirmLocal", "emojiIndices", "finish", "finishWithPin", "receive",
      "startRecipient", "startRecipientRecorded",
    ],
    SasMessage: ["kind", "sid", "value"],
    SasRecipient: ["openBundle"],
    SasSource: ["recipientKey", "sealBundle", "sealBundleB"],
    SealedCheckpoint: ["anchor", "parts", "publish", "takeKeys", "wraps"],
    SignerConversationKey: ["purpose", "responseBinding"],
    SigningRound: ["aggregateEvent", "commit", "commitment", "signEvent"],
    TrustAnchor: ["extend", "first", "follow", "followRepaired", "fromBytes", "head", "open", "openRepaired", "repairAtHead", "repairBoundary", "toBytes"],
    UserConversationKey: ["purpose"],
    VerifiedRepairRange: ["authors", "checkGrant", "descendants", "failed", "follow", "head", "open", "previous", "rules"],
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
    "checkRepairRange",
    "currentSyncRules",
    "ecdhComplete",
    "eventId",
    "grantLogRepair",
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
    "sealBundleB",
    "sealCheckpoint",
    "sealRecord",
    "sealRepairCheckpoint",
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
  assert.match(
    declarations,
    /static startRecipientRecorded\(key: DeviceKey, origin: string, record: \(sid: string\) => Promise<void>\): Promise<\[SasAttempt, SasMessage\]>;/,
  );
});

test("the published-repair WASM methods reread current and historical signed vectors", async () => {
  assert.match(declarations, /readonly \[repairObservation\]: true;/u);
  assert.match(declarations, /followRepaired\(observation: RepairObservation, entries: RepairEntry\[\], checkpoint: Checkpoint\): TrustAnchor;/u);
  assert.match(declarations, /openRepaired\(own: DeviceKey, observation: RepairObservation, entries: RepairEntry\[\], checkpoint: Checkpoint\): OpenedCheckpoint;/u);
  assert.match(declarations, /repairBoundary\(checkpoint: Checkpoint\): PublishedRepairBoundary;/u);
  assert.match(declarations, /repairAtHead\(checkpoint: Checkpoint\): SyncHead \| undefined;/u);
  const { initSync, DeviceKey, TrustAnchor, checkRepairRange, currentSyncRules } =
    await import("../pkg/rime_wasm.js");
  initSync({ module: readFileSync(new URL("../pkg/rime_wasm_bg.wasm", import.meta.url)) });
  for (const name of ["sync-repair-vector", "sync-repair-historical-vector"]) {
    const vector = JSON.parse(readFileSync(
      new URL(`../../rime-core/src/tests/${name}.json`, import.meta.url), "utf8",
    ));
    const { boundary, entries } = vector.range;
    const { checkpoint } = vector;
    const observation = { failed: boundary.failed };
    const previous = TrustAnchor.fromBytes(Buffer.from(vector.previous, "hex"));
    const target = DeviceKey.open(Buffer.from(vector.targetKey, "hex"));
    const range = checkRepairRange(previous, vector.range);
    const opened = previous.openRepaired(target, observation, entries, checkpoint);
    const followed = previous.followRepaired(observation, entries, checkpoint);
    const full = range.open(target, checkpoint, vector.round);
    const end = previous.extend(entries.map(({ record }) => record.header));
    try {
      assert.equal(
        checkpoint.header.rules_id === currentSyncRules().rules_id,
        name === "sync-repair-vector",
      );
      assert.deepEqual(opened.state, full.state);
      assert.deepEqual(followed.head.seq, checkpoint.header.seq);
      assert.deepEqual(previous.head.seq, boundary.failed.seq - 1);
      assert.throws(() => end.follow(checkpoint), /verified repair evidence/u);
      // The read-only boundary comes only from the anchor the checkpoint follows.
      assert.deepEqual(end.repairBoundary(checkpoint), {
        previous: previous.head,
        failed: boundary.failed,
        head: boundary.head,
      });
      assert.throws(() => previous.repairBoundary(checkpoint));
      // L149: the anchor at H+1 reads its own checkpoint as a repair; nothing else does.
      assert.deepEqual(followed.repairAtHead(checkpoint), followed.head);
      assert.throws(() => end.repairAtHead(checkpoint), /not at this anchor's head/u);
      assert.throws(
        () => followed.repairAtHead({ ...checkpoint, parts: checkpoint.parts.slice(1) }),
      );
      assert.throws(() => end.open(target, checkpoint), /verified repair evidence/u);
      assert.throws(() => previous.followRepaired(boundary.failed, entries, checkpoint));
      assert.throws(
        () => previous.followRepaired({ failed: { ...boundary.failed, hash: boundary.head.hash } },
          entries, checkpoint),
        /range endpoints/u,
      );
      assert.throws(() => previous.openRepaired(target, observation, entries.slice(1), checkpoint),
        /record does not follow the head/u);
    } finally {
      for (const handle of [end, full, followed, opened, range, target, previous]) handle.free();
    }
  }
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

test("SAS discloses its new commitment only after the sid recorder has committed", async () => {
  const { initSync, DeviceKey, SasAttempt } = await import("../pkg/rime_wasm.js");
  initSync({ module: readFileSync(new URL("../pkg/rime_wasm_bg.wasm", import.meta.url)) });
  const key = DeviceKey.generate();
  const origin = "https://pairing.example";
  const zero = "0".repeat(32);
  try {
    assert.throws(() => SasAttempt.startRecipient(key, origin, zero), /all-zero attempt ID/);
    assert.throws(
      () => SasAttempt.acceptSource(key, origin, zero, "ab".repeat(32), new Uint8Array(32)),
      /all-zero attempt ID/,
    );
    const failure = new Error("attempt budget refused");
    await assert.rejects(
      SasAttempt.startRecipientRecorded(key, origin, () => Promise.reject(failure)),
      (error) => error === failure,
    );
    await assert.rejects(
      SasAttempt.startRecipientRecorded(key, origin, () => undefined),
      /recorder must return a Promise/,
    );
    let invoked = false;
    await assert.rejects(
      SasAttempt.startRecipientRecorded(key, origin + "/", async () => { invoked = true; }),
      /expected a canonical HTTPS origin/,
    );
    assert.equal(invoked, false);

    const commit = Promise.withResolvers();
    const seen = Promise.withResolvers();
    const starting = SasAttempt.startRecipientRecorded(key, origin, (sid) => {
      seen.resolve(sid);
      return commit.promise;
    });
    let ready = false;
    void starting.then(() => { ready = true; });
    const recordedSid = await seen.promise;
    assert.match(recordedSid, /^[0-9a-f]{32}$/u);
    assert.notEqual(recordedSid, zero);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ready, false);
    commit.resolve();
    const [attempt, message] = await starting;
    assert.equal(message.sid, recordedSid);
    assert.throws(() => attempt.receive(zero, "commit1", new Uint8Array(32)), /all-zero attempt ID/);
    assert.throws(() => attempt.confirmLocal(), /SAS attempt closed/);
    message.free();
    attempt.free();
  } finally {
    key.free();
  }
});

test("the WASM QR and SAS handles enforce the retained A pin", async () => {
  const readFixture = (name) => JSON.parse(readFileSync(
    new URL(`../../rime-core/tests/fixtures/${name}.json`, import.meta.url),
    "utf8",
  ));
  const v = readFixture("pairing-b-v1");
  const sas = readFixture("sas-v1").vectors[0];
  const { initSync, DeviceKey, DeviceShare, PairingPin, PairingSession, SasAttempt,
    sealBundle, sealBundleB } = await import("../pkg/rime_wasm.js");
  initSync({ module: readFileSync(new URL("../pkg/rime_wasm_bg.wasm", import.meta.url)) });
  const loadKey = (secret) => DeviceKey.open(Buffer.from("72696d650f01" + secret, "hex"));
  const sourceKey = loadKey(sas.device1);
  const recipientKey = loadKey(sas.device2);
  const userSource = Buffer.from(v.userFromSource, "hex");
  const signerSource = Buffer.from(v.signerFromSource, "hex");
  const anchor = Buffer.from(v.anchor, "hex");
  const bundle = (sealed, enrollment, server) => ({
    enrollment_id: enrollment,
    sealed_from_source: sealed,
    from_server: Buffer.from(server, "hex").toString("base64url"),
  });
  const userBundle = (sealed) => bundle(sealed, v.userEnrollment, v.userFromServer);
  const signerBundle = (sealed) => bundle(sealed, v.signerEnrollment, v.signerFromServer);
  const saved = {
    senderKey: sourceKey.publicKey,
    accountId: sas.account,
    userEnrollmentId: v.userEnrollment,
    userPairId: v.retainedA,
    userGroupKey: v.userGroup,
    signerGroupKey: v.signerGroup,
  };
  const active = { enrollmentId: v.userEnrollment, pairId: v.retainedA };
  const openSigner = (recipient, sealed) =>
    recipient.openBundle(v.signerEnrollment, "signer", signerBundle(sealed));
  const negotiate = (pin) => {
    const sid = randomBytes(16).toString("hex");
    const [d2, c2] = SasAttempt.startRecipient(recipientKey, sas.origin, sid);
    const [d1, c1] = SasAttempt.acceptSource(sourceKey, sas.origin, sid, sas.account, c2.value);
    const pass = (to, message) => to.receive(message.sid, message.kind, message.value);
    const p2 = pass(d2, c1);
    const p1 = pass(d1, p2);
    pass(d2, p1);
    const mac1 = d1.confirmLocal();
    const mac2 = d2.confirmLocal();
    pass(d1, mac2);
    pass(d2, mac1);
    for (const frame of [c2, c1, p2, p1, mac1, mac2]) frame.free();
    return [d1.finish(), pin ? d2.finishWithPin(pin) : d2.finish()];
  };
  const [ordinarySource, ordinaryRecipient] = negotiate();
  const user = ordinaryRecipient.openBundle(
    v.userEnrollment, "user", userBundle(ordinarySource.sealBundle(userSource, anchor)),
  );
  const share = user.share;
  const stored = DeviceShare.open(share.export(), "user", v.userGroup);
  assert.equal(stored.pairId, v.retainedA);
  assert.throws(() => PairingPin.verify(recipientKey, saved, stored), /active A does not match/);
  assert.throws(
    () => openSigner(ordinaryRecipient, ordinarySource.sealBundleB(signerSource, anchor, v.retainedA)),
    /another kind of message/,
  );
  const pin = () => PairingPin.verify(recipientKey, saved, stored, active);
  const [source, recipient] = negotiate(pin());
  assert.throws(() => openSigner(recipient, source.sealBundle(signerSource, anchor)), /another kind/);
  assert.throws(
    () => openSigner(recipient, source.sealBundleB(signerSource, anchor, v.resultB)),
    /retained A pair differs/,
  );
  const assertSigner = (result) => {
    const share = result.share;
    assert.equal(share.pairId, v.resultB);
    share.free();
    result.free();
  };
  assertSigner(openSigner(recipient, source.sealBundleB(signerSource, anchor, v.retainedA)));
  const qr = PairingSession.createWithPin(recipientKey, pin());
  const invite = JSON.parse(Buffer.from(qr.invite(sas.origin).slice("rime-pair:".length), "base64url"));
  const secret = Buffer.from(invite.pairing_secret, "base64url");
  const target = recipientKey.publicKey;
  assert.throws(
    () => openSigner(qr, sealBundle(sourceKey, target, secret, signerSource, anchor)),
    /another kind of message/,
  );
  assertSigner(openSigner(qr, sealBundleB(sourceKey, target, secret, signerSource, anchor, v.retainedA)));
  for (const handle of [qr, recipient, source, share, stored, user, ordinaryRecipient,
    ordinarySource, sourceKey, recipientKey]) handle.free();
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
