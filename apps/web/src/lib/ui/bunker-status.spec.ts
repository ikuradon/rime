import { expect, test } from "vite-plus/test";
import type { Pairing } from "../sync/types.ts";
import { bunkerStatus } from "./bunker-status.ts";

const secret = "5e".repeat(32);
const bunker = {
  secret,
  permissions: { signKinds: [], crypto: [] },
  expiresAt: 1600,
  author: "aa".repeat(32),
};
const pairing: Pairing = {
  client: "11".repeat(32),
  jobId: "22".repeat(32),
  permissions: bunker.permissions,
  state: "connected",
};

test("the sheet says only what the verified log shows about its own URI", () => {
  expect(bunkerStatus({ bunker }, secret, 1000)).toEqual({
    kind: "waiting",
    expiresAt: 1600,
    remaining: 600,
  });
  expect(bunkerStatus({ bunker }, secret, 1600).kind).toBe("expired");
  // The log has already dropped it, or holds a newer URI.
  expect(bunkerStatus({}, secret, 1600, 1600).kind).toBe("expired");
  expect(bunkerStatus({}, secret, 1200, 1600).kind).toBe("gone");
  expect(bunkerStatus({ bunker }, "6e".repeat(32), 1000).kind).toBe("gone");
  const seen = (state: Pairing["state"]) => ({ pairing: () => ({ ...pairing, state }) });
  expect(bunkerStatus(seen("pending"), secret, 1000).kind).toBe("connecting");
  expect(bunkerStatus(seen("connected"), secret, 1000)).toEqual({ kind: "connected", pairing });
  expect(bunkerStatus(seen("ended"), secret, 1000).kind).toBe("gone");
});
