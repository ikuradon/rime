import { expect, test } from "vite-plus/test";
import type { ConfirmedHistory } from "../sync/shared-types.ts";
import { lastUsedOf } from "./client-usage.ts";

const client = "ab".repeat(32);

interface Use {
  at: number;
  method: string;
  mode?: "automatic" | "manual" | "replay";
  result?: "ok" | "denied" | "error";
  eventKind?: number;
}

function entry({ at, method, mode = "automatic", result = "ok", eventKind }: Use) {
  const history: ConfirmedHistory = {
    record: {
      kind: "job_history",
      jobId: at.toString(16).padStart(64, "0"),
      executionFence: 1,
      responseEventId: "00".repeat(32),
      jobDeadline: at + 60,
      client,
      display: { appName: "x", method, ...(eventKind === undefined ? {} : { eventKind }) },
      mode,
      result,
    },
    originSeq: at,
    author: "dd".repeat(32),
    createdAt: at,
    occurredAt: at,
    sessionApplied: true,
  };
  return [`${at}:${method}`, history] as const;
}

test("only signing and crypto count as use; control methods, replays and failures do not", () => {
  const used = lastUsedOf(
    new Map([
      entry({ at: 100, method: "sign_event", eventKind: 1 }),
      entry({ at: 150, method: "nip44_decrypt" }),
      entry({ at: 200, method: "ping" }),
      entry({ at: 210, method: "get_public_key" }),
      entry({ at: 220, method: "switch_relays" }),
      entry({ at: 230, method: "connect" }),
      entry({ at: 240, method: "sign_event", mode: "replay", eventKind: 7 }),
      entry({ at: 250, method: "sign_event", result: "denied", eventKind: 6 }),
      entry({ at: 260, method: "nip04_encrypt", result: "error" }),
    ]),
  );
  expect(used.get(client)).toEqual({ at: 150, method: "nip44_decrypt" });
});

test("no verified use means no value (shown as 記録なし)", () => {
  expect(lastUsedOf(new Map([entry({ at: 300, method: "ping" })])).has(client)).toBe(false);
  expect(lastUsedOf(new Map()).size).toBe(0);
});
