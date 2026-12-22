import { afterEach, expect, test, vi } from "vite-plus/test";
import { currentSyncRules } from "@rime/api-types";
import { bunkerDeadline, bunkerNow, bunkerSeconds } from "./bunker.ts";
import { checkpointState, readCheckpoint } from "./checkpoint.ts";
import { applyRecord, emptyState, type State } from "./state.ts";
import type { LogDecision, LogRecord, PermissionsV2 } from "./types.ts";
import { InvalidLog, isLogRecord } from "./wire.ts";

const author = "aa".repeat(32);
const secret = "5e".repeat(32);
const other = "6e".repeat(32);
const issuedAt = 1000;
const scope: PermissionsV2 = { signKinds: [1, 7], crypto: [] };
const issue = (id = secret, expiresAt = issuedAt + bunkerSeconds): LogRecord => ({
  kind: "issue_secret",
  secret: id,
  permissionsV2: scope,
  expiresAt,
});
const connect = (
  permissionsV2: PermissionsV2 = scope,
  id = secret,
): Extract<LogDecision, { kind: "decision" }> => ({
  kind: "decision",
  decision: { kind: "allow" },
  client: "11".repeat(32),
  jobId: "22".repeat(32),
  requestHash: "33".repeat(32),
  requestId: "connect",
  effect: { kind: "connect", permissionsV2 },
  consumeSecret: id,
});

function fold(state: State, seq: number, record: LogRecord, at = issuedAt): State {
  expect(isLogRecord(record, 2)).toBe(true);
  applyRecord(state, record, seq, at, author, 2);
  return state;
}
/** A server that says `at` now, and the time corrected with its answer. */
const server = (at: number) => [{ now: () => at }, { server_time: at }] as const;
/** The same after this device's clock moved by `by` since an earlier answer. */
const moved = (at: number, by: number) => [{ now: () => at + by }, { server_time: at }] as const;
const issued = () => fold(emptyState(), 1, issue());

afterEach(() => {
  vi.useRealTimers();
});

test("every device refuses a use outside the chosen scope, a second use and a longer life", () => {
  expect(() => fold(issued(), 2, connect({ signKinds: [0, 1], crypto: [] }))).toThrow(InvalidLog);
  expect(() =>
    fold(
      issued(),
      2,
      connect({ signKinds: [], crypto: [{ method: "nip44_decrypt", peer: author }] }),
    ),
  ).toThrow(InvalidLog);
  const used = fold(issued(), 2, connect({ signKinds: [7], crypto: [] }));
  expect(() => fold(used, 3, { ...connect(), requestId: "again", jobId: "44".repeat(32) })).toThrow(
    InvalidLog,
  );
  expect(() => fold(emptyState(), 1, issue(secret, issuedAt + bunkerSeconds + 1))).toThrow(
    InvalidLog,
  );
});

test("a new URI, a cancellation and the deadline each end the old one, also after a checkpoint", () => {
  expect(() => fold(fold(issued(), 2, issue(other)), 3, connect())).toThrow(InvalidLog);
  expect(() => fold(fold(issued(), 2, { kind: "cancel_secret", secret }), 3, connect())).toThrow(
    InvalidLog,
  );
  // A record that merely shows the time has passed is enough: no later clock brings the secret back.
  const late = fold(issued(), 2, { kind: "cancel_secret", secret: other }, issuedAt + 600);
  expect(() => fold(late, 3, connect(), issuedAt)).toThrow(InvalidLog);

  const restored = readCheckpoint(
    {
      state: checkpointState(issued(), [], 3),
      provisionalCount: 0,
      provisionalAt: () => {},
    },
    { seq: 1, hash: "11".repeat(32) },
    undefined,
    currentSyncRules().rules_id,
  );
  expect(restored.bunker).toEqual({
    secret,
    permissions: scope,
    expiresAt: issuedAt + bunkerSeconds,
    author,
  });
  expect(() => fold(restored, 2, connect({ signKinds: [0], crypto: [] }))).toThrow(InvalidLog);
});

test("neither clock can lengthen a URI or bring back an expired one", () => {
  vi.useFakeTimers({ toFake: ["Date"], now: issuedAt * 1000 });
  // A server that is ahead when the URI is made, and one that goes back afterwards.
  expect(bunkerDeadline(...server(issuedAt + 9000))).toBe(issuedAt + bunkerSeconds);
  vi.setSystemTime((issuedAt + bunkerSeconds) * 1000);
  expect(bunkerNow(...server(issuedAt))).toBe(issuedAt + bunkerSeconds);
  // The same for this device's clock.
  expect(bunkerDeadline(...server(issuedAt))).toBe(issuedAt + bunkerSeconds);
  vi.setSystemTime(issuedAt * 1000);
  expect(bunkerNow(...server(issuedAt + bunkerSeconds))).toBe(issuedAt + bunkerSeconds);
  // The time corrected with an earlier answer moves together with this device's clock; the new answer does not.
  expect(bunkerNow(...moved(issuedAt + bunkerSeconds, -30))).toBe(issuedAt + bunkerSeconds);
  vi.setSystemTime((issuedAt + 30) * 1000);
  expect(bunkerDeadline(...moved(issuedAt, 30))).toBe(issuedAt + bunkerSeconds);
});
