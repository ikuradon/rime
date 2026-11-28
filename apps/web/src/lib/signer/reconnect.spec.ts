import type { ClientSession } from "@rime/api-types";
import { expect, test, vi } from "vite-plus/test";
import { ApiClient } from "../api/index.ts";
import { Jobs } from "./jobs.ts";
import { activeSession } from "./reconnect.ts";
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
  const jobs = new Jobs(new ApiClient("https://rime.example"));
  vi.spyOn(jobs.api, "request").mockResolvedValue({ sessions: [row] });
  const snapshot = { clients: new Map([[client, connected]]) };
  await expect(
    activeSession(jobs, { client_generation: generation }, snapshot, signer, client),
  ).resolves.toBe(expected);
});

test("rejects a stale claim and requires connected grants", async () => {
  const jobs = new Jobs(new ApiClient("https://rime.example"));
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
