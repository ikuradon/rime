import { sha256 } from "@noble/hashes/sha2.js";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { ApiClient } from "../api/client.ts";
import { deriveSasSid, generateSasCode, groupSasCode, normalizeSasCode } from "./sas-code.ts";

vi.mock("@noble/hashes/sha2.js", { spy: true });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function samples(...values: number[]) {
  const getRandomValues = vi.fn<(words: Uint32Array) => Uint32Array>((words) => {
    expect(words).toHaveLength(1);
    const value = values.shift();
    if (value === undefined) throw new Error("unexpected random draw");
    words[0] = value;
    return words;
  });
  vi.stubGlobal("crypto", { getRandomValues });
  return getRandomValues;
}

// Synthetic examples, calculated independently with Python hashlib and struct.pack(">I").
test.each([
  ["00000000", "6fbc73ef78dcc549bd9e8be89ed18359"],
  ["31415926", "24fed5b38c0a0f0abb95a06382ef525c"],
  ["99999999", "556964a3aea296cefc6fa826dd458594"],
])("derives the wire sid for the example code %s", (code, sid) => {
  expect(deriveSasSid(code)).toBe(sid);
});

test("accepts the last sample below the rejection threshold", () => {
  const draw = samples(4_199_999_999);
  expect(generateSasCode()).toEqual({ code: "99999999", sid: "556964a3aea296cefc6fa826dd458594" });
  expect(draw).toHaveBeenCalledTimes(1);
});

test("rejects the threshold and preserves leading zeros of the next sample", () => {
  const draw = samples(4_200_000_000, 100_000_042);
  expect(generateSasCode()).toEqual({ code: "00000042", sid: "b133f64cce1bb6f74c2491a21c0551da" });
  expect(draw).toHaveBeenCalledTimes(2);
});

test("accepts eight zero digits and redraws when the truncated sid is zero", () => {
  const draw = samples(0, 42);
  expect(generateSasCode()).toEqual({ code: "00000000", sid: "6fbc73ef78dcc549bd9e8be89ed18359" });
  const zeroPrefix = new Uint8Array(32);
  zeroPrefix[16] = 1;
  const hash = vi.mocked(sha256).mockReturnValueOnce(zeroPrefix);
  expect(deriveSasSid("00000000")).toBeNull();
  hash.mockReturnValueOnce(zeroPrefix);
  const redraw = samples(0, 42);
  expect(generateSasCode()).toEqual({ code: "00000042", sid: "b133f64cce1bb6f74c2491a21c0551da" });
  expect(draw).toHaveBeenCalledTimes(1);
  expect(redraw).toHaveBeenCalledTimes(2);
});

test("groups the digits for display without losing a leading zero", () => {
  expect(groupSasCode("01234567")).toEqual(["0123", "4567"]);
});

test.each([" ", "\u3000", "\t", "\n", "\r\n", "-", "‐", "−", "－", "ー"])(
  "accepts the separator %j and both digit ranges",
  (separator) => {
    expect(normalizeSasCode(`0${separator}9０９１２３４`)).toEqual({
      kind: "code",
      digits: "09091234",
    });
  },
);

test.each(["/", ".", "\u00A0", "\u2009", "\u200B", "–", "—", "①", "Ⅳ", "Ｇ", "g", "🙂"])(
  "rejects %j without returning a replacement for the field",
  (outside) => {
    expect(normalizeSasCode(`1234${outside}5678`)).toEqual({
      kind: "invalid",
      reason: "digits_only",
    });
  },
);

test("returns partial digits and keeps all-zero short codes valid", () => {
  expect(normalizeSasCode("")).toEqual({ kind: "partial", digits: "" });
  expect(normalizeSasCode("０1-２")).toEqual({ kind: "partial", digits: "012" });
  expect(normalizeSasCode("00000000")).toEqual({ kind: "code", digits: "00000000" });
});

test("classifies old codes before applying the eight-digit limit", () => {
  const numeric = "0123456789".repeat(3) + "01";
  expect(normalizeSasCode(numeric)).toEqual({ kind: "legacy", sid: numeric });
  expect(normalizeSasCode("ＡＦａｆAFaf-".repeat(4))).toEqual({
    kind: "legacy",
    sid: "afafafaf".repeat(4),
  });
  expect(normalizeSasCode("0".repeat(32))).toEqual({ kind: "invalid", reason: "zero_sid" });
});

test("rejects extra digits and mixtures outside the legacy format", () => {
  expect(normalizeSasCode("1234-56789")).toEqual({ kind: "invalid", reason: "too_many_digits" });
  expect(normalizeSasCode("1".repeat(33))).toEqual({ kind: "invalid", reason: "too_many_digits" });
  expect(normalizeSasCode("1234-Ａ678")).toEqual({ kind: "invalid", reason: "digits_only" });
});

test("the API client reads the relay's JSON body-timeout error", async () => {
  const api = new ApiClient(
    "https://rime.example",
    1,
    { publicKey: "00".repeat(32), signRequest: () => "test signature" },
    () =>
      Promise.resolve(
        Response.json(
          { error: { code: "bad_request", message: "invalid request" } },
          { status: 400 },
        ),
      ),
  );
  await expect(
    api.request("PUT", "/v1/pairings/24fed5b38c0a0f0abb95a06382ef525c", {}),
  ).rejects.toMatchObject({ code: "bad_request", status: 400 });
});
