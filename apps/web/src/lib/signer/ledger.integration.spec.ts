import type { JobOutcome } from "@rime/api-types";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { available, launchDeviceServer, requestUrl } from "../account/integration-support.ts";
import { opId } from "../api/index.ts";
import {
  append,
  current,
  decision,
  dispose,
  owner,
  pair,
  permissions,
  rotate,
  rotationVersion,
} from "../sync/integration-support.ts";
import { Jobs } from "./jobs.ts";
import { permissionsFor } from "./ledger.ts";

let server: Awaited<ReturnType<typeof launchDeviceServer>>;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(4);
}, 15_000);
afterAll(async () => {
  await server?.close();
});

async function devicesFor(index: number) {
  const writer = await owner(server, index);
  try {
    await rotate(writer.log, await rotationVersion(writer.log, writer.key.publicKey));
    const reader = await pair(server, writer.account, writer, (await current(writer.log)).anchor);
    try {
      await rotate(writer.log, await rotationVersion(writer.log, writer.key.publicKey));
      return { writer, reader };
    } catch (error) {
      dispose(reader);
      throw error;
    }
  } catch (error) {
    dispose(writer);
    throw error;
  }
}

function latest(
  jobs: Map<string, JobOutcome>,
  observed: string[],
  before?: (jobId: string) => Promise<void>,
): typeof fetch {
  return async (input) => {
    const id = new URL(requestUrl(input)).pathname.split("/").at(-2);
    if (id === undefined) throw new Error("Missing job ID");
    observed.push(id);
    await before?.(id);
    const reply = jobs.get(id);
    if (reply === undefined) throw new Error("Unexpected job");
    return Response.json(reply);
  };
}

type State = JobOutcome["state"];
function outcome(job_id: string, state: State, session_applied: boolean): JobOutcome {
  return { job_id, state, session_applied };
}

test.skipIf(!available).each([
  [
    "confirms the original position from J2 after the completing device stops",
    0,
    "completed",
    true,
  ],
  ["cancels when J2 is closed", 1, "closed", false],
  ["cancels when J2 completed without applying the session", 2, "completed", false],
] as const)(
  "%s",
  async (_label, index, state, applied) => {
    const { writer, reader } = await devicesFor(index);
    try {
      const prior = decision(reader.key.publicKey, "retry-connect", {
        kind: "connect",
        permissions,
      });
      const next = { ...prior, kind: "retry" as const, previousJobId: prior.jobId, jobId: opId() };
      await append(writer.log, prior);
      await append(writer.log, {
        kind: next.kind,
        client: next.client,
        requestId: next.requestId,
        requestHash: next.requestHash,
        previousJobId: next.previousJobId,
        jobId: next.jobId,
      });
      const observed: string[] = [];
      const transport = latest(
        new Map([
          [prior.jobId, outcome(prior.jobId, "closed", false)],
          [next.jobId, outcome(next.jobId, state, applied)],
        ]),
        observed,
      );
      const api = server.signed(reader.key, transport);
      const snapshot = await permissionsFor(
        reader.log,
        new Jobs(api),
        0,
        decision(prior.client, "next-rpc"),
      );
      expect(observed).toEqual([next.jobId]);
      expect(snapshot.pending.has(prior.jobId)).toBe(false);
      expect(Boolean(snapshot.clients.get(prior.client)?.connected)).toBe(applied);
      expect(snapshot.currentRequest(prior.client, prior.requestId)).toMatchObject({
        currentJobId: next.jobId,
        previousJobIds: [prior.jobId],
      });
    } finally {
      dispose(reader, writer);
    }
  },
  30_000,
);

test.skipIf(!available)(
  "rechecks the successor when a verified head moves before cancellation",
  async () => {
    const { writer, reader } = await devicesFor(3);
    try {
      const prior = decision(reader.key.publicKey, "raced-connect", {
        kind: "connect",
        permissions,
      });
      const successor = opId();
      await append(writer.log, prior);
      const observed: string[] = [];
      const transport = latest(
        new Map([
          [prior.jobId, outcome(prior.jobId, "closed", false)],
          [successor, outcome(successor, "completed", true)],
        ]),
        observed,
        async (id) => {
          // oxlint-disable-next-line vitest/no-conditional-in-test -- inject the retry while J1's read is in flight
          if (id === prior.jobId) {
            await append(writer.log, {
              kind: "retry",
              client: prior.client,
              requestId: prior.requestId,
              requestHash: prior.requestHash,
              previousJobId: prior.jobId,
              jobId: successor,
            });
          }
        },
      );
      const jobs = new Jobs(server.signed(reader.key, transport));
      const snapshot = await permissionsFor(
        reader.log,
        jobs,
        0,
        decision(prior.client, "next-rpc"),
      );
      expect(observed).toEqual([prior.jobId, successor]);
      expect(snapshot.pending.has(prior.jobId)).toBe(false);
      expect(snapshot.clients.get(prior.client)?.connected).toBe(true);
    } finally {
      dispose(writer, reader);
    }
  },
  30_000,
);
