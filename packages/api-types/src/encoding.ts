// Wire encodings (see `crates/rime-api/src/encoding.rs`).

/** 32 bytes as 64 lowercase hex digits (x-only keys, ids, digests). */
export type Hex32 = string;
/** 33 bytes as 66 lowercase hex digits (compressed points). */
export type Hex33 = string;
/** 64 bytes as 128 lowercase hex digits (BIP-340 signatures). */
export type Hex64 = string;
/**
 * Opaque `rime-core` message as unpadded base64url. Some are secret (see
 * the field docs): never log them.
 */
export type B64 = string;
