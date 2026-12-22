import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

const CODE_LENGTH = 8;
const CODE_SPACE = 100_000_000;
const RANDOM_LIMIT = 4_200_000_000;
const SID_BYTES = 16;
const DOMAIN = new TextEncoder().encode("rime/sas/code/v1");
const ZERO_SID = "00".repeat(SID_BYTES);
const NON_DIGIT = /[^0-9]/u;
const EIGHT_DIGITS = /^[0-9]{8}$/u;
const SEPARATORS = /[ \u3000\t\n\r\u002D\u2010\u2212\uFF0D\u30FC]/gu;
const FULLWIDTH = /[０-９ａ-ｆＡ-Ｆ]/gu;

export type SasCodeInput =
  | { kind: "partial" | "code"; digits: string }
  | { kind: "legacy"; sid: string }
  | { kind: "invalid"; reason: "digits_only" | "too_many_digits" | "zero_sid" };

export function foldSasCode(input: string): string {
  return input.replaceAll(SEPARATORS, "").replaceAll(FULLWIDTH, (char) => {
    const point = char.codePointAt(0);
    return point === undefined ? char : String.fromCodePoint(point - 0xfee0);
  });
}

/** An invalid result carries no replacement value for the input field. */
export function normalizeSasCode(input: string, legacyEntry?: false): SasCodeInput;
export function normalizeSasCode(
  input: string,
  legacyEntry: boolean,
): SasCodeInput | { kind: "legacy-partial"; sid: string };
export function normalizeSasCode(
  input: string,
  legacyEntry = false,
): SasCodeInput | { kind: "legacy-partial"; sid: string } {
  const ascii = foldSasCode(input);
  if (/[^0-9a-fA-F]/u.test(ascii)) return { kind: "invalid", reason: "digits_only" };
  const value = ascii.toLowerCase();
  if (value.length === SID_BYTES * 2) {
    return value === ZERO_SID
      ? { kind: "invalid", reason: "zero_sid" }
      : { kind: "legacy", sid: value };
  }
  // A field that takes both forms: exactly eight digits are the whole short code, anything else goes on to 32.
  if (legacyEntry && value.length < SID_BYTES * 2 && !EIGHT_DIGITS.test(value))
    return { kind: "legacy-partial", sid: value };
  if (NON_DIGIT.test(value)) return { kind: "invalid", reason: "digits_only" };
  if (value.length > CODE_LENGTH) return { kind: "invalid", reason: "too_many_digits" };
  return { kind: value.length === CODE_LENGTH ? "code" : "partial", digits: value };
}

function requireCode(code: string): void {
  if (code.length !== CODE_LENGTH || NON_DIGIT.test(code)) {
    throw new RangeError("expected eight ASCII digits");
  }
}

/** Return the lowercase wire sid, or null when its first 16 digest bytes are all zero. */
export function deriveSasSid(code: string): string | null {
  requireCode(code);
  // F(domain, code): each field is preceded by its u32 big-endian byte length.
  const framed = new Uint8Array(4 + DOMAIN.length + 4 + CODE_LENGTH);
  const lengths = new DataView(framed.buffer);
  lengths.setUint32(0, DOMAIN.length, false);
  framed.set(DOMAIN, 4);
  lengths.setUint32(4 + DOMAIN.length, CODE_LENGTH, false);
  framed.set(new TextEncoder().encode(code), 8 + DOMAIN.length);
  const sid = bytesToHex(sha256(framed).subarray(0, SID_BYTES));
  return sid === ZERO_SID ? null : sid;
}

export function generateSasCode(): { code: string; sid: string } {
  const sample = new Uint32Array(1);
  for (;;) {
    const [value] = crypto.getRandomValues(sample);
    if (value === undefined) throw new Error("missing random sample");
    if (value >= RANDOM_LIMIT) continue;
    const code = (value % CODE_SPACE).toString().padStart(CODE_LENGTH, "0");
    const sid = deriveSasSid(code);
    if (sid !== null) return { code, sid };
  }
}

export function groupSasCode(code: string): readonly [string, string] {
  requireCode(code);
  return [code.slice(0, 4), code.slice(4)];
}
