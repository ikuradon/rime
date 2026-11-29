import { expect, test } from "vite-plus/test";
import { scannedInviteCode } from "./invite-code.ts";

const CODE = "0123456789abcdef".repeat(4);

test("accepts the 64 lowercase hex code the server issues, trimmed like the field", () => {
  expect(scannedInviteCode(CODE)).toBe(CODE);
  expect(scannedInviteCode(`  ${CODE}\r\n`)).toBe(CODE);
  // String.trim は端の BOM・NBSP も空白として落とす（欄の trim と同じ）。
  expect(scannedInviteCode(`\uFEFF${CODE}\u00A0`)).toBe(CODE);
});

test.each([
  ["empty", ""],
  ["blank", "  \n "],
  ["short", CODE.slice(1)],
  ["long", `${CODE}a`],
  ["uppercase", CODE.toUpperCase()],
  ["inner newline", `${CODE.slice(0, 32)}\n${CODE.slice(32)}`],
  ["control", `${CODE}\u0000`],
  ["zero width space", `${CODE}​`],
  ["zero width joiner inside", `${CODE.slice(0, 10)}‍${CODE.slice(10)}`],
  ["bom inside", `${CODE.slice(0, 10)}\uFEFF${CODE.slice(10)}`],
  ["fullwidth digits", "０".repeat(64)],
  ["nostrconnect", `nostrconnect://${"a".repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=s`],
  ["bunker", `bunker://${"a".repeat(64)}?relay=wss%3A%2F%2Frelay.example`],
  ["device pairing", "rime-pair:abc"],
  ["url", "https://example.com/invite"],
  ["huge", "a".repeat(100_000)],
])("rejects %s", (_name, text) => {
  expect(scannedInviteCode(text)).toBeUndefined();
});
