// The probe itself: what the Service Worker (and, for comparison, the page) tries
// to do with the values the page left in IndexedDB.
//
// All storage access goes through `ProbeStore`, so the logic can be tested in Node
// with an in-memory store and run in the browser with the IndexedDB one.

import { schnorr } from "@noble/curves/secp256k1.js";
import { kvGet, kvPut, openProbeDb } from "./idb.ts";
import type {
  EncryptedRecord,
  PlainRecord,
  ProbeResult,
  ProbeSource,
  StageName,
  StageResult,
} from "./types.ts";

export const CANARY = "rime-ios-probe-canary-v1";
export const PLAIN_KEY = "plain";
export const ENCRYPTED_KEY = "encrypted";
export const AES_KEY = "aes-key";

export interface ProbeStore {
  open(): Promise<void>;
  get(key: string): Promise<unknown>;
}

export function idbStore(): ProbeStore {
  let db: IDBDatabase | null = null;
  return {
    async open() {
      db = await openProbeDb();
    },
    get(key) {
      if (db === null) {
        return Promise.reject(new Error("store is not open"));
      }
      return kvGet(db, key);
    },
  };
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function errorText(e: unknown): string {
  return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}

function isPlain(v: unknown): v is PlainRecord {
  return (
    typeof v === "object" &&
    v !== null &&
    "canary" in v &&
    "secretHex" in v &&
    typeof v.canary === "string" &&
    typeof v.secretHex === "string"
  );
}

function isEncrypted(v: unknown): v is EncryptedRecord {
  return (
    typeof v === "object" &&
    v !== null &&
    "iv" in v &&
    "ciphertext" in v &&
    v.iv instanceof Uint8Array &&
    v.ciphertext instanceof Uint8Array
  );
}

async function signAndVerify(secretHex: string, pushId: string): Promise<string> {
  const message = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`rime-probe:${pushId}`)),
  );
  const secret = fromHex(secretHex);
  const publicKey = schnorr.getPublicKey(secret);
  const signature = schnorr.sign(message, secret);
  if (!schnorr.verify(signature, message, publicKey)) {
    throw new Error("BIP-340 signature did not verify");
  }
  return `pubkey ${toHex(publicKey).slice(0, 16)}…, sig ${toHex(signature).slice(0, 16)}…`;
}

/** A stage that has not finished after this long is recorded as a failure. */
export const STAGE_TIMEOUT_MS = 8000;

interface Run {
  readonly stages: StageResult[];
  readonly onStage: ((name: StageName) => void) | undefined;
}

/** Rejects after `ms`; the timer is cleared when `work` settles first. */
async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`timed out after ${String(ms)} ms`));
    }, ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

type StageBody = () => Promise<string | null>;

/** Runs one stage, timing it and turning a throw into a `fail`. */
async function stage(run: Run, name: StageName, body: StageBody): Promise<boolean> {
  run.onStage?.(name);
  const t0 = performance.now();
  try {
    const detail = await withTimeout(body(), STAGE_TIMEOUT_MS);
    run.stages.push({ name, status: "ok", ms: performance.now() - t0, error: null, detail });
    return true;
  } catch (error: unknown) {
    run.stages.push({
      name,
      status: "fail",
      ms: performance.now() - t0,
      error: errorText(error),
      detail: null,
    });
    return false;
  }
}

function skip(run: Run, name: StageName, reason: string): void {
  run.stages.push({ name, status: "skip", ms: 0, error: reason, detail: null });
}

export interface ProbeInput {
  readonly pushId: string;
  readonly sentAt: number | null;
  readonly source: ProbeSource;
  readonly visibility: string;
  readonly store: ProbeStore;
  /** Called as each stage starts, so a stall can be pinned to its stage. */
  readonly onStage?: (name: StageName) => void;
}

interface Loaded {
  plain: PlainRecord | null;
  encrypted: EncryptedRecord | null;
  aesKey: CryptoKey | null;
}

const NOT_OPEN = "IndexedDB did not open";

async function readValues(run: Run, store: ProbeStore): Promise<Loaded> {
  const loaded: Loaded = { plain: null, encrypted: null, aesKey: null };
  const opened = await stage(run, "idb-open", async () => {
    await store.open();
    return null;
  });
  if (!opened) {
    skip(run, "read-plain", NOT_OPEN);
    skip(run, "read-encrypted", NOT_OPEN);
    skip(run, "read-cryptokey", NOT_OPEN);
    return loaded;
  }
  await stage(run, "read-plain", async () => {
    const v = await store.get(PLAIN_KEY);
    if (!isPlain(v)) {
      throw new Error("no plain record (did you run setup?)");
    }
    if (v.canary !== CANARY) {
      throw new Error("plain record has the wrong canary");
    }
    loaded.plain = v;
    return `canary matches, secret ${String(v.secretHex.length / 2)} bytes`;
  });
  await stage(run, "read-encrypted", async () => {
    const v = await store.get(ENCRYPTED_KEY);
    if (!isEncrypted(v)) {
      throw new Error("no encrypted record (did you run setup?)");
    }
    loaded.encrypted = v;
    return `iv ${String(v.iv.length)} bytes, ciphertext ${String(v.ciphertext.length)} bytes`;
  });
  await stage(run, "read-cryptokey", async () => {
    const v = await store.get(AES_KEY);
    if (!(v instanceof CryptoKey)) {
      throw new TypeError("no CryptoKey in the store (did you run setup?)");
    }
    loaded.aesKey = v;
    return `${v.algorithm.name}, extractable=${String(v.extractable)}`;
  });
  return loaded;
}

/** Returns the decrypted secret, or null when a stage failed or was skipped. */
async function decryptSecret(run: Run, loaded: Loaded): Promise<string | null> {
  const { encrypted, aesKey } = loaded;
  if (encrypted === null || aesKey === null) {
    skip(run, "decrypt", "encrypted value or CryptoKey could not be read");
    return null;
  }
  let secretHex: string | null = null;
  await stage(run, "decrypt", async () => {
    const { iv, ciphertext } = encrypted;
    const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, aesKey, ciphertext);
    const parsed: unknown = JSON.parse(new TextDecoder().decode(plaintext));
    if (!isPlain(parsed) || parsed.canary !== CANARY) {
      throw new Error("decrypted value has the wrong canary");
    }
    secretHex = parsed.secretHex;
    return "canary matches";
  });
  return secretHex;
}

async function signStage(
  run: Run,
  name: StageName,
  secretHex: string | null,
  pushId: string,
  missing: string,
): Promise<void> {
  if (secretHex === null) {
    skip(run, name, missing);
    return;
  }
  await stage(run, name, () => signAndVerify(secretHex, pushId));
}

/** Never throws: every failure is recorded in the result. */
export async function runProbe(input: ProbeInput): Promise<ProbeResult> {
  const startedAt = Date.now();
  const t0 = performance.now();
  const run: Run = { stages: [], onStage: input.onStage };

  const loaded = await readValues(run, input.store);
  const decrypted = await decryptSecret(run, loaded);
  await signStage(
    run,
    "sign-plain",
    loaded.plain?.secretHex ?? null,
    input.pushId,
    "plain value could not be read",
  );
  await signStage(run, "sign-decrypted", decrypted, input.pushId, "decryption did not succeed");

  const failed = run.stages.find((s) => s.status !== "ok");
  return {
    pushId: input.pushId,
    source: input.source,
    sentAt: input.sentAt,
    startedAt,
    totalMs: performance.now() - t0,
    visibility: input.visibility,
    stages: run.stages,
    failedStage: failed?.name ?? null,
  };
}

/** Page-side: writes the test values. Test-only keys; never reused anywhere. */
export async function writeTestValues(db: IDBDatabase): Promise<void> {
  const plain: PlainRecord = {
    canary: CANARY,
    secretHex: toHex(crypto.getRandomValues(new Uint8Array(32))),
  };
  const secret: PlainRecord = {
    canary: CANARY,
    secretHex: toHex(crypto.getRandomValues(new Uint8Array(32))),
  };
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      new TextEncoder().encode(JSON.stringify(secret)),
    ),
  );
  await kvPut(db, PLAIN_KEY, plain);
  await kvPut(db, ENCRYPTED_KEY, { iv, ciphertext } satisfies EncryptedRecord);
  await kvPut(db, AES_KEY, key);
}
