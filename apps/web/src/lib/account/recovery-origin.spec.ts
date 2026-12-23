import { expect, test } from "vite-plus/test";
import { apiEndpoint } from "../api/api-origin.ts";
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
  ["plain HTTP", "http://api.example.com"],
  ["a path", "https://api.example.com/v1"],
  ["a trailing slash", "https://api.example.com/"],
  ["the kit origin", KIT],
])("the build fails when the API origin is %s", (_name, api) => {
  expect(() => recoveryOrigins(APP, KIT, api)).toThrow(/./u);
});
