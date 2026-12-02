import { afterEach, expect, test, vi } from "vite-plus/test";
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
  const api = new ApiClient("https://api.rime.example", 1, signer, limited);
  await expect(api.request("GET", "/v1/devices")).rejects.toMatchObject({
    code: "rate_limited",
    retry_after_ms: 250,
    status: 429,
    message: "rate_limited",
  });
});

const origin = "https://api.rime.example";
const serverTime = 1_800_000_000;
const unauthorized = () => Response.json({ error: { code: "unauthorized" } }, { status: 401 });

function correction(final: () => Response) {
  const signed: Parameters<RequestSigner["signRequest"]>[0][] = [];
  const signer: RequestSigner = {
    publicKey: "00".repeat(32),
    signRequest(request) {
      signed.push({ ...request, body: request.body.slice() });
      return `request nonce=${request.nonce}`;
    },
  };
  let post = 0;
  const transport = vi.fn<typeof fetch>((url) => {
    if (url === `${origin}/v1/server`) {
      return Promise.resolve(
        Response.json({
          api_version: 1,
          server_version: "test",
          relay_url: "wss://api.rime.example/relay",
          vapid_public_key: "test",
          registration: "invite",
          server_time: serverTime,
        }),
      );
    }
    post += 1;
    return Promise.resolve(post === 1 ? unauthorized() : final());
  });
  return { api: new ApiClient(origin, 1, signer, transport), signed, transport };
}

afterEach(() => {
  vi.restoreAllMocks();
});

test("corrects the timestamp and signs the same bytes with a fresh nonce after unauthorized", async () => {
  vi.spyOn(Date, "now").mockReturnValue((serverTime - 80) * 1000);
  const { api, signed, transport } = correction(() => Response.json({ saved: true }));
  const original = new TextEncoder().encode('{"label":"端末"}');
  await expect(api.sendBytes("POST", "/v1/enrollments", original)).resolves.toEqual({
    saved: true,
  });
  expect(transport.mock.calls.map(([url]) => url)).toEqual([
    `${origin}/v1/enrollments`,
    `${origin}/v1/server`,
    `${origin}/v1/enrollments`,
  ]);
  expect(signed.map(({ ts }) => ts)).toEqual([BigInt(serverTime - 80), BigInt(serverTime)]);
  expect(signed[0]?.body).toEqual(signed[1]?.body);
  expect(signed[0]?.body).toEqual(original);
  expect(original.some((byte) => byte !== 0)).toBe(true);
  const sent = transport.mock.calls
    .map(([, options]) => options?.body)
    .filter((body) => body instanceof Uint8Array);
  expect(sent).toHaveLength(2);
  expect(sent.every((body) => body.every((byte) => byte === 0))).toBe(true);
  const nonce = signed[0]?.nonce;
  expect(nonce).toMatch(/^[a-f0-9]{32}$/u);
  expect(signed[1]?.nonce).not.toBe(nonce);
  expect(new Headers(transport.mock.calls[0]?.[1]?.headers).get("authorization")).not.toBe(
    new Headers(transport.mock.calls[2]?.[1]?.headers).get("authorization"),
  );
  expect(new Headers(transport.mock.calls[1]?.[1]?.headers).has("authorization")).toBe(false);
});

test("returns the second unauthorized without another retry", async () => {
  const { api, transport } = correction(unauthorized);
  await expect(api.request("GET", "/v1/devices")).rejects.toMatchObject({ code: "unauthorized" });
  expect(transport).toHaveBeenCalledTimes(3);
});

const headerSigner: RequestSigner = {
  publicKey: "00".repeat(32),
  signRequest: () => "test signature",
};
const noContent = () => Promise.resolve(new Response(null, { status: 204 }));

test("sends exactly 64 KiB, accepts 204, and rejects one byte over the limit", async () => {
  const transport = vi.fn<typeof fetch>(noContent);
  const api = new ApiClient(origin, 1, headerSigner, transport);
  await expect(
    api.sendBytes("POST", "/v1/enrollments", new Uint8Array(65_536)),
  ).resolves.toBeUndefined();
  await expect(
    api.sendBytes("POST", "/v1/enrollments", new Uint8Array(65_537)),
  ).rejects.toMatchObject({
    code: "body_too_large",
  });
  expect(transport).toHaveBeenCalledTimes(1);
});

test("rejects redirect and network failures without exposing request or signature material", async () => {
  const transport = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new TypeError("redirect with test signature and body"))
    .mockRejectedValueOnce(new Error("network with test signature and body"));
  const api = new ApiClient(origin, 1, headerSigner, transport);
  const request = () => api.request("POST", "/v1/enrollments", { label: "private body" });
  await expect(request()).rejects.toMatchObject({ code: "network", message: "network" });
  await expect(request()).rejects.toMatchObject({ code: "network", message: "network" });
  expect(transport.mock.calls[0]?.[1]?.redirect).toBe("error");
  expect(transport).toHaveBeenCalledTimes(2);
});

test("uses a fixed message when signing throws with private data", async () => {
  const signer: RequestSigner = {
    ...headerSigner,
    signRequest() {
      throw new Error("private signing text");
    },
  };
  const api = new ApiClient(origin, 1, signer, noContent);
  await expect(
    api.request("POST", "/v1/enrollments", { label: "private body" }),
  ).rejects.toMatchObject({
    code: "signing_failed",
    message: "signing_failed",
  });
});

test("requires an explicit protocol when constructing a client", () => {
  const host = origin;
  const construct = () => {
    // @ts-expect-error Each entry point must select a concrete API version.
    return new ApiClient(host);
  };
  expect(construct).toThrow("invalid_request");
  expect(() => {
    // @ts-expect-error An undefined value would hide a missing selection.
    return new ApiClient(host, undefined);
  }).toThrow("invalid_request");
});

test.each([
  { protocol: 1, header: null },
  { protocol: 2, header: "2" },
] as const)("keeps protocol $protocol through scoped API copies", async ({ protocol, header }) => {
  const signer = { publicKey: "00".repeat(32), signRequest: () => "test authorization" };
  const transport = vi.fn<typeof fetch>(() => Promise.resolve(Response.json({ records: [] })));
  const api = new ApiClient(origin, protocol, signer, transport)
    .withGuard(() => Promise.resolve())
    .withSignal(new AbortController().signal)
    .interruptOnAbort();
  await api.request("GET", "/v1/sync/records/after/0");
  expect(new Headers(transport.mock.calls[0]?.[1]?.headers).get("X-Rime-Protocol")).toBe(header);
});

test.each([
  { protocol: 1 as const, target: "/v1/sync/records" },
  { protocol: 2 as const, target: "/v1/sessions" },
  { protocol: 2 as const, target: "/v1/sync/epochs/1/parts" },
])("keeps a 409 on API $protocol $target without checking rules", async ({ protocol, target }) => {
  const transport = vi.fn<typeof fetch>(() =>
    Promise.resolve(Response.json({ error: { code: "conflict" } }, { status: 409 })),
  );
  const api = new ApiClient(
    origin,
    protocol,
    {
      publicKey: "00".repeat(32),
      signRequest: () => "test authorization",
    },
    transport,
  );
  await expect(api.request("POST", target, {})).rejects.toMatchObject({
    code: "conflict",
    status: 409,
  });
  expect(transport.mock.calls.map(([url]) => url)).toEqual([origin + target]);
});
