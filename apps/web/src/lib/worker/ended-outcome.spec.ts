/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-assignment, typescript/no-unsafe-type-assertion -- 実 Signer・実 ClockedApi の U7 の試験 */
import { describe, expect, it } from "vite-plus/test";
import { Signer, type SignerWasm } from "../signer/index.ts";
import { freshFactory, hex, tab } from "../storage/test-support.ts";
import { ServerClock } from "./clock.ts";
import { ClockedApi } from "./clocked-api.ts";
import { setup } from "./handler-support.ts";

const accountId = hex(4);
const jobId = hex(5);
const origin = "https://rime.example";
const message = { type: "job", job_id: jobId, account_id: accountId, deadline: 5000 } as const;

function realSigner(transport: typeof fetch, clock: ServerClock) {
  const api = new ClockedApi(
    clock,
    origin,
    1,
    { publicKey: hex(11), signRequest: () => "test authorization" },
    transport,
    origin,
    jobId,
  );
  const signer = new Signer({
    api,
    accountId,
    userKey: hex(3),
    signerKey: hex(2),
    db: tab(freshFactory()),
    log: {} as never,
    wasm: {} as SignerWasm,
  });
  return { api, signer };
}

const replies: Record<string, () => Response> = {
  completed: () => Response.json({ job_id: jobId, state: "completed", session_applied: false }),
  closed: () => Response.json({ job_id: jobId, state: "closed", session_applied: false }),
  open: () => Response.json({ job_id: jobId, state: "open", session_applied: false }),
  unreachable: () => Response.json({ error: { code: "internal" } }, { status: 500 }),
};

/** claim は 410 job_closed。GET outcome は指定の応答（state か、取れない）。 */
const ended =
  (outcome: keyof typeof replies): typeof fetch =>
  (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const routes: Record<string, () => Response> = {
      outcome: replies[outcome] ?? (() => new Response(null, { status: 500 })),
    };
    const route = routes[new URL(url).pathname.split("/").at(-1) ?? ""];
    return Promise.resolve(
      route?.() ?? Response.json({ error: { code: "job_closed" } }, { status: 410 }),
    );
  };

async function runEnded(outcome: "completed" | "closed" | "open" | "unreachable") {
  const clock = new ServerClock();
  clock.set(1000, Date.now());
  const real = realSigner(ended(outcome), clock);
  const env = setup({
    session: () => ({
      handlePush: (m) => real.signer.handlePush(m),
      jobEnded: () => real.api.jobEnded,
      outcome: () => real.api.outcome(jobId),
    }),
  });
  await env.handler.handle(message);
  return env;
}

describe("U7 with the real Signer: decided only when success is confirmed", () => {
  it("U7: claim 410 + outcome completed (another device finished it): closed{decided} before the unlock, notice cleared, late get gets nothing", async () => {
    const env = await runEnded("completed");
    expect(env.approval).toEqual([
      { type: "approval.closed", accountId, jobId, reason: "decided" },
    ]);
    expect(env.log.indexOf("channel:approval.closed")).toBeLessThan(env.log.indexOf("unlock"));
    expect(env.closed).toEqual([`rime-job:${accountId}:${jobId}`]);
    env.approval.length = 0;
    env.handler.receiveApproval({ type: "approval.get", accountId, jobId });
    expect(env.approval).toEqual([]);
  });

  it("U7: claim 410 + outcome closed (ended without completing): closed{expired}, never decided", async () => {
    const env = await runEnded("closed");
    expect(env.approval).toEqual([
      { type: "approval.closed", accountId, jobId, reason: "expired" },
    ]);
  });

  it.each(["open", "unreachable"] as const)(
    "U7: claim 410 but outcome %s: only 'ended' is known, so nothing claims success (released; the page watches the outcome)",
    async (outcome) => {
      const env = await runEnded(outcome);
      expect(env.approval.map((m) => m.type)).toEqual(["approval.released"]);
    },
  );
});
