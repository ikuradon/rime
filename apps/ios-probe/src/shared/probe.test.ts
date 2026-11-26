import { describe, expect, test, vi } from "vite-plus/test";
import {
  AES_KEY,
  CANARY,
  ENCRYPTED_KEY,
  PLAIN_KEY,
  STAGE_TIMEOUT_MS,
  runProbe,
  toHex,
} from "./probe.ts";
import type { ProbeStore } from "./probe.ts";
import type { EncryptedRecord } from "./types.ts";

type Values = Map<string, unknown>;

const secret = (): string => toHex(crypto.getRandomValues(new Uint8Array(32)));

function memoryStore(values: Values, openFails = false): ProbeStore {
  return {
    open() {
      return openFails ? Promise.reject(new Error("locked")) : Promise.resolve();
    },
    get(key) {
      return Promise.resolve(values.get(key));
    },
  };
}

async function seed(): Promise<Values> {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      new TextEncoder().encode(JSON.stringify({ canary: CANARY, secretHex: secret() })),
    ),
  );
  return new Map<string, unknown>([
    [PLAIN_KEY, { canary: CANARY, secretHex: secret() }],
    [ENCRYPTED_KEY, { iv, ciphertext } satisfies EncryptedRecord],
    [AES_KEY, key],
  ]);
}

const input = { pushId: "p1", sentAt: 1, source: "page", visibility: "visible" } as const;

describe("runProbe", () => {
  test("every stage passes when the values are there", async () => {
    const result = await runProbe({ ...input, store: memoryStore(await seed()) });
    expect(result.failedStage).toBeNull();
    expect(result.stages.map((s) => s.status)).toEqual(Array.from({ length: 7 }, () => "ok"));
  });

  test("an unreadable database skips everything that depends on it", async () => {
    const result = await runProbe({ ...input, store: memoryStore(new Map(), true) });
    expect(result.failedStage).toBe("idb-open");
    expect(result.stages.find((s) => s.name === "idb-open")?.error).toContain("locked");
    expect(result.stages.filter((s) => s.status === "skip")).toHaveLength(6);
  });

  test("a key that cannot decrypt fails decrypt but still signs the plain value", async () => {
    const values = await seed();
    values.set(
      AES_KEY,
      await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["decrypt"]),
    );
    const result = await runProbe({ ...input, store: memoryStore(values) });
    const by = (name: string) => result.stages.find((s) => s.name === name)?.status;
    expect(by("read-cryptokey")).toBe("ok");
    expect(by("decrypt")).toBe("fail");
    expect(by("sign-plain")).toBe("ok");
    expect(by("sign-decrypted")).toBe("skip");
    expect(result.failedStage).toBe("decrypt");
  });

  test("a missing plain value is reported as a read failure, not a crash", async () => {
    const values = await seed();
    values.delete(PLAIN_KEY);
    const result = await runProbe({ ...input, store: memoryStore(values) });
    expect(result.failedStage).toBe("read-plain");
    expect(result.stages.find((s) => s.name === "sign-plain")?.status).toBe("skip");
  });
});

describe("runProbe timeouts", () => {
  test("a stage that never settles times out, and each started stage is reported", async () => {
    vi.useFakeTimers();
    try {
      const never = new Promise<never>(() => {});
      const hanging: ProbeStore = { open: () => Promise.resolve(), get: () => never };
      const started: string[] = [];
      const pending = runProbe({
        ...input,
        store: hanging,
        onStage: (n) => {
          started.push(n);
        },
      });
      await vi.advanceTimersByTimeAsync(STAGE_TIMEOUT_MS * 5);
      const result = await pending;
      const plain = result.stages.find((s) => s.name === "read-plain");
      expect(plain?.status).toBe("fail");
      expect(plain?.error).toContain("timed out");
      expect(started.slice(0, 2)).toEqual(["idb-open", "read-plain"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
