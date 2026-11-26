import { expect, test } from "vite-plus/test";
import { ApiClient, type RequestSigner } from "./index.ts";

const limited: typeof fetch = () =>
  Promise.resolve(
    Response.json(
      { error: { code: "rate_limited", message: "arbitrary server text", retry_after_ms: 250 } },
      { status: 429 },
    ),
  );

test("returns server error codes and retry delays with a fixed error message", async () => {
  const signer: RequestSigner = {
    publicKey: "00".repeat(32),
    signRequest: () => "test authorization",
  };
  const api = new ApiClient("https://api.rime.example", signer, limited);
  await expect(api.request("GET", "/v1/devices")).rejects.toMatchObject({
    code: "rate_limited",
    retry_after_ms: 250,
    status: 429,
    message: "rate_limited",
  });
});
