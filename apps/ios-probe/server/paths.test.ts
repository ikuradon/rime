import { describe, expect, test } from "vite-plus/test";
import { isPublicPath, parseTarget } from "./paths.ts";

describe("parseTarget", () => {
  test.each([
    ["/", "/index.html"],
    ["/index.html", "/index.html"],
    ["//index.html", "/index.html"],
    ["/./index.html", "/index.html"],
    ["/assets/../index.html", "/index.html"],
    ["/%69ndex.html", "/index.html"],
    ["/%2e%2e/index.html", "/index.html"],
    ["//api/log", "/api/log"],
    ["/sw.js?t=x", "/sw.js"],
  ])("%s resolves to %s", (raw, path) => {
    expect(parseTarget(raw)?.path).toBe(path);
  });

  test.each(["", "*", "http://evil/x", "/%E0%A4%A", "/a\\b", "/a%00b"])("rejects %j", (raw) => {
    expect(parseTarget(raw)).toBeNull();
  });

  test("reads the token from the query", () => {
    expect(parseTarget("/x?t=abc#frag")?.query.get("t")).toBe("abc");
  });
});

function exposed(raw: string): boolean {
  const target = parseTarget(raw);
  return target !== null && isPublicPath(target.path);
}

describe("isPublicPath", () => {
  // After parseTarget every spelling of these is /index.html, /sw.js or the manifest.
  test.each([
    "/index.html",
    "//index.html",
    "/%69ndex.html",
    "/INDEX.HTML",
    "/sw.js",
    "/manifest.webmanifest",
    "/assets/../sw.js",
  ])("%s is not public", (raw) => {
    expect(exposed(raw)).toBe(false);
  });

  test("allows only icons and bundled assets", () => {
    expect(isPublicPath("/icon-180.png")).toBe(true);
    expect(isPublicPath("/assets/index-abc.js")).toBe(true);
    expect(isPublicPath("/assets/x/y.js")).toBe(false);
  });
});
