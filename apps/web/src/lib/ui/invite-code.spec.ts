import { expect, test } from "vite-plus/test";
import { scannedInviteCode } from "./invite-code.ts";

const CODE = "0123456789abcdef".repeat(4);

test("accepts the 64 lowercase hex code the server issues, with only spaces around it removed", () => {
  expect(scannedInviteCode(CODE)).toBe(CODE);
  expect(scannedInviteCode(`  ${CODE} `)).toBe(CODE);
});

// 先頭・末尾・内側のどこにあっても拒否する（trim で落ちる文字も、原文の段階で拒否）。
const cp = (code: number): string => String.fromCodePoint(code);
const forbidden: [string, string][] = [
  ["CR", "\r"],
  ["LF", "\n"],
  ["CRLF", "\r\n"],
  ["tab", "\t"],
  ["vertical tab", cp(0x0b)],
  ["NUL", cp(0x00)],
  ["DEL", cp(0x7f)],
  ["C1 control", cp(0x85)],
  ["zero width space", cp(0x200b)],
  ["zero width joiner", cp(0x200d)],
  ["BOM", cp(0xfeff)],
  ["bidi override", cp(0x202e)],
  ["line separator", cp(0x2028)],
];

test.each(forbidden)("rejects %s at the start, at the end and inside", (_name, mark) => {
  expect(scannedInviteCode(`${mark}${CODE}`)).toBeUndefined();
  expect(scannedInviteCode(`${CODE}${mark}`)).toBeUndefined();
  expect(scannedInviteCode(`${CODE.slice(0, 10)}${mark}${CODE.slice(10)}`)).toBeUndefined();
  expect(scannedInviteCode(` ${mark}${CODE} `)).toBeUndefined();
});

test.each([
  ["empty", ""],
  ["blank", "   "],
  ["short", CODE.slice(1)],
  ["long", `${CODE}a`],
  ["uppercase", CODE.toUpperCase()],
  ["inner space", `${CODE.slice(0, 32)} ${CODE.slice(32)}`],
  ["no-break space around", `${cp(0xa0)}${CODE}${cp(0xa0)}`],
  ["fullwidth digits", "０".repeat(64)],
  ["nostrconnect", `nostrconnect://${"a".repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=s`],
  ["bunker", `bunker://${"a".repeat(64)}?relay=wss%3A%2F%2Frelay.example`],
  ["device pairing", "rime-pair:abc"],
  ["url", "https://example.com/invite"],
  ["huge", "a".repeat(100_000)],
])("rejects %s", (_name, text) => {
  expect(scannedInviteCode(text)).toBeUndefined();
});
