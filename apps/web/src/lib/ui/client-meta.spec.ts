/* oxlint-disable eslint/max-lines-per-function -- 無害化の規則を一つずつ並べる */
import { describe, expect, test } from "vite-plus/test";
import {
  metaFromJson,
  metaFromParams,
  NO_META,
  sanitizeHost,
  sanitizeName,
  shortKey,
  unverifiedText,
} from "./client-meta.ts";

describe("sanitizeName", () => {
  test("normalizes to NFC", () => {
    expect(sanitizeName("Cafe\u0301")).toBe("Caf\u00E9");
  });

  test("removes controls, bidi controls and newlines", () => {
    expect(sanitizeName("A\u202Ebc\u2066d\u200Fe\u061C\u0000\u0007f\ng\r\nh\u2028i\u2029j")).toBe(
      "Abcdefghij",
    );
  });

  test("collapses whitespace and trims", () => {
    expect(sanitizeName("  My \u00A0\u3000  App\t\n ")).toBe("My App");
  });

  test("cuts at 64 Unicode scalars, not UTF-16 units", () => {
    const cut = sanitizeName("😀".repeat(70));
    expect(Array.from(String(cut))).toHaveLength(64);
    expect(sanitizeName("a".repeat(64))).toHaveLength(64);
    expect(sanitizeName(`${"a".repeat(63)} b`)).toBe("a".repeat(63));
  });

  test("removal and whitespace shaping happen before NFC, so the result is NFC", () => {
    const acute = String.fromCodePoint(0x301);
    for (const noise of [
      "\n",
      "\r\n",
      "\t",
      String.fromCodePoint(0x202e),
      String.fromCodePoint(0),
    ]) {
      const name = sanitizeName(`Cafe${noise}${acute}`);
      expect(name).toBe("Caf\u00E9");
      expect(name).toBe(name?.normalize("NFC"));
    }
  });

  test("cuts at 64 scalars after NFC and stays NFC at the boundary", () => {
    const acute = String.fromCodePoint(0x301);
    // 63 個の a の後ろの e + 結合アクセントは NFC で 1 文字になり、64 個に収まる。
    const composed = sanitizeName(`${"a".repeat(63)}e${acute}`);
    expect(composed).toBe(`${"a".repeat(63)}\u00E9`);
    // 64 個の後ろの結合文字は、切る前に合成される（64 個目に取り込まれる）。
    expect(sanitizeName(`${"a".repeat(64)}${acute}`)).toBe(`${"a".repeat(63)}\u00E1`);
    // 65 個目以降は落とし、結果は NFC のまま。
    const cut = sanitizeName(`${"a".repeat(70)}${acute}`);
    expect(Array.from(String(cut))).toHaveLength(64);
    expect(cut).toBe(cut?.normalize("NFC"));
    // NFC で 2 文字に分解する文字（U+0958）を境界に置いても 64 を超えない。
    const expanding = sanitizeName(`${"a".repeat(63)}${String.fromCodePoint(0x958)}`);
    expect(Array.from(String(expanding)).length).toBeLessThanOrEqual(64);
    expect(expanding).toBe(expanding?.normalize("NFC"));
  });

  test("an empty, non-string or ill-formed value has no name", () => {
    expect(sanitizeName("")).toBeNull();
    expect(sanitizeName(" \u202E\n ")).toBeNull();
    expect(sanitizeName(5)).toBeNull();
    expect(sanitizeName("a\uD800")).toBeNull();
  });
});

describe("sanitizeHost", () => {
  test("keeps the ASCII host and an explicit non-default port", () => {
    expect(sanitizeHost("https://example.com/path?q=1")).toBe("example.com");
    expect(sanitizeHost("https://example.com:443/")).toBe("example.com");
    expect(sanitizeHost("https://example.com:8443")).toBe("example.com:8443");
    expect(sanitizeHost("https://b\u00FCcher.example/")).toBe("xn--bcher-kva.example");
  });

  test("refuses anything that is not a plain absolute https URL", () => {
    for (const bad of [
      "http://example.com",
      "//example.com",
      "example.com",
      "javascript:alert(1)",
      "https://user@example.com",
      "https://user:pw@example.com",
      "https://example.com/#frag",
      "https://example.com/#",
      "https://exam\nple.com",
      "https://exa mple.com",
      "https://example.com\u202E",
      `https://example.com/${"a".repeat(512)}`,
      42,
    ]) {
      expect(sanitizeHost(bad)).toBeNull();
    }
  });

  test("accepts a URL of exactly 512 bytes", () => {
    const url = `https://example.com/${"a".repeat(512 - "https://example.com/".length)}`;
    expect(new TextEncoder().encode(url)).toHaveLength(512);
    expect(sanitizeHost(url)).toBe("example.com");
  });
});

describe("metaFromJson", () => {
  test("reads only string name and url", () => {
    expect(
      metaFromJson('{"name":"App","url":"https://a.example","image":"https://a.example/i.png"}'),
    ).toEqual({
      name: "App",
      host: "a.example",
    });
    expect(metaFromJson('{"name":7,"url":["https://a.example"]}')).toEqual(NO_META);
  });

  test("drops invalid JSON, non-objects and anything over 2 KiB", () => {
    expect(metaFromJson("not json")).toEqual(NO_META);
    expect(metaFromJson('["x"]')).toEqual(NO_META);
    expect(metaFromJson("null")).toEqual(NO_META);
    expect(metaFromJson(null)).toEqual(NO_META);
    const big = JSON.stringify({ name: "a", pad: "x".repeat(2048) });
    expect(metaFromJson(big)).toEqual(NO_META);
  });

  test("an invalid field does not discard the other", () => {
    expect(metaFromJson('{"name":"Ok","url":"http://insecure.example"}')).toEqual({
      name: "Ok",
      host: null,
    });
  });
});

describe("metaFromParams", () => {
  test("a repeated name or url counts as missing", () => {
    const params = new URLSearchParams("name=A&name=B&url=https%3A%2F%2Fa.example");
    expect(metaFromParams(params)).toEqual({ name: null, host: "a.example" });
  });

  test("never reads the image field", () => {
    const params = new URLSearchParams("image=https%3A%2F%2Fa.example%2Fi.png");
    expect(metaFromParams(params)).toEqual(NO_META);
  });
});

describe("display text", () => {
  const key = "ab".repeat(32);

  test("always marks the claim as unverified, with the short key when the name is empty", () => {
    expect(shortKey(key)).toBe("abababab…ababab");
    expect(unverifiedText({ name: "Example", host: null }, key)).toBe(
      "未検証のアプリ 『Example』 · abababab…ababab",
    );
    expect(unverifiedText(NO_META, key)).toBe("未検証のアプリ abababab…ababab");
    expect(unverifiedText({ name: null, host: "a.example" }, key)).toContain(
      "未検証のサイト a.example",
    );
  });
});
