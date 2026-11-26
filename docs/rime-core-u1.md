# rime-core の暗号と通信形式（U1）

`docs/architecture.md` 8 章の U1（2.4 の a〜h）の実装メモ。範囲は `crates/rime-core/src/**`（`nip46.rs` を除く）。
既存の方針（用途 A/B の分離、`PairId` と登録文脈への拘束、状態機械、`Prepared` と `mark_stored`、保存確認、SEC1 正規形、
zeroize）は変えていない。

- PR 1（この文書の 1〜6 章）: U1-a 通信形式、U1-b サーバの永続形式、U1-c DKG の保存確認、U1-d 端末間の封筒と
  ペアリング、U1-e 端末鍵、U1-f イベント署名の検証、U1-g A のイベント ID への署名。
- PR 2（7〜8 章、別 PR）: U1-h 権限ログの暗号、取り込みの移管の証明（`TakeoverProof`）。

## 1. 通信形式（U1-a、`wire.rs`）

- すべてのメッセージは `"rime" ‖ kind（1 バイト）‖ version（1 = 今の版）` の 6 バイトで始まり、続きは固定長の欄か、
  `ForNewDevice` の既知の組の一覧だけが 2 バイトの件数つき。`Wire` トレイト（`to_bytes` / `from_bytes`、`MAX_LEN`）。
- デコードの順: 全体の長さを `MAX_LEN` と比べる → 見出し（magic・kind・version）→ 各欄。一覧は件数を
  `MAX_KNOWN_SHARES` と比べてから、残りの長さが件数 × 33 にちょうど等しいことを確かめて読む（確保の前に止める）。
- 一つの値に一つの符号化だけ: 点は厳密な圧縮 SEC1（`02`/`03` だけ、単位元なし、正規形）、スカラーは群の位数未満、
  x-only 鍵は曲線上、末尾の余りなし。FROST の DKG パッケージはデコードして再エンコードしたバイト列が一致すること、
  round 1 の係数のコミットメントはちょうど 2 個。DLEQ の証明も再エンコードで照合。
- 意味の検査（どの登録のものか、組が合うか）は従来どおりその手順の関数が行う（デコードは形だけ）。
- kind はメッセージの型ごと、保存形式ごとに別の値で、あるメッセージのバイト列が別の型として読めることはない。
- 秘密のメッセージ（`Round2Package`、`ForServerImport`、`ForNewDevice`、`ForServer`、`ServerToNewDevice`）を含め、
  `to_bytes` はすべて `Zeroizing<Vec<u8>>` を返す。書き込み先（`Writer`）は型の `MAX_LEN` を最初に確保し、それでも足りない
  ときは新しい領域に移して古い領域を消してから解放する（`Vec` の自動拡張で書きかけの秘密が解放済みの領域に残らない）。
  永続形式（`persist`）も同じ書き込み先を使う。
- `ForNewDevice::context()`: D2 が封筒を開いた後、終える前に照合する D1 由来の `EnrollmentContext`。
- `StorageChallenge` に `challenge_id`（サーバが選ぶ）を足した。回答（`StorageCheck`）はチャレンジを含むので、
  回答にも入る。永続化した nonce の照合に使う（2 章）。サーバは T1 の**前に**、デコードした回答が今のチャレンジ
  そのもの（ID・登録・組・サーバの commitment）に答えているかを `StorageCheck::answers(&current)` で確かめる
  （API の `challenge_id` だけが今のもので、中身が古いチャレンジの回答なら、今の nonce を取り出さずに拒否できる）。
- `ecdh::Partial` は見出しつきの形に変えた（相手の鍵は従来どおり呼び出し側が渡す）。

## 2. サーバの永続形式（U1-b、`persist.rs`）

- `ServerEnrollment` の `to_bytes` / `from_bytes`（pending・active・revoked）。pending にはサーバの pending の秘密を
  入れる（保存層が暗号化する）が、**nonce は入れない**（メモリ上のチャレンジの nonce は書き出しで落ちる）。読み込みでは
  pending の持ち分から有効なサーバ持ち分を組み直し（秘密と検証点、補間、偶数 Y）、その `PairId` が記録の結果の組と
  一致することを確かめる。サーバの有効な持ち分の保存形式は従来の `PreparedActivation::storage_bytes`（`open_stored`）。
- **保存確認の nonce**（2.4 の U1-b の受け渡し）:
  - `ServerEnrollment::issue_storage_challenge(registry, challenge_id, rng)` → `IssuedChallenge::Check { challenge,
    nonce: PersistedCheckNonce }`。nonce は登録 ID と `challenge_id` に結び付き、nonce の表にだけ置く。
  - `PersistedCheckNonce::open(bytes, enrollment_id, challenge_id)` → `ConsumedCheckNonce`（`Clone` もシリアライズも
    ない）。結び付けが違えば開かない。
  - `ServerEnrollment::activate_with(check, nonce, registry)`: 渡された nonce を一回だけ使う。nonce の登録 ID・
    `challenge_id` が記録と回答のチャレンジに一致しなければ使わずに拒否（記録は pending のまま）。
  - 試験: nonce を持たない永続 pending からでも、表から取り出した nonce で正規の回答が有効化される。T1 の直後に止まると
    nonce はどこにもなく、新しいチャレンジからしか再開できない（`tests/persist.rs`）。
  - **T2 の記録**: `ServerEnrollment::active_record_bytes(&prepared)` が、`prepared` を確定した後の（active の）記録の
    保存形式を、状態を変えずに・持ち分を出さずに返す。保存層は `prepared.storage_bytes()` とこれを一つのトランザクションで
    書き、コミットの後に `mark_stored` する。コミット直後に止まっても、読み直した active の記録の `open_stored` で組が開く。
    コミットしなければ記録は pending のまま。`open_stored`（と `mark_stored`）は記録の A と保存した持ち分の A の一致も
    確かめる（別の有効な鍵に書き換わった記録では開かない）。
- **ジョブの署名 nonce**: `commit_for_job(share, account, job_id, fence, rng)` → `(PersistedSignNonce, Commitment)`。
  nonce はアカウント・組・用途・ジョブ ID・fence（`SignNonceBinding`）に結び付いた保存形式でしか外に出ない。
  `PersistedSignNonce::open(bytes, &expected)` → `ConsumedSignNonce`（公開のコンストラクタなし、`Clone` なし。
  `compile_fail` の doctest）。B は `into_signer_nonce()` で `sign_event` に、A は `sign_event_id` にだけ渡せる。
- FROST の nonce は FROST 自身の符号化で包み、読むときに nonce からコミットメントを計算し直し、再エンコードで照合する。
- 型で保証できないこと: 保存層が nonce を使う前に表から消すこと（4.4.3 の T1）と、T1 の条件（リース・fence・要求に
  署名した端末鍵・組が現役）。バイト列は保存層が一回にしただけ一回になる。

## 3. DKG の保存確認（U1-c、`dkg.rs`）

- DKG は `DkgContext { account, enrollment_id, purpose }` に結び付く（`part1` が受け取る）。文脈ダイジェストは
  `rime/dkg/v1/context`（アカウント・用途・A・登録 ID）。取り込みの `rime/import/v1/context`、再共有の
  `rime/reshare/v2/context` とはタグで分かれる。
- 端末の `part3` は `DeviceDkg { share, binding }` を返す。サーバの `server_part3`（`server::dkg_part3`）は **pending の
  `ServerEnrollment`** を返し、使える持ち分は返さない。取り込み・再共有と同じ保存確認（`activate` / `activate_with` →
  保存 → `mark_stored`）を通って初めてサーバの持ち分になる。`part3` はサーバの状態を、`server_part3` は端末の状態を拒否。

## 4. 端末鍵（U1-e、`device_key.rs`）

- `DeviceKey`: 生成、`export_secret` / `import_secret`（見出しつき 32 バイト。偶数 Y に正規化した秘密だけを受け付ける）、
  `sign_request`（`rime_api::auth::signing_digest` に BIP-340、`aux_rand` は乱数）。サーバ側は
  `server::verify_request(auth, origin, method, target, body)`（時刻と nonce の表は従来どおりサーバの責務）。
- 共有の試験ベクトル `packages/api-types/vectors/request-auth.json` の署名（`aux_rand` = 0）と一致することを
  `tests/device_key.rs` が確かめる。
- 端末鍵は Nostr のイベントに署名する入口を持たない。任意の 32 バイトに署名する関数は crate の外に出さない
  （`compile_fail` の doctest）。BIP-340 は `k256` の実装（`schnorr` 機能）を使う。

## 5. 端末間の封筒とペアリング（U1-d、`channel.rs`）

- `seal(from, to, pairing_secret, enrollment_id, plaintext, rng)` / `open(...)`、`SealedBox`（送り主の鍵と暗号文。
  `rime_api::SealedBox` の `v` = 1）、`PairingSecret`（32 バイト、zeroize）。
- `PairingSession`（D2）: QR の `pairing_secret` を持ち、`open_bundle(device_key, enrollment_id, purpose, sealed,
  from_server)` で、封筒を開く → `ForNewDevice` から D1 由来の文脈を取り出す → 文脈の新端末の鍵 = 自分、登録 ID =
  一覧 API で知った ID、用途 = 求めた用途、セッションの全束で送り主とアカウントが同じ、用途ごとに登録と A が一つ、を
  確かめてから `reshare_new_device_finish` を呼ぶ。結果は持ち分・文脈・保存確認の binding・送り主（画面に出す）。
  受理した用途ごとに文脈と結果の組を覚え、再試行は同じ文脈・同じ組でなければ拒否（同じ登録 ID でも、寄与を作り直した
  別の整合した束は拒否）。同じ用途の別の登録も拒否。

## 6. イベント署名の検証（U1-f）と A の ID への署名（U1-g）

- `SignedEvent::verify(expected)`: 作者 = `expected`、ID はイベントから**計算し直して**一致、BIP-340 で検証。
  `verify_signature(event, expected, event_id, sig)`: 引き継いだ `progress.user_signature` を、端末が自分で復号した
  要求のイベントに対して照合する（A が過去に署名した別の ID は使わない）。
- `server::sign_event_id(share, nonce: ConsumedSignNonce, event_id, device_commitment, server_commitment)`:
  役割サーバ・用途 A の持ち分だけ、nonce はその組の A の nonce だけ（B の nonce・別の組の nonce・端末の持ち分は拒否）。
  `server::aggregate_id` は A だけで、集約した署名を A で検証してから返す。端末の持ち分と違う ID なら検証が通らない。
- 端末側は従来どおり `sign_event` がイベント全体から ID を作り、A で kind 24133 を署名しない・作者が A であることを
  検査する。端末に ID だけへの署名の入口はない。
- 限界（2.2 のとおり）: 侵害された端末は任意の ID への署名をサーバに頼める（端末はもともと持ち分を持つ）。

## 自作した暗号処理（レビューの重点）

優先度順。ソースでは module doc に `REVIEW` と書いてある。

1. **`persist.rs` と `reshare.rs` の追加分**: 記録の保存形式と読み込み時の検査（pending の持ち分の組み直しと
   `PairId` の照合）、nonce を記録に入れないこと、`issue_storage_challenge` / `activate_with` の照合の順（nonce の
   結び付け → 知識証明 → テスト署名 → 照会）、`SignNonceBinding` の欄と照合、FROST の nonce の再構成。
2. **`sign.rs` の `sign_event_id` / `aggregate_id`**: 入口の絞り方（役割・用途・nonce の組と用途）。これが「任意の
   ハッシュへの署名」にならない理由は nonce の出どころ（`commit_for_job` と保存層の T1）に依る。
3. **`channel.rs`**: HKDF の入力（salt = pairing secret、ikm = 端末鍵の ECDH の x、info = ラベル・登録 ID・送り主・受け手）、
   NIP-44 v2 の構成を別の鍵型で使うこと（`nip44::seal_raw` / `open_raw` に切り出した）、送り主と受け手が同じ鍵の拒否、
   `PairingSession` の照合の順と、A・B の束の送り主とアカウントの一致。
4. **`dkg.rs`**: DKG の文脈ダイジェストと、サーバの結果を pending にする経路（`pending_first` は取り込みと共通）。
5. **`wire.rs`**: 符号化の正規性（点・スカラー・FROST の再エンコード照合・件数の上限）。
6. **`device_key.rs`**: `k256` の BIP-340 の薄い包み、ECDH（`d·lift_x(P)` の x）、保存形式の正規化。
7. **`event.rs` の検証**: ID の再計算と BIP-340（`k256`）。
8. **`nip44.rs`**: `seal_raw` / `open_raw` への切り出し（NIP-44 の公式ベクトルは引き続き通る）。

## 残り・決めたこと

- サーバの DKG の途中状態（`Part1State`・`Part2State`）の永続形式は作っていない（2.4 の U1-b の一覧にない）。
  ラウンドの間はメモリに持つか、登録をやり直す（U3 が決める）。必要なら U1 で足す。
- `EnrollmentContext` は JSON ではなく二進の形にした（D2 は `PairingSession` の中で照合するので JS は解釈しない）。
- `PairId::from_bytes` を公開した（API や保存層から読んだ ID を `SignNonceBinding` 等に渡すため。識別子にすぎない）。
