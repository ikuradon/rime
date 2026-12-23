import { expect, test } from "vite-plus/test";
import { apiEndpoint } from "../api/api-origin.ts";
import { ApiClient } from "../api/client.ts";
import { recoveryOrigins } from "./recovery-origin.ts";

const APP = "https://app.example.com";
const KIT = "https://kit.example.com";
const API = "https://api.example.com";

test("the API origin comes from the build alone, and an unset one keeps the page's own origin", () => {
  expect(recoveryOrigins(APP, KIT).apiOrigin).toBeNull();
  expect(recoveryOrigins(APP, KIT, API).apiOrigin).toBe(API);

  expect(apiEndpoint(APP, APP, null)).toEqual({ origin: APP });
  // A self-hosted app whose build does not name its origin, and the development proxy.
  expect(apiEndpoint(APP, "https://localhost:8443", null)).toEqual({ origin: APP });
  const dev = "http://localhost:5173";
  expect(apiEndpoint(dev, APP, null)).toEqual({ origin: APP, requestOrigin: dev });

  for (const page of [APP, dev]) expect(apiEndpoint(page, APP, API)).toEqual({ origin: API });
});

test.each([
  ["empty", ""],
  ["a wildcard", "*"],
  ["a wildcard host", "https://*.example.com"],
  ["a second CSP directive", "https://x.example.com;upgrade-insecure-requests"],
  ["a comma in the host", "https://x.example.com,y.example.com"],
  ["a second value", "https://x.example.com https://y.example.com"],
  ["a quote in the host", "https://x'.example.com"],
  ["an underscore in the host", "https://x_y.example.com"],
  ["an empty label", "https://x..example.com"],
  ["a leading hyphen", "https://-x.example.com"],
  ["a trailing dot", "https://x.example.com."],
  ["an IPv6 host", "https://[::1]"],
  ["a host over 253 bytes", `https://${"x.".repeat(126)}xx`],
  ["port 0", "https://x.example.com:0"],
  ["a port over 65535", "https://x.example.com:65536"],
  ["a wildcard port", "https://x.example.com:*"],
  ["the default port", "https://x.example.com:443"],
  ["a port with a leading zero", "https://x.example.com:08443"],
  ["upper case", "https://X.example.com"],
  ["plain HTTP", "http://x.example.com"],
  ["a user name", "https://user@x.example.com"],
  ["a path", "https://x.example.com/v1"],
  ["a trailing slash", "https://x.example.com/"],
])("the build fails when the app, kit or API origin is %s", (_name, value) => {
  expect(() => recoveryOrigins(value, KIT, API)).toThrow("PUBLIC_RIME_WEB_ORIGIN");
  expect(() => recoveryOrigins(APP, value, API)).toThrow("PUBLIC_RIME_KIT_ORIGIN");
  expect(() => recoveryOrigins(APP, KIT, value)).toThrow("PUBLIC_RIME_API_ORIGIN");
});

test("the build fails when the kit shares its origin with the app or the API", () => {
  expect(() => recoveryOrigins(KIT, KIT, API)).toThrow("must differ");
  expect(() => recoveryOrigins(APP, KIT, KIT)).toThrow("must differ");
});

test.each([
  "https://api.example.com:8443",
  "https://xn--r8jz45g.example.com",
  "https://127.0.0.1:4513",
  "http://localhost:8080",
])("the build and the API client both take %s", (api) => {
  expect(recoveryOrigins(APP, KIT, api).apiOrigin).toBe(api);
  expect(new ApiClient(api, 2).origin).toBe(api);
});
