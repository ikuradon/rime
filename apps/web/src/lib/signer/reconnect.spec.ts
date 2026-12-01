import type { ClientSession } from "@rime/api-types";
import { expect, test, vi } from "vite-plus/test";
import { ApiClient } from "../api/index.ts";
import type { Nip46Request } from "../policy/index.ts";
import { Jobs } from "./jobs.ts";
import type { DecisionRecord } from "./ledger.ts";
import { activeSession, confirmsSession } from "./reconnect.ts";
import { NoReply } from "./request.ts";

const signer = "aa".repeat(32);
const client = "bb".repeat(32);
const other = "cc".repeat(32);
const connected = { connected: true, blocked: false, permissions: { methods: [], kinds: [] } };
const session: ClientSession = {
  signer_key: signer,
  client_key: client,
  state: "known",
  generation: 3,
  updated_at: 10,
  updated_by: other,
};

test.each([
  ["the same B and C", session, 3, true],
  ["another B", { ...session, signer_key: other }, 0, false],
  ["another C", { ...session, client_key: other }, 0, false],
  ["logged out", { ...session, state: "logged_out" }, 3, false],
  ["blocked", { ...session, state: "blocked" }, 3, false],
] as const)("checks the account session row for %s", async (_label, row, generation, expected) => {
  const jobs = new Jobs(new ApiClient("https://rime.example", 1));
  vi.spyOn(jobs.api, "request").mockResolvedValue({ sessions: [row] });
  const snapshot = { clients: new Map([[client, connected]]) };
  await expect(
    activeSession(jobs, { client_generation: generation }, snapshot, signer, client),
  ).resolves.toBe(expected);
});

test("rejects a stale claim and requires connected grants", async () => {
  const jobs = new Jobs(new ApiClient("https://rime.example", 1));
  const request = vi.spyOn(jobs.api, "request").mockResolvedValue({ sessions: [session] });
  const job = { client_generation: 2 };
  await expect(
    activeSession(jobs, job, { clients: new Map([[client, connected]]) }, signer, client),
  ).rejects.toBeInstanceOf(NoReply);
  request.mockClear();
  await expect(activeSession(jobs, job, { clients: new Map() }, signer, client)).resolves.toBe(
    false,
  );
  expect(request).not.toHaveBeenCalled();
});

test("a block in the permission log rules out confirmation even with a known server row", async () => {
  const jobs = new Jobs(new ApiClient("https://rime.example", 1));
  const request = vi.spyOn(jobs.api, "request").mockResolvedValue({ sessions: [session] });
  const snapshot = { clients: new Map([[client, { ...connected, blocked: true }]]) };
  await expect(
    activeSession(jobs, { client_generation: 3 }, snapshot, signer, client),
  ).resolves.toBe(false);
  expect(request).not.toHaveBeenCalled();
});

test("only effect-free, allowed connect decisions confirm a session", () => {
  const request: Nip46Request = {
    id: "connect",
    method: "connect",
    signer,
    secret: null,
    requestedPermissions: null,
    metadata: null,
  };
  const decision: DecisionRecord = {
    kind: "decision",
    jobId: other,
    client,
    requestId: request.id,
    requestHash: other,
    decision: { kind: "allow" },
  };
  expect(confirmsSession(request, decision)).toBe(true);
  expect(confirmsSession(undefined, decision)).toBe(false);
  expect(confirmsSession({ id: request.id, method: "ping" }, decision)).toBe(false);
  expect(
    confirmsSession(request, { ...decision, decision: { kind: "deny", reason: "blocked" } }),
  ).toBe(false);
  expect(
    confirmsSession(request, {
      ...decision,
      effect: { kind: "connect", permissions: connected.permissions },
    }),
  ).toBe(false);
});
