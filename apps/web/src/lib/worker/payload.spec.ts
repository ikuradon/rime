import { describe, expect, it } from "vite-plus/test";
import { parsePushMessage } from "./payload.ts";

const id = "ab".repeat(32);

describe("parsePushMessage", () => {
  it.each([
    { type: "job", job_id: id, account_id: id, deadline: 5 },
    { type: "job", job_id: id, account_id: id, deadline: 5, lane: "0".repeat(64) },
    { type: "enrollment", enrollment_id: id },
    { type: "devices_changed", account_id: id },
    { type: "sync", account_id: id, head: 0 },
    { type: "revoked", account_id: id, device_key: id },
  ])("accepts %j and returns only the known fields", (message) => {
    expect(parsePushMessage({ ...message, extra: "x" })).toEqual(message);
  });

  it.each([null, 7, "", "short", "AB".repeat(32), { app: id }])(
    "keeps a request whose lane it cannot read (%j)",
    (lane) => {
      const message = { type: "job", job_id: id, account_id: id, deadline: 5 };
      expect(parsePushMessage({ ...message, lane })).toEqual(message);
    },
  );

  it.each([
    null,
    "job",
    [],
    { type: "job", job_id: "short", account_id: id, deadline: 5 },
    { type: "job", job_id: id, account_id: id, deadline: -1 },
    { type: "sync", account_id: id, head: 1.5 },
    { type: "revoked", account_id: id },
    { type: "other" },
  ])("rejects %j", (data) => {
    expect(parsePushMessage(data)).toBeNull();
  });
});
