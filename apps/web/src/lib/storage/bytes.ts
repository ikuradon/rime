const HEX_64 = /^[0-9a-f]{64}$/u;
const HEX_66 = /^[0-9a-f]{66}$/u;

export class StorageInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageInputError";
  }
}

export function assertHex32(value: string, what: string): void {
  if (!HEX_64.test(value)) {
    throw new StorageInputError(`${what} must be 64 lowercase hex characters`);
  }
}

export function assertHex33(value: string, what: string): void {
  if (!HEX_66.test(value)) {
    throw new StorageInputError(`${what} must be 66 lowercase hex characters`);
  }
}

export function assertBytes(value: unknown, what: string): asserts value is Uint8Array {
  if (!(value instanceof Uint8Array) || value.length === 0) {
    throw new StorageInputError(`${what} must be a non-empty Uint8Array`);
  }
}

/** A copy that owns its buffer (a wasm-memory view must not be stored or kept). */
export function copyBytes(value: Uint8Array): Uint8Array {
  return Uint8Array.from(value);
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}
