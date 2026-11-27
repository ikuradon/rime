import { expect, test } from "vite-plus/test";
import { decodeFrame } from "./qr.worker.ts";
import {
  QR_NOSTRCONNECT,
  QR_NOSTRCONNECT_TEXT,
  QR_OTHER,
  QR_OTHER_TEXT,
  render,
} from "./qr-fixtures.ts";

function decode(rows: readonly string[]) {
  const { width, height, buffer } = render(rows);
  return decodeFrame({ id: 7, width, height, pixels: buffer });
}

test("jsQR decodes a nostrconnect:// code and a foreign code as plain strings", () => {
  expect(decode(QR_NOSTRCONNECT)).toEqual({ id: 7, text: QR_NOSTRCONNECT_TEXT });
  expect(decode(QR_OTHER)).toEqual({ id: 7, text: QR_OTHER_TEXT });
});

test("a frame without a code decodes to null", () => {
  const buffer = new ArrayBuffer(64 * 64 * 4);
  new Uint8ClampedArray(buffer).fill(255);
  expect(decodeFrame({ id: 1, width: 64, height: 64, pixels: buffer }).text).toBeNull();
});
