# rime-wasm

Run `just build-wasm` to generate the browser module and its TypeScript declarations in
`crates/rime-wasm/pkg`. Call the generated module's default initializer before using
the bindings. The declarations refer to the API types in this workspace. The web app
supplies the HTTP and IndexedDB adapters.

## Enrollment and storage

- `DkgSession.start(purpose, accountHex, enrollmentIdHex)` starts one DKG. Relay
  `round1()` and the bytes returned by `round2(serverRound1)`. Supply the
  corresponding server message to `finish(serverRound2)` to obtain `share` and
  `binding`. Round transitions consume their state. Keep the outbound messages
  for retries while the session is alive.
- `importNsec(nsec, accountHex, enrollmentIdHex, origin, expiresAt)` returns
  `share`, `binding`, `forServer` and the encoded TakeoverProof in `takeover`.
  Supply the server's canonical origin and the proof's expiry in Unix seconds.
  Direct `u64` parameters and getters in the generated module use `bigint`.
  Objects shared with the HTTP API use its JSON field names and numeric types.
- `storeAndRespond(share, store, binding, challenge)` resolves to encoded
  `StorageCheck` bytes. The `JsShareStore` must write a slot keyed by pair id and
  resolve only after the write commits. Its `read` must consult the committed
  store and return bytes or `null` for a missing slot. The core performs a read
  before writing, then independently reads the committed slot to answer the
  challenge. Both methods must return a Promise. Synchronous exceptions and
  invalid return or fulfillment values reject the operation. For concurrent
  enrollments, follow the storage transaction and retry rules in the
  application.
- `DeviceShare.open(stored, purpose, groupKeyHex)` loads an existing device
  share. `DeviceShare.export()` and `DeviceKey.export()` are for persistence.

## Pairing

D1 checks the server's known-share list against its local record and computes
`knownSharesDigest(knownShares)`. Build context bytes with `reshareContext` using
the source share, the ticket's account and enrollment id, D2's device key from
the invite and the checked list. Pass the opaque context bytes and decoded
server commitment to `reshareStart`.

**Call `reshareStart` once for a new enrollment.** Persist its `forServer` and
`forNewDevice` bytes before sending, and reuse those bytes for the same enrollment
on retry. `sealBundle` seals `forNewDevice` together with the current
`TrustAnchor.toBytes()` to the device from the invite. Persist and reuse the
resulting envelope when retrying that submission. Treat the stored contributions
and the invite URI as sensitive. Verify the invite's server origin on D1 before
using it, and discard the invite and contributions when the enrollment ends.

D2 calls `PairingSession.create(deviceKey)` and passes the result of
`invite(serverOrigin)` to its QR renderer. `openBundle` takes the enrollment id
and purpose from the authenticated listing plus the API's `NewDeviceBundle`. It
returns `share`, `binding`, the checked identity fields and the current
`anchor` bytes. Free the pairing session when it completes or the invite expires.

## Signing and encryption

Create a `SigningRound` for each job attempt. `signEvent` consumes the nonce.
`aggregateEvent` combines the two encoded shares and returns a Nostr event.
`verifySignature` checks a prior signature against the whole expected event and
the expected author. `DeviceKey.signRequest` takes the actual request bytes and
returns the HTTP Authorization header. Request bodies are limited to the HTTP
API maximum of 64 KiB.

Use the `purpose` field on the result of `ecdhComplete` to select the encryption API.
The signer handle has `nip44EncryptNip46` and `nip44DecryptNip46`.
The user handle has `nip44EncryptRpc`, `nip44DecryptRpc`, `nip04Encrypt` and
`nip04Decrypt`. Free the handle after the job. `seal` and `open` handle opaque
pairing-channel plaintext and ciphertext.

## Permission log

Epoch key material stays in `EpochKeys`. Generate an epoch, seal wraps with
`wrapKeys`, and unwrap a recipient's wrap with `openWrap`. Use the epoch's tag
methods before sealing a record or checkpoint. A secret tag accepts up to
64 KiB. A unique tag accepts at most 128 byte-array parts, with the label and
parts together limited to 64 KiB. `sealRecord` encrypts the body
and signs the header. `openRecord` checks the chain, membership and signature
before returning the plaintext. `TrustAnchor.extend` verifies headers as it
advances the trusted head.

Read checkpoint limits with `checkCheckpointInfo` before fetching parts or
wraps. Use `TrustAnchor.open` for the next checkpoint, or `TrustAnchor.follow`
when the device is outside that epoch's member set. The lower-level
`openCheckpoint` takes caller-supplied, independently obtained trust. Extract
any needed parts, wraps, publish request, state or anchor before
`takeKeys()`, which consumes the checkpoint result. Recovery kits use
`grantRecovery` and persist the signed `RecoveryGrant` with its wire encoding.

## Secret ownership

The wasm handles own shares, nonces, DKG state, the pairing session secret,
conversation keys and epoch keys. Call `free()` promptly to release a handle.
Where an in-flight operation or another handle still owns a reference, the
last owner drops the underlying material. The Rust copies of secret inputs
such as nsec, stored keys, pairing bytes and record plaintext are wiped on drop.

The browser receives the storage exports, encoded transport messages, the
pairing invite for QR transfer and the plaintext application content it asks
to decrypt. The invite contains the pairing secret in its QR encoding. Keep it
off the server. Wasm cannot erase caller-owned JS strings, typed arrays, copies
made by the app, or persistent storage.
