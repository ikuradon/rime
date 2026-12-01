import { afterEach, expect, test, vi } from "vite-plus/test";
import type { Connection } from "../storage/index.ts";
import type { KitWasm } from "./recovery-kit.ts";
import type { DeviceKey, PairingSession } from "./wasm.ts";
import type { KitEnrollment, RecipientEnrollment } from "./index.ts";
import { fakeLocks } from "../ui/send-gate-test-support.ts";

type KitAttempt = { key: DeviceKey; recipient: RecipientEnrollment; enrollment: KitEnrollment };
interface KitEntry {
  newAttempt(this: void, wasm: KitWasm, db: Connection, fetcher: typeof fetch): Promise<KitAttempt>;
  freeAttempt(this: void, attempt: KitAttempt): void;
}

const key: DeviceKey = {
  publicKey: "a1".repeat(32),
  export: () => Uint8Array.of(1),
  free() {},
  signRequest: () => "test authorization",
};
const pairing: PairingSession = {
  invite: () => "rime-pair:fixture",
  openBundle: () => {
    throw new Error("not part of the version check");
  },
  free() {},
};
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- This entry only generates a key and an invite.
const wasm = {
  DeviceKey: { generate: () => key },
  PairingSession: { create: () => pairing },
} as unknown as KitWasm;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function versionReply(apiVersion: number): typeof fetch {
  return () =>
    Promise.resolve(
      Response.json({
        api_version: apiVersion,
        server_time: 1_800_000_000,
        server_version: "test",
        vapid_public_key: "",
        relay_url: "wss://rime.example/relay",
        registration: "open",
      }),
    );
}

test.each([
  { configured: undefined, expected: 1, other: 2 },
  { configured: "1", expected: 1, other: 2 },
  { configured: "2", expected: 2, other: 1 },
])(
  "the kit entry uses API $expected when configured with '$configured'",
  async ({ configured, expected, other }) => {
    vi.resetModules();
    vi.stubEnv("VITE_RIME_JOB_PROTOCOL", configured);
    vi.stubGlobal("navigator", { locks: fakeLocks() });
    const { freshFactory, tab } = await import("../storage/test-support.ts");
    const entry = await import("../../../../kit/src/routes/CreateKit.svelte");
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- TypeScript's Svelte shim omits the module script exports.
    const { newAttempt, freeAttempt } = entry as unknown as KitEntry;
    const db = tab(freshFactory());
    try {
      await expect(newAttempt(wasm, db, versionReply(other))).rejects.toMatchObject({
        code: "protocol_mismatch",
      });
      const attempt = await newAttempt(wasm, db, versionReply(expected));
      try {
        expect(attempt.recipient.api.protocol).toBe(expected);
        expect(attempt.recipient.invite()).toContain("rime-pair:");
      } finally {
        freeAttempt(attempt);
      }
    } finally {
      db.close();
    }
  },
);
