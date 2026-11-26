import { existsSync, readFileSync } from "node:fs";

// The real rime-wasm package, built by `just build-wasm`. `just check` runs
// before that build in CI, so without the package these tests are skipped;
// set RIME_REQUIRE_WASM=1 to make a missing package a failure instead.
const PKG = new URL("../../../../../crates/rime-wasm/pkg/", import.meta.url);
export const present = existsSync(new URL("rime_wasm.js", PKG));
if (!present && process.env["RIME_REQUIRE_WASM"] === "1") {
  throw new Error("RIME_REQUIRE_WASM=1 but crates/rime-wasm/pkg is missing: run `just build-wasm`");
}

// The only parts of the package this file needs.
export interface Share {
  readonly pairId: string;
  readonly publicKey: string;
  export(): Uint8Array;
}
export interface Imported {
  share: Share;
  binding: unknown;
}
export interface Wasm {
  initSync(module: { module: Uint8Array }): unknown;
  importNsec(
    nsec: string,
    account: string,
    enrollment: string,
    origin: string,
    expiresAt: bigint,
  ): Imported;
  DeviceShare: { open(stored: Uint8Array, purpose: "user" | "signer", groupKey: string): Share };
  storeAndRespond(
    share: Share,
    store: unknown,
    binding: unknown,
    challenge: Uint8Array,
  ): Promise<Uint8Array>;
}

// The NIP-19 example secret.
export const NSEC = "nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5";
export const ACCOUNT = "01".repeat(32);
export const ENROLLMENT = "02".repeat(32);
export const ORIGIN = "https://rime.example";
export const EXPIRES = 1_790_000_900n;

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
// "nsec": the high and low bits of each character, then a zero separator.
const HRP_EXPANDED = [3, 3, 3, 3, 0, 14, 19, 5, 3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const value of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    for (const [i, generator] of GENERATORS.entries()) {
      if (((top >>> i) & 1) === 1) {
        chk ^= generator;
      }
    }
  }
  return chk;
}

/** A bech32 `nsec` for a 32-byte secret, so a test can make a second, different share. */
export function nsecOf(secret: Uint8Array): string {
  const words: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const byte of secret) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((acc >>> bits) & 31);
    }
  }
  if (bits > 0) {
    words.push((acc << (5 - bits)) & 31);
  }
  const mod = polymod([...HRP_EXPANDED, ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return `nsec1${[...words, ...checksum].map((word) => CHARSET.charAt(word)).join("")}`;
}

export async function load(): Promise<{ wasm: Wasm; imported: Imported }> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the generated module, typed by the interface above
  const wasm = (await import(new URL("rime_wasm.js", PKG).href)) as Wasm;
  wasm.initSync({ module: readFileSync(new URL("rime_wasm_bg.wasm", PKG)) });
  return { wasm, imported: wasm.importNsec(NSEC, ACCOUNT, ENROLLMENT, ORIGIN, EXPIRES) };
}
