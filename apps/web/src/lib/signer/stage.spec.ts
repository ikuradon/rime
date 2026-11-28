/* oxlint-disable eslint/max-lines-per-function, typescript/strict-void-return -- 試験: 段階の通知の収集 */
/* oxlint-disable typescript/no-unsafe-type-assertion -- 試験: 署名器の差し替え（fake）の通信 */
import { describe, expect, it } from "vite-plus/test";
import { ApiClient } from "../api/index.ts";
import { freshFactory, hex, tab } from "../storage/test-support.ts";
import { Signer, type SignerWasm } from "./index.ts";
import type { JobStage } from "./stage.ts";

const accountId = hex(4);
const jobId = hex(5);
const message = { type: "job", job_id: jobId, account_id: accountId, deadline: 5000 } as const;

function reply(status: number, body: unknown): typeof fetch {
  return () => Promise.resolve(Response.json(body, { status }));
}

function signer(transport: typeof fetch, protocol: 1 | 2, stages: [JobStage, string][]) {
  const api = new ApiClient(
    "https://rime.example",
    { publicKey: hex(11), signRequest: () => "test authorization" },
    transport,
    "https://rime.example",
    protocol,
  );
  return new Signer({
    api,
    accountId,
    userKey: hex(3),
    signerKey: hex(2),
    db: tab(freshFactory()),
    log: {} as never,
    wasm: {} as SignerWasm,
    stage: (stage, id) => stages.push([stage, id]),
  });
}

describe("stage notifications from the real Signer", () => {
  it("legacy: a lease held elsewhere is released; an unexpected failure is failed and rethrown", async () => {
    const held: [JobStage, string][] = [];
    await signer(reply(409, { error: { code: "conflict" } }), 1, held).handlePush(message);
    expect(held).toEqual([["released", jobId]]);
    const broken: [JobStage, string][] = [];
    await expect(
      signer(reply(500, { error: { code: "internal" } }), 1, broken).handlePush(message),
    ).rejects.toThrow("internal");
    expect(broken).toEqual([["failed", jobId]]);
  });

  it("legacy: an inconsistent claim is claimed, then released", async () => {
    const stages: [JobStage, string][] = [];
    const result = await signer(reply(200, { job_id: jobId }), 1, stages).handlePush(message);
    expect(result).toEqual({ kind: "released" });
    expect(stages).toEqual([
      ["claimed", jobId],
      ["released", jobId],
    ]);
  });

  it("shared: a closed job is released; an unexpected failure is failed and rethrown", async () => {
    const outcome = { job_id: jobId, state: "open" } as never;
    const closed: [JobStage, string][] = [];
    const first = await signer(
      reply(409, { error: { code: "job_closed" } }),
      2,
      closed,
    ).handleShared(outcome);
    expect(first).toEqual({ kind: "released" });
    expect(closed).toEqual([["released", jobId]]);
    // 別の端末が lease を持っている（conflict）のは失敗ではない。例外はそのまま出る。
    const contended: [JobStage, string][] = [];
    await expect(
      signer(reply(409, { error: { code: "conflict" } }), 2, contended).handleShared(outcome),
    ).rejects.toThrow("conflict");
    expect(contended).toEqual([["released", jobId]]);
    const broken: [JobStage, string][] = [];
    await expect(
      signer(reply(500, { error: { code: "internal" } }), 2, broken).handleShared(outcome),
    ).rejects.toThrow("internal");
    expect(broken).toEqual([["failed", jobId]]);
  });

  it("a throwing observer never changes the result", async () => {
    const api = new ApiClient(
      "https://rime.example",
      { publicKey: hex(11), signRequest: () => "test authorization" },
      reply(409, { error: { code: "conflict" } }),
      "https://rime.example",
      1,
    );
    const quiet = new Signer({
      api,
      accountId,
      userKey: hex(3),
      signerKey: hex(2),
      db: tab(freshFactory()),
      log: {} as never,
      wasm: {} as SignerWasm,
      stage: () => {
        throw new Error("observer exploded");
      },
    });
    await expect(quiet.handlePush(message)).resolves.toEqual({ kind: "ignored" });
  });
});
