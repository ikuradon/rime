/* oxlint-disable vitest/require-to-throw-message -- 試験: 失敗した項目名の表示・条件つきの検査・ループの中の待ち */
import { describe, expect, test } from "vite-plus/test";
import { connectSrc, dsnOrigin, observabilityBuild } from "./build-config.ts";

const DSN = "https://publickey@sentry.example.invalid/7";

describe("the default build", () => {
  test.each([undefined, "", "0"])("flag %j: disabled, no DSN, CSP unchanged", (flag) => {
    const build = observabilityBuild(flag, DSN);
    expect(build).toEqual({ enabled: false, dsn: "", origin: undefined });
    expect(connectSrc(build)).toEqual(["self"]);
  });

  test("a DSN without the flag is ignored", () => {
    expect(observabilityBuild(undefined, DSN).enabled).toBe(false);
    expect(connectSrc(observabilityBuild("", DSN))).toEqual(["self"]);
  });
});

describe("the observability build", () => {
  test("adds only the DSN origin to connect-src", () => {
    const build = observabilityBuild("1", DSN);
    expect(build).toEqual({ enabled: true, dsn: DSN, origin: "https://sentry.example.invalid" });
    expect(connectSrc(build)).toEqual(["self", "https://sentry.example.invalid"]);
  });

  test("allows the separate API origin and nothing else new", () => {
    const api = "https://api.example.com";
    expect(connectSrc(observabilityBuild("", DSN), api)).toEqual(["self", api]);
    expect(connectSrc(observabilityBuild("1", DSN), api)).toEqual([
      "self",
      api,
      "https://sentry.example.invalid",
    ]);
  });

  test("keeps a port and drops the path", () => {
    expect(dsnOrigin("https://k@o1.ingest.example.invalid:8443/proxy/12")).toBe(
      "https://o1.ingest.example.invalid:8443",
    );
  });

  test.each([
    ["no DSN", undefined],
    ["empty DSN", ""],
    ["not a URL", "sentry"],
    ["plain HTTP", "http://k@sentry.example.invalid/7"],
    ["no public key", "https://sentry.example.invalid/7"],
    ["a secret key", "https://k:secret@sentry.example.invalid/7"],
    ["a query", "https://k@sentry.example.invalid/7?x=1"],
    ["a fragment", "https://k@sentry.example.invalid/7#x"],
    ["no project id", "https://k@sentry.example.invalid/"],
    ["a non-numeric project id", "https://k@sentry.example.invalid/abc"],
    ["an undotted host", "https://k@sentry/7"],
  ])("fails the build for %s", (_name, dsn) => {
    expect(() => observabilityBuild("1", dsn)).toThrow();
  });

  test("rejects an unknown flag value instead of guessing", () => {
    expect(() => observabilityBuild("yes", DSN)).toThrow();
  });
});
