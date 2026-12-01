// oxlint-disable import/max-dependencies -- share the same signed claim and Wasm fixtures across request rejection cases
import type { JobClaim, UserSignature } from "@rime/api-types";
import { expect, test, vi } from "vite-plus/test";
import { ApiClient } from "../api/index.ts";
import type { Nip46Request } from "../policy/index.ts";
import { freshFactory, hex, tab } from "../storage/test-support.ts";
import type { PermissionLog, PermissionSnapshot } from "../sync/index.ts";
import { Signer, type SignerWasm } from "./index.ts";
import { Jobs } from "./jobs.ts";
import { authorize, type DecisionRecord } from "./ledger.ts";
import { perform } from "./methods.ts";
import { decodeSharedRequest, NoReply } from "./request.ts";

const client = hex(1);
const signerKey = hex(2);
const userKey = hex(3);
const accountId = hex(4);
const jobId = hex(5);
const eventId = hex(6);
const origin = "https://rime.example";
const unavailable = (): never => {
  throw new Error("Unexpected signer operation");
};

const mockNever = () => vi.fn<() => never>(unavailable);

function claim(): JobClaim {
  const now = Math.floor(Date.now() / 1000);
  return {
    job_id: jobId,
    lease: { lease_id: hex(7), fence: 1, expires_at: now + 30 },
    deadline: now + 120,
    request: {
      event: {
        pubkey: client,
        id: eventId,
        sig: hex(8, 64),
        created_at: now,
        kind: 24133,
        tags: [["p", signerKey]],
        content: "encrypted request",
      },
      relays: [],
    },
    signer_pair: hex(9),
    signer_ecdh: "AA",
    signer_commitment: "AA",
    user_pair: hex(10),
    user_commitment: "AA",
    progress: {},
    client_generation: 1,
    sync_head: 0,
  };
}

function fakeWasm(job: JobClaim) {
  return {
    DeviceShare: { open: mockNever() },
    SigningRound: { commit: mockNever() },
    eventId: vi.fn<() => string>(() => eventId),
    verifySignature: vi.fn<SignerWasm["verifySignature"]>(() => job.request.event),
    ecdhComplete: mockNever(),
    nip44EncryptNip46: mockNever(),
    nip44DecryptNip46: mockNever(),
    nip44EncryptRpc: mockNever(),
    nip44DecryptRpc: mockNever(),
    nip04Encrypt: mockNever(),
    nip04Decrypt: mockNever(),
    parseNip46Request: mockNever(),
    nip46Response: mockNever(),
    isNip04Content: vi.fn<() => boolean>(() => false),
  } satisfies SignerWasm;
}

function fakeLog() {
  return {
    catchUp: mockNever(),
    appendDecision: vi.fn<PermissionLog["appendDecision"]>(unavailable),
    issueBunkerSecret: mockNever(),
    rotateEpoch: mockNever(),
  } satisfies PermissionLog;
}

test("decodeSharedRequest binds the exact envelope and hashes the wire method and params", () => {
  const job = claim();
  const wasm = fakeWasm(job);
  const plain = ' { "params": ["snow 雪", "line\\n"], "id": "r", "method": "future" } ';
  const binding = { request_key: hex(11), request_digest: hex(12) };
  const responseBinding = vi.fn<
    (account: string, signer: string, peer: string, text: string) => typeof binding
  >(() => binding);
  const key = { purpose: "signer", responseBinding, free() {} } as const;
  const parseNip46Request = vi.fn<SignerWasm["parseNip46Request"]>(() => ({
    id: "r",
    method: "unsupported",
  }));
  const context = {
    accountId,
    userKey,
    signerKey,
    wasm: { ...wasm, nip44DecryptNip46: () => plain, parseNip46Request },
  };
  const result = decodeSharedRequest(context, job, key);
  expect(responseBinding).toHaveBeenCalledExactlyOnceWith(accountId, signerKey, client, plain);
  expect(parseNip46Request).toHaveBeenCalledExactlyOnceWith(plain, userKey);
  expect(result).toEqual({
    binding,
    identity: { client, requestId: "r", requestHash: binding.request_digest, jobId },
    parsed: { id: "r", request: { id: "r", method: "unsupported" } },
    legacyHash: "3119df1bba95089230849cb2e8f3b89d094390b5bd2feef7aab040cfa43a878b",
    paramsHash: "e751108716438d2e1dea516833f597e3355b1230905158215da2e562c387485d",
  });
  responseBinding.mockImplementationOnce(() => {
    throw new Error("invalid binding envelope");
  });
  expect(() => decodeSharedRequest(context, job, key)).toThrow(NoReply);
  expect(parseNip46Request).toHaveBeenCalledOnce();
});

function mockApi(transport: typeof fetch): ApiClient {
  return new ApiClient(
    origin,
    1,
    { publicKey: hex(11), signRequest: () => "test authorization" },
    transport,
  );
}

async function expectReleased(job: JobClaim, wasm: ReturnType<typeof fakeWasm>): Promise<void> {
  const db = tab(freshFactory());
  const log = fakeLog();
  const calls: string[] = [];
  const api = mockApi((input) => {
    const path = new URL(typeof input === "string" ? input : origin).pathname;
    calls.push(path);
    if (path.endsWith("/claim")) return Promise.resolve(Response.json(job));
    if (path.endsWith("/release")) return Promise.resolve(new Response(null, { status: 204 }));
    return Promise.reject(new Error("An invalid claim must not reach steps or complete"));
  });
  const signer = new Signer({ api, accountId, userKey, signerKey, db, log, wasm });
  try {
    expect(
      await signer.handlePush({
        type: "job",
        account_id: accountId,
        job_id: jobId,
        deadline: job.deadline,
      }),
    ).toEqual({ kind: "released" });
    expect(calls).toEqual([`/v1/jobs/${jobId}/claim`, `/v1/jobs/${jobId}/release`]);
    expect(wasm.ecdhComplete).not.toHaveBeenCalled();
    expect(wasm.SigningRound.commit).not.toHaveBeenCalled();
    expect(log.catchUp).not.toHaveBeenCalled();
    expect(log.appendDecision).not.toHaveBeenCalled();
  } finally {
    db.close();
  }
}

test("releases a request with an invalid signature or event ID before deriving a conversation key", async () => {
  const job = claim();
  const wasm = fakeWasm(job);
  wasm.verifySignature.mockImplementationOnce(() => {
    throw new Error("invalid signature or ID");
  });
  await expectReleased(job, wasm);
  expect(wasm.verifySignature).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ pubkey: client, kind: 24133 }),
    client,
    eventId,
    job.request.event.sig,
  );
});

test.each([
  ["missing p tag", []],
  ["another p tag", [["p", userKey]]],
  [
    "multiple p tags",
    [
      ["p", signerKey],
      ["p", signerKey],
    ],
  ],
])("releases a request with %s without verifying it", async (_label, tags) => {
  const job = claim();
  job.request.event.tags = tags;
  const wasm = fakeWasm(job);
  await expectReleased(job, wasm);
  expect(wasm.verifySignature).not.toHaveBeenCalled();
});

test("releases a verified request with legacy NIP-04 content without log changes", async () => {
  const job = claim();
  job.request.event.content = "AAAA?iv=AAAA";
  const wasm = fakeWasm(job);
  wasm.isNip04Content.mockReturnValueOnce(true);
  await expectReleased(job, wasm);
  expect(wasm.isNip04Content).toHaveBeenCalledExactlyOnceWith(job.request.event.content);
});

function invalidClaims() {
  const both = claim();
  both.progress.user_signature = { event_id: eventId, sig: hex(8, 64) };
  const neither = claim();
  delete neither.user_commitment;
  const wrongJob = { ...claim(), job_id: hex(100) };
  const expired = claim();
  expired.lease.expires_at = 0;
  return [
    ["both an A commitment and signature", both],
    ["neither A commitment nor signature", neither],
    ["a different job ID", wrongJob],
    ["an expired lease", expired],
  ] as const;
}

test.each(invalidClaims())("releases a claim with %s before using WASM", async (_label, job) => {
  const wasm = fakeWasm(job);
  await expectReleased(job, wasm);
  expect(wasm.verifySignature).not.toHaveBeenCalled();
});

test.each([
  ["different ID", hex(66), false],
  ["invalid signature", eventId, true],
] as const)(
  "rejects progress.user_signature with %s without signing again",
  async (_label, id, verify) => {
    const job = claim();
    delete job.user_commitment;
    const progress: UserSignature = { event_id: id, sig: hex(8, 64) };
    job.progress.user_signature = progress;
    const wasm = fakeWasm(job);
    wasm.verifySignature.mockImplementationOnce(() => {
      throw new Error("invalid A signature");
    });
    const transport = vi.fn<typeof fetch>(unavailable);
    const db = tab(freshFactory());
    const draft = { pubkey: userKey, kind: 1, created_at: 0, tags: [], content: "draft" };
    const request: Nip46Request = { id: "sign", method: "sign_event", event: draft };
    try {
      const result = await perform(
        { wasm, db, userKey, jobs: new Jobs(mockApi(transport)) },
        job,
        request,
        [],
        () => [],
      );
      expect(result).toEqual({ error: "invalid_signature" });
      expect(wasm.verifySignature).toHaveBeenCalledTimes(Number(verify));
      expect(wasm.DeviceShare.open).not.toHaveBeenCalled();
      expect(wasm.SigningRound.commit).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  },
);

test("rejects a reused request ID when the verified decision's content digest differs", async () => {
  const log = fakeLog();
  const original: DecisionRecord = {
    kind: "decision",
    client,
    jobId,
    requestId: "same-id",
    requestHash: hex(13),
    decision: { kind: "allow" },
  };
  const proposed = { ...original, jobId: hex(14), requestHash: hex(15) };
  const snapshot: PermissionSnapshot = {
    head: { seq: 1, hash: hex(16) },
    anchor: new Uint8Array(),
    clients: new Map(),
    pending: new Map(),
    secrets: new Set(),
    currentRequest: unavailable,
  };
  const transport = vi.fn<typeof fetch>(unavailable);
  log.appendDecision.mockResolvedValueOnce({
    result: "tag_taken",
    seq: 1,
    collision: { kind: "record", record: original, matchedTags: [hex(17)] },
  });
  expect(await authorize(log, new Jobs(mockApi(transport)), snapshot, proposed)).toEqual({
    kind: "deny",
    reason: "request_id_reused",
  });
  expect(transport).not.toHaveBeenCalled();
});
