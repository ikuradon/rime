import { expect, test } from "vite-plus/test";
import { ApiClient } from "../api/index.ts";
import { devices, pendingEnrollments } from "./index.ts";
import { checked, isBundle, isTicket } from "./responses.ts";

const key = "11".repeat(32);
function apiWith(reply: object): ApiClient {
  return new ApiClient(
    "https://rime.example",
    1,
    { publicKey: key, signRequest: () => "test signature" },
    () => Promise.resolve(Response.json(reply)),
  );
}

test("rejects malformed member and pending-enrollment responses as invalid_response", async () => {
  await expect(
    devices(apiWith({ account_id: key, user_key: key, signer_key: key, devices: [{}] })),
  ).rejects.toMatchObject({ code: "invalid_response" });
  await expect(
    pendingEnrollments(
      apiWith({
        enrollments: [{ enrollment_id: key, purpose: "user", expires_at: 1, bundle_ready: "true" }],
      }),
    ),
  ).rejects.toMatchObject({ code: "invalid_response" });
});

test("rejects missing enrollment and bundle material before calling wasm", () => {
  expect(() =>
    checked(
      {
        enrollment_id: key,
        account_id: key,
        purpose: "user",
        expires_at: 1,
        start: { kind: "reshare", group_key: key },
      },
      isTicket,
    ),
  ).toThrow("invalid_response");
  expect(() =>
    checked(
      { enrollment_id: key, from_server: "AQ", sealed_from_source: { v: 1, sender_key: key } },
      isBundle,
    ),
  ).toThrow("invalid_response");
});
