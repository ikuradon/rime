// oxlint-disable import/max-dependencies, eslint/max-lines-per-function -- This fixture runs the real resume entry points with browser storage and locks.
import type { ClientSession } from "@rime/api-types";
import { ApiClient } from "../../lib/api/index.ts";
import type { LogDecision, PermissionLog } from "../../lib/sync/index.ts";
import { resumeApprovals } from "../../lib/ui/client-approval.ts";
import { resumeLogouts } from "../../lib/ui/client-logout.ts";
import { OnceRefused, readMarks, targetKey } from "../../lib/ui/client-once.ts";
import { writeCopy } from "../../lib/ui/client-pending.ts";
import {
  clientBasis,
  recheckClient,
  resumeClientMark,
  withClientResumes,
  withClientSection,
} from "../../lib/ui/client-send-gate.ts";
import type { ClientRow } from "../../lib/ui/clients.ts";
import { SEND_PREFIX } from "../../lib/ui/send-gate-store.ts";

const accountId = "12".repeat(32);
const signerKey = "34".repeat(32);
const client = "56".repeat(32);
const device = "78".repeat(32);
const operationId = "ab".repeat(32);
const head = { seq: 4, hash: "90".repeat(32) };
const applied = { seq: 5, hash: "91".repeat(32) };
const permissions = { methods: [], kinds: [] };
const approval = {
  kind: "approve_session",
  client,
  operationId,
  expectedGeneration: 7,
  effect: { kind: "unblock", permissions },
} as const satisfies LogDecision;
const confirm = { kind: "confirm_session", operationId } as const;

/** One document's log and session responses. Only the IndexedDB state and locks are shared. */
export function harnessSavedClients() {
  let session: ClientSession = {
    client_key: client,
    signer_key: signerKey,
    state: "known",
    generation: 7,
    updated_at: 17,
    updated_by: device,
  };
  let listed: Awaited<ReturnType<typeof clientBasis>> | undefined;
  let attempted: LogDecision["kind"] | undefined;
  let landed: LogDecision | undefined;
  let hold = false;
  const ends: unknown[] = [];
  const log: PermissionLog = {
    catchUp: () =>
      Promise.resolve({
        result: "current",
        snapshot: {
          head: landed === undefined ? head : applied,
          anchor: new Uint8Array(),
          clients: new Map(),
          pending:
            landed === undefined
              ? new Map([[operationId, { originSeq: 4, record: approval }]])
              : new Map(),
          secrets: new Set(),
          connectionSeq: () => 4,
          currentRequest: () => {},
          successorOf: (before) =>
            landed !== undefined && before.seq === head.seq && before.hash === head.hash
              ? { kind: "record", seq: 5, record: landed }
              : undefined,
        },
      }),
    appendDecision: (_, record) => {
      attempted = record.kind;
      if (hold) return new Promise(() => {});
      landed = record;
      return Promise.resolve({ result: "appended", seq: 5 });
    },
    issueBunkerSecret: () => Promise.resolve({ result: "invalid_secret" }),
    rotateEpoch: () => Promise.resolve({ result: "invalid_request", reason: "snapshot" }),
  };
  const api = new ApiClient(
    "http://127.0.0.1",
    1,
    { publicKey: device, signRequest: () => "test" },
    (url, init) => {
      if (typeof url === "string" && url.endsWith("/v1/sessions/end")) {
        const body = init?.body;
        if (!(body instanceof Uint8Array)) throw new TypeError("No signed end request body");
        ends.push(JSON.parse(new TextDecoder().decode(body)));
        session = { ...session, state: "logged_out", generation: session.generation + 1 };
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(Response.json({ sessions: [session] }));
    },
  );
  const settings = withClientResumes({ accountId, signerKey, log, api });
  const read = () =>
    Promise.resolve({
      client,
      connected: true,
      blocked: false,
      permissions,
      session,
      connectionSeq: 4,
      logoutPending: true,
      startBasis: 0,
    } satisfies ClientRow);
  const recheck = () => recheckClient(settings, client, read);

  return {
    async show() {
      listed = await clientBasis(accountId);
    },
    resume(kind: "approval" | "logout") {
      hold = true;
      if (kind === "approval") {
        writeCopy(settings, {
          v: 2,
          operationId,
          accountId,
          signerKey,
          deviceKey: device,
          client,
          expectedGeneration: 7,
          kind: "unblock",
          permissions,
          stage: "confirm",
          provisionalSeq: 4,
          provisionalFrom: "log",
        });
        void resumeApprovals(settings);
      } else {
        localStorage.setItem(
          `rime.pending-logout:${accountId}:${signerKey}:${operationId}`,
          JSON.stringify({
            operationId,
            client,
            generation: 7,
            updatedAt: 17,
            updatedBy: device,
            connectionSeq: 4,
          }),
        );
        void resumeLogouts(settings);
      }
    },
    attempted: () => attempted,
    marks: () => readMarks(accountId),
    whenReleased: () =>
      navigator.locks.request(
        `${SEND_PREFIX}client:${targetKey(accountId, client)}`,
        { mode: "shared" },
        () => {},
      ),
    fresh: () =>
      withClientSection(settings, client, (_, begin) => begin(listed)).then(
        () => "allowed",
        (error: unknown) => {
          if (error instanceof OnceRefused) return error.reason;
          throw error;
        },
      ),
    observeApproval() {
      landed = confirm;
    },
    recheck,
    async recoverLogout() {
      const { pending } = await recheck();
      const [view] = pending;
      if (view === undefined) throw new Error("No saved logout attempt");
      await resumeClientMark(settings, view);
      return ends;
    },
  };
}
