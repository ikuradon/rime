// シートの URL（docs/ui-sheets.md 3.1・3.3）。
import { expect, test } from "vite-plus/test";
import {
  sameTarget,
  SheetUrlError,
  sheetFromUrl,
  validTarget,
  withSheet,
  withoutSheet,
  type SheetKinds,
} from "./sheet-url.ts";

const kinds: SheetKinds = {
  add: {},
  device: { params: { d: /^[0-9a-f]{16}$/u } },
};
const key = "0123456789abcdef";

test("reads only the kinds this page can open, with their target in its shape", () => {
  expect(sheetFromUrl(new URL("https://rime.example/devices"), kinds)).toBeNull();
  expect(sheetFromUrl(new URL("https://rime.example/devices?sheet=add"), kinds)).toEqual({
    kind: "add",
    params: {},
  });
  expect(
    sheetFromUrl(new URL(`https://rime.example/devices?sheet=device&d=${key}`), kinds),
  ).toEqual({ kind: "device", params: { d: key } });
  for (const query of [
    "sheet=connect",
    "sheet=toString",
    "sheet=device",
    "sheet=device&d=0123",
    `sheet=device&d=${key}&d=${key}`,
    "sheet=add&sheet=add",
    "sheet=device&d=nostrconnect%3A%2F%2Fsecret",
  ])
    expect(sheetFromUrl(new URL(`https://rime.example/devices?${query}`), kinds)).toBe("invalid");
});

test("keeps the page's other query and an ordinary anchor when opening and closing", () => {
  const page = new URL("https://rime.example/devices?view=all#list");
  const open = withSheet(page, kinds, { kind: "device", params: { d: key } });
  expect(open.href).toBe(`https://rime.example/devices?view=all&sheet=device&d=${key}#list`);
  const moved = withSheet(open, kinds, { kind: "add", params: {} });
  expect(moved.href).toBe("https://rime.example/devices?view=all&sheet=add#list");
  expect(withoutSheet(open, kinds).href).toBe(page.href);
});

test("compares the kind and every target parameter", () => {
  expect(
    sameTarget({ kind: "device", params: { d: key } }, { kind: "device", params: { d: key } }),
  ).toBe(true);
  expect(
    sameTarget(
      { kind: "device", params: { d: key } },
      { kind: "device", params: { d: "f".repeat(16) } },
    ),
  ).toBe(false);
  expect(sameTarget({ kind: "add", params: {} }, { kind: "device", params: { d: key } })).toBe(
    false,
  );
});

test("F4: refuses to write a kind, a parameter or a shape the page did not define", () => {
  const page = new URL("https://rime.example/devices");
  for (const target of [
    { kind: "connect", params: {} },
    { kind: "toString", params: {} },
    { kind: "add", params: { unexpected: "demo-input" } },
    { kind: "device", params: {} },
    { kind: "device", params: { d: "nostrconnect://secret" } },
    { kind: "device", params: { d: key, extra: "1" } },
  ]) {
    expect(validTarget(kinds, target)).toBe(false);
    expect(() => withSheet(page, kinds, target)).toThrow(SheetUrlError);
  }
  expect(validTarget(kinds, { kind: "device", params: { d: key } })).toBe(true);
});
