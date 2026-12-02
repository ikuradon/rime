import type { DeviceList, KeyPurpose } from "@rime/api-types";
import { ApiClient, ApiFailure, jobProtocol } from "../api/index.ts";
import { isRecord } from "../api/error.ts";
import { sameBytes } from "../storage/bytes.ts";
import type { JsShareStore } from "../storage/index.ts";
import { devices } from "./devices.ts";
import { decode, encode, invalidReply, text, utf8 } from "./protocol.ts";
import type { PairingIdentity, RecipientEnrollment } from "./recipient.ts";
import type { ReshareSource } from "./reshare.ts";
import { wasmCall, type AccountWasm, type DeviceShare } from "./wasm.ts";

interface KitPair {
  pair_id: string;
  group_key: string;
  share: string;
}

interface KitFile {
  v: 1;
  server: string;
  account_id: string;
  device_key: string;
  device_secret: string;
  kit_generation: number;
  anchor: string;
  pairs: Record<KeyPurpose, KitPair>;
}

/** Save the offered bytes, then return the bytes actually read back from that file. */
export type SaveAndReadKit = (file: Uint8Array, generation: number) => Promise<Uint8Array>;
export const MAX_KIT_BYTES = 64 * 1024;

/** A kit's two storage confirmations share one final file and a single read-back. */
export class KitEnrollment {
  private saved: Uint8Array | null = null;
  private running = false;
  private disposed = false;

  constructor(private readonly recipient: RecipientEnrollment) {}

  async activate(saveAndRead: SaveAndReadKit): Promise<Uint8Array> {
    if (this.running) throw new ApiFailure("conflict");
    if (this.disposed) throw new ApiFailure("invalid_request");
    this.running = true;
    try {
      return await this.activateBoth(saveAndRead);
    } finally {
      this.running = false;
    }
  }

  private async activateBoth(saveAndRead: SaveAndReadKit): Promise<Uint8Array> {
    const identity = await this.recipient.prepare();
    const generation = this.recipient.kitGeneration();
    const draft = new Map<string, Uint8Array>();
    const committed = Promise.withResolvers<void>();
    const slots = new Set([identity.user.pairId, identity.signer.pairId]);
    if (slots.size !== 2) invalidReply();
    const read = (id: string): Promise<Uint8Array | null> =>
      Promise.resolve().then(() => {
        if (!slots.has(id)) throw new ApiFailure("invalid_request");
        if (!this.saved) return null;
        const file = readKitFile(this.saved);
        const pair = [file.pairs.user, file.pairs.signer].find((entry) => entry.pair_id === id);
        if (!pair) throw new ApiFailure("storage_failed");
        return decode(pair.share);
      });
    const write = async (id: string, bytes: Uint8Array): Promise<void> => {
      if (this.saved) {
        const original = await read(id);
        const same = original !== null && sameBytes(original, bytes);
        original?.fill(0);
        if (!same) throw new ApiFailure("storage_failed");
        return;
      }
      if (!slots.has(id) || draft.has(id)) throw new ApiFailure("storage_failed");
      draft.set(id, new Uint8Array(bytes));
      if (draft.size === 2) {
        await this.commitFile(identity, generation, draft, saveAndRead).then(
          committed.resolve,
          committed.reject,
        );
      }
      await committed.promise;
    };
    // A failed challenge must also release the other side waiting for the file.
    void committed.promise.catch(() => null);
    try {
      await this.confirmBoth({ read, write }, committed.reject);
      if (!this.saved) throw new ApiFailure("storage_failed");
      return new Uint8Array(this.saved);
    } finally {
      for (const bytes of draft.values()) bytes.fill(0);
    }
  }

  private async confirmBoth(store: JsShareStore, abort: (error: Error) => void): Promise<void> {
    const confirm = async (purpose: KeyPurpose): Promise<void> => {
      try {
        await this.recipient.confirm(purpose, store);
        // A server-side active response can arrive without a write. Without
        // a verified file it cannot satisfy the other half's pending write.
        if (!this.saved) throw new ApiFailure("storage_failed");
      } catch (error) {
        abort(new ApiFailure("storage_failed"));
        throw error;
      }
    };
    const outcomes = await Promise.allSettled([confirm("user"), confirm("signer")]);
    for (const entry of outcomes) if (entry.status === "rejected") throw entry.reason as unknown;
  }

  private async commitFile(
    identity: PairingIdentity,
    generation: number,
    draft: Map<string, Uint8Array>,
    saveAndRead: SaveAndReadKit,
  ): Promise<void> {
    const pair = (purpose: KeyPurpose): KitPair => {
      const { pairId, groupKey } = identity[purpose];
      const share = draft.get(pairId);
      if (!share) throw new ApiFailure("storage_failed");
      return { pair_id: pairId, group_key: groupKey, share: encode(share) };
    };
    const secret = wasmCall(() => this.recipient.key.export(), "storage_failed");
    try {
      const file = utf8.encode(
        JSON.stringify({
          v: 1,
          server: this.recipient.api.origin,
          account_id: identity.accountId,
          device_key: this.recipient.key.publicKey,
          device_secret: encode(secret),
          kit_generation: generation,
          anchor: encode(identity.anchor),
          pairs: { user: pair("user"), signer: pair("signer") },
        } satisfies KitFile),
      );
      try {
        const actual = await saveAndRead(new Uint8Array(file), generation);
        if (!sameBytes(file, actual)) throw new ApiFailure("storage_failed");
        this.saved = new Uint8Array(actual);
      } finally {
        file.fill(0);
      }
    } catch {
      throw new ApiFailure("storage_failed");
    } finally {
      secret.fill(0);
    }
  }

  free(): void {
    if (this.running) throw new ApiFailure("conflict");
    this.disposed = true;
    this.saved?.fill(0);
    this.saved = null;
  }
}

function hex32(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isKitPair(value: unknown): value is KitPair {
  return (
    isRecord(value) &&
    hex32(value["pair_id"]) &&
    hex32(value["group_key"]) &&
    nonempty(value["share"])
  );
}

function isKitFile(value: unknown): value is KitFile {
  if (!isRecord(value) || value["v"] !== 1 || typeof value["server"] !== "string") return false;
  const pairs = value["pairs"];
  const generation = value["kit_generation"];
  return (
    isRecord(pairs) &&
    isKitPair(pairs["user"]) &&
    isKitPair(pairs["signer"]) &&
    pairs["user"].pair_id !== pairs["signer"].pair_id &&
    hex32(value["account_id"]) &&
    hex32(value["device_key"]) &&
    nonempty(value["device_secret"]) &&
    nonempty(value["anchor"]) &&
    typeof generation === "number" &&
    Number.isSafeInteger(generation) &&
    generation > 0
  );
}

function readKitFile(bytes: Uint8Array): KitFile {
  try {
    if (bytes.length > MAX_KIT_BYTES) throw new Error();
    const file: unknown = JSON.parse(text.decode(bytes));
    if (!isKitFile(file)) throw new Error();
    return file;
  } catch {
    throw new ApiFailure("invalid_request");
  }
}

function openKitShare(
  wasm: AccountWasm,
  file: KitFile,
  list: DeviceList,
  purpose: KeyPurpose,
  now: number,
): DeviceShare {
  const kit = list.devices.find((device) => device.device_key === file.device_key);
  if (
    list.account_id !== file.account_id ||
    kit?.kind !== "recovery_kit" ||
    kit.kit_generation !== file.kit_generation ||
    !(
      kit.state === "active" ||
      (kit.state === "revocation_pending" && (kit.revocation_at ?? 0) > now)
    )
  ) {
    throw new ApiFailure("forbidden");
  }
  const pair = file.pairs[purpose];
  const actual = kit.pairs.find(
    (entry) =>
      entry.pair_id === pair.pair_id && entry.purpose === purpose && entry.state === "active",
  );
  if (!actual || pair.group_key !== (purpose === "user" ? list.user_key : list.signer_key)) {
    throw new ApiFailure("forbidden");
  }
  const stored = decode(pair.share);
  try {
    const share = wasmCall(() => wasm.DeviceShare.open(stored, purpose, pair.group_key));
    if (share.pairId === pair.pair_id && share.verifyingShare() === actual.device_share)
      return share;
    share.free();
    throw new ApiFailure("invalid_request");
  } finally {
    stored.fill(0);
  }
}

/** Open a saved kit as the source (D1) of a normal reshare to a new browser. */
export async function recoverySource(
  wasm: AccountWasm,
  origin: string,
  bytes: Uint8Array,
  fetcher?: typeof fetch,
  protocol: 1 | 2 = jobProtocol,
): Promise<{ api: ApiClient; source: ReshareSource; signerKey: string }> {
  const file = readKitFile(bytes);
  if (file.server !== origin) throw new ApiFailure("invalid_request");
  const secret = decode(file.device_secret);
  let key;
  try {
    key = wasmCall(() => wasm.DeviceKey.open(secret));
  } finally {
    secret.fill(0);
  }
  try {
    if (key.publicKey !== file.device_key) throw new ApiFailure("invalid_request");
    const api = new ApiClient(origin, protocol, key, fetcher);
    const source: ReshareSource = {
      accountId: file.account_id,
      key,
      anchor: decode(file.anchor),
      share: (purpose, list) =>
        Promise.resolve().then(() => openKitShare(wasm, file, list, purpose, api.now())),
    };
    await api.server();
    const list = await devices(api);
    (await source.share("user", list)).free();
    const signer = await source.share("signer", list);
    try {
      return { api, source, signerKey: signer.publicKey };
    } finally {
      signer.free();
    }
  } catch (error) {
    key.free();
    throw error;
  }
}
