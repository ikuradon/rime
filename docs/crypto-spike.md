# 暗号の技術検証（crates/rime-core）報告

- ブランチ: `ikuradon/rime-crypto-spike`（`main` = `ikuradon/rime-skeleton` から分岐）
- 実装: `crates/rime-core`。wasm32 用テストは `crates/rime-core/tests/wasm.rs`、nostr-tools での独立検証は
  `packages/crypto-interop`。
- 検証: `just check`（rustfmt、clippy pedantic を native と wasm32 で `-D warnings`、`cargo test`、
  `wasm-pack test --node`、TS 側一式）と `just build` が通る。

## 結論

- **採用**: ZF の `frost-secp256k1-tr` 3.0.0（DKG・署名）＋ serai の `dleq` 0.4.1（協調 ECDH の部分点の証明）＋
  RustCrypto（NIP-44 / NIP-04）。C コードなしの純 Rust で、wasm32 でもそのまま動く。
- **自作**: 端末追加の再共有（加法のゼロ共有、`reshare.rs`）。ライブラリに要件を満たす再共有がないため。
  **ここが最優先のレビュー対象**。
- 1〜8 はすべてテストで示せた（下表）。危険が残るのは 4（自作の構成）と、`frost-secp256k1-tr` が未監査であること。

| #   | 項目                   | 結果                                                       | 主なテスト                                                                                                |
| --- | ---------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 1   | ライブラリ選定         | 済（下記）                                                 | —                                                                                                         |
| 2   | 生成（ディーラーなし） | 通った                                                     | `tests::keygen_sign::dkg_creates_independent_keys_a_and_b`                                                |
| 3   | 署名（A・B、独立検証） | 通った                                                     | `keygen_sign::*`、`packages/crypto-interop`（nostr-tools）、`tests/wasm.rs`（k256 の BIP-340）            |
| 4   | 再共有（端末追加）     | 通った・**危険あり（自作）**                               | `tests::reshare::{new_pair_signs_under_the_same_key, old_device_does_not_know_the_new_share, tampered_…}` |
| 5   | 失効                   | 通った                                                     | `tests::reshare::revocation`、`tests::ecdh::bad_partials_are_rejected`                                    |
| 6   | 協調 ECDH ＋ DLEQ      | 通った（DLEQ は監査済み実装、transcript の組み方は自作）   | `tests::ecdh::*`                                                                                          |
| 7   | NIP-44 v2 / NIP-04     | 通った（公式ベクトル正例・負例、nostr crate、nostr-tools） | `tests::nip44_vectors::*`、`tests::nip04::*`                                                              |
| 8   | 復旧キット             | 通った                                                     | `tests::reshare::recovery_kit`                                                                            |

## 1. ライブラリ選定

| 観点             | ZF `frost-secp256k1-tr`（採用）                                                                                                                                                                            | FROSTR `bifrost-rs`                                                                                                                                         | 参考: serai `modular-frost` / secp256kfun `schnorr_fun`                                              |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 版・コミット     | crates.io 3.0.0（`frost-core` 3.0.0、git `2016e44b`）                                                                                                                                                      | GitHub `FROSTR-ORG/bifrost-rs` master `fe379c98`（2026-06-04、workspace 0.5.0）。crates.io の `bifrost` は別物                                              | 詳しくは見ていない                                                                                   |
| 監査             | NCC Group が v0.6.0（`frost-core`・`frost-secp256k1` ほか、DKG と署名）を監査。**`frost-secp256k1-tr` は対象外**と README に明記。3.0 の refresh/repair も対象外                                           | 監査の記載なし（SECURITY.md は報告窓口のみ）。README で「Beta」                                                                                             | `modular-frost` は Cypher Stack 監査（2023-03）あり。BIP-340 互換は `bitcoin-serai` 側で別途。未評価 |
| ライセンス       | MIT OR Apache-2.0                                                                                                                                                                                          | MIT                                                                                                                                                         | MIT / 0BSD                                                                                           |
| 鍵生成           | Pedersen DKG（PoK 付き）あり。ディーラーなしで 2-of-2 が作れる                                                                                                                                             | `create_keyset` はディーラー分割（`generate_with_dealer` / `split`）。回転（`rotate_keyset_dealer`）は**完全な鍵を復元して分割し直す**。要件に反する        | —                                                                                                    |
| 端末追加・再共有 | `refresh`（同じ参加者の作り直し・除外のみ）と `repairable`（同じ多項式上に新しい点）。どちらも「端末ごとに独立した組」を作れない                                                                           | 上記の通り鍵復元                                                                                                                                            | —                                                                                                    |
| ECDH             | なし                                                                                                                                                                                                       | あり。ただし部分点の正しさの証明なし。この版の `bifrost-core::ecdh` はラグランジュ係数を掛けずに部分点を足し SHA-256 を返す（単一鍵 ECDH との一致は未確認） | —                                                                                                    |
| WASM の乱数      | 乱数は呼び出し側が `RngCore + CryptoRng`（rand_core 0.6）で渡す。rime-core は `OsRng` → getrandom 0.2 の `js`（`crypto.getRandomValues`）                                                                  | wasm ブリッジあり（未評価）                                                                                                                                 | —                                                                                                    |
| Taproot tweak    | `round2::sign` / `aggregate` は tweak しない（even-Y 正規化のみ）。tweak するのは `sign_with_tweak` / `aggregate_with_tweak` だけ。**ただし DKG の後処理 `post_dkg` が BIP-341 の空 tweak を足す**（下記） | 公式でない fork `frost-secp256k1-tr-unofficial` 2.2.0 を使用                                                                                                | —                                                                                                    |

**採用理由**: ディーラーなしの DKG があり、DKG と署名の中核が監査済みの `frost-core` に乗っている。bifrost-rs は鍵生成と
回転で完全な鍵を組み立てるため、「完全な秘密鍵はどこにも現れない」に反する。bifrost の上に作るより、ZF の上に足りない
部分を足すほうが自作範囲が小さい。

**Taproot tweak の扱い（A に tweak を掛けない）**: `frost-secp256k1-tr` の DKG は結果に
`Q = P + H_TapTweak(P)·G` を掛けて返す（悪意ある参加者が tapscript を仕込めないようにするため）。rime-core はこの `Q` を
そのまま A（Nostr の公開鍵）とし、署名時には二度と tweak しない（`sign_with_tweak` は使わない）。A は「DKG の生の鍵 P」
ではなく `Q` だが、持ち分も `Q` に揃っているので、Nostr から見れば普通の BIP-340 鍵である。テスト
`no_taproot_tweak_at_signing` は、署名が A で検証でき、`sign_with_tweak` 由来の署名は A では検証できないことを示す。

**DLEQ**: serai の `dleq` 0.4.1（Chaum-Pedersen、Fiat-Shamir、`flexible-transcript` の Blake2b512）。README に
Cypher Stack 監査（2023-03、コミット `669d2dbf`）とあり、それ以降は未監査。監査時点の `crypto/dleq/src/lib.rs` と 0.4.1
を手元で diff した結果、証明・検証の処理は同じで、差分は `F::zero()`→`F::ZERO`、`Zeroize` 境界の位置、doc のみ。
`flexible-transcript` 0.3.4 の差分は `Zeroize` 実装の追加など（処理本体は未確認の部分あり）。

## 2. 生成

`dkg::part1/2/3` が `frost::keys::dkg` を 2 者用に包む。端末は識別子 1、サーバは 2。A と B は別々の DKG で作る。出力は
`into_even_y` で A の y が偶数になるよう正規化し、`PairShare::new` が「持ち分 × G = 自分の検証点」「λ₁·V₁ + λ₂·V₂ = A」
などを確かめる。round2 パッケージは秘密なので、端末とサーバの間は暗号化・認証された経路が要る（未実装）。2 者なので
round1 の放送の一貫性は自明。

## 3. 署名

- 公開 API はイベントの署名だけ（`sign::sign_event(share, nonce, &UnsignedEvent, …)`）。各側が自分で NIP-01 の
  `[0,pubkey,created_at,kind,tags,content]` から ID を計算し直してから署名する。「任意のハッシュに署名」する入口はない。
- 鍵ごとの方針: B は kind 24133 だけ、A は 24133 を署名しない。`pubkey` がその組の鍵でなければ拒否。
- nonce: `sign::Nonce` は `Clone` もシリアライズもできず、`sign_event` が値で受け取って消費する（FROST が drop 時に
  zeroize）。別の commitment と組み合わせると FROST が拒否する（`nonce_must_match_its_commitment`）。
- 独立検証: Rust の `nostr` crate（libsecp256k1）でイベント JSON をパースして `verify`／`verify_id`。JS の nostr-tools
  （@noble/curves）で `verifyEvent` と `getEventHash`（`packages/crypto-interop`）。wasm32 上では k256 の BIP-340 検証器。

## 4. 再共有（端末追加）— 自作

`crates/rime-core/src/reshare.rs` の冒頭に構成を書いた。要約:

組は 1 次の Shamir `f(z) = x + c·z`（端末 z=1、サーバ z=2、`x = 2d − s`）。新しい組は
`f'(z) = f(z) + r·z`（ゼロ共有 `g(z) = r·z` による proactive refresh と同じ形）で、`d' = d + r`、`s' = s + 2r`、
`r = δ + ε`。

1. D1 → D2: `u = d + δ` と A（D2 への E2E 暗号化。サーバに見せない）
2. D1 → サーバ: `δ`（D2 に見せない。見せると D2 が `d` を知る）
3. サーバ → D2: `ε` と `S' = s'·G`（D1 に見せない）
4. D2: `d' = u + ε`、`2·d'·G − S' = A` を確かめ、`D' = d'·G` をサーバへ
5. サーバ: `2·D' − s'·G = A` を確かめてから `s'` を有効化

- D1 は `ε` を知らないので `d'` は D1 にとって一様。サーバは `d` を知らないので `d'` は一様。D2 が見るのは `u`（`δ` で
  一様）と `ε` だけ。テスト `old_device_does_not_know_the_new_share` は、D1 のメッセージを固定してもサーバの `ε` で
  `d'` が変わること、`d'` が D1 やサーバの持つどの値とも一致しないことを示す（情報理論的な主張の補助で、証明ではない）。
- 「持ち分 × G ＋ サーバの検証点 = A」は 4 と 5 で両側が検証し、通るまで新しい組は使えない。改ざん（`ε` を変える、
  D1 が D2 とサーバに違う `δ` を渡す、別の鍵の組を混ぜる）は有効化前に失敗する（`tampered_messages_are_caught_before_activation`）。
  検証は「新しい組が A と整合する」ことを示すだけで、誰が不正をしたかは分からない。
- ラグランジュ係数・偶数 Y: 係数は固定の識別子 {1,2} から計算（λ_D = 2、λ_S = −1、単体テストあり）。正規化は生成時に
  一度だけ行い、再共有は正規化済みの持ち分から作るので A の偶奇はずれない。`PairShare::from_parts` は A が偶数 Y でなければ拒否。
- 連続の再共有（D1→D2→D3）と、B での再共有もテストした。

## 5. 失効

サーバが D1 の組の自分側（`s`）を捨てると（FROST の `KeyPackage` は drop 時に zeroize）、D1 の `d` と D2 の組の `s'` は
`2d − s' = x − 2r ≠ x` なので署名にならない。FROST の検証（cheater detection）でも、D1 の組・D2 の組どちらの公開
パッケージで集約しても失敗する（`revocation`）。協調 ECDH でも、別の組のサーバ持ち分で作った部分点は DLEQ 検証で落ちる。

## 6. 協調 ECDH

`ecdh::server_partial` がサーバで `Q_S = λ_S·s·P` と DLEQ 証明（`log_G(λ_S·S) = log_P(Q_S)`、transcript に用途・A・P を
入れる）を作り、`ecdh::device_complete` が端末で証明を検証して `λ_D·d·P` を足し、x 座標を返す。サーバは結果を計算できない
（`device_complete` は端末の持ち分でしか動かない）。

- 単一鍵との一致: 相手側の `peer_secret · A`（k256）と一致、nostr crate（libsecp256k1）の NIP-44 会話鍵とも一致
  （`matches_the_peers_single_key_ecdh`）。
- パリティ: 元の秘密が奇数 Y（正規化で負にされる）／偶数 Y、相手の点が奇数 Y／偶数 Y の 4 通りすべてで、正規化前の元の
  秘密と元の点での ECDH と一致（`parity_of_secret_and_peer_does_not_matter`）。x 座標は `±x`、`±P` で変わらないため。
- 部分点のずらし、別の相手 P への流用、別の組のサーバ持ち分を DLEQ で拒否（`bad_partials_are_rejected`）。

## 7. NIP-44 v2 / NIP-04

- NIP-44 は仕様から RustCrypto（HKDF-SHA256、ChaCha20、HMAC-SHA256）で実装。公式ベクトル
  （`tests/vectors/nip44.vectors.json`、NIP-44 に載る sha256 `269ed0f6…` をテストで照合）の全項目を通す。
  `get_conversation_key` と `encrypt_decrypt` は、ベクトルの秘密鍵を**テストの中だけ**で FROST のディーラー分割にかけて組に
  し、協調 ECDH から会話鍵を導出している（35 + 10 件。奇数 Y の鍵を含む）。
- **NIP-44 は 2026 年に拡張長プレフィックス（65536 バイト以上は `[0,0,u32]` の 6 バイト）が入っている**。これに合わせて
  実装し、NIP-44 本文の拡張ベクトル表（65535/65536/65537）も通す。JSON の `invalid.encrypt_msg_lengths`
  （0, 65536, 100000, 10000000）は拡張前のもので、現行仕様では 65536 と 100000 は正当。rime-core は 0 を拒否し、
  10000000 は独自の上限（`nip44::MAX_PLAINTEXT` = 4 MiB）で拒否する。テストにこの読み替えを明記した。
- 相互運用: nostr crate と双方向（Rime → nostr、nostr → Rime）、nostr-tools で Rime が作った暗号文を復号。
- NIP-04 は AES-256-CBC（鍵は x 座標そのまま）、`base64?iv=base64`。nostr crate と双方向、nostr-tools で復号。

## 8. 復旧キット

キットは「紙やファイルに保存する端末」。同じ再共有で組を作り、端末側の持ち分を `PairShare::export_secret` で書き出す
（形式は検証用の仮のもの）。テスト `recovery_kit` は、D1 を失ってもキットから戻して署名でき、キットから新しい端末を
再共有で作れることを示す。

## 自作した暗号処理（レビュー対象）

優先度順。ソースでは module doc に `REVIEW` と書いてある。

1. **`reshare.rs` 全体**: 再共有の構成、係数 `k = −λ_D/λ_S`、検証式、メッセージの型と秘密の扱い。
2. **`ecdh.rs`**: 部分点の重み（λ）、DLEQ の生成元・点の並びと transcript の中身（ドメイン分離、A・P・用途の束縛）、
   役割の制限、結果が単位元のときの扱い。
3. **`point.rs`**: ラグランジュ係数、FROST ⇄ k256 の変換（公開 API の (de)serialize 経由）、`lift_x`。
4. **`share.rs`**: `PairShare` の整合性検査、even-Y 正規化の使い方、書き出し形式。
5. **`nip44.rs`**: 仕様の実装（拡張プレフィックス、長さ検査、MAC の定数時間比較は `hmac` の `verify_slice`）。
6. **`nip04.rs`**、**`event.rs`**（NIP-01 のシリアライズを `serde_json` に任せている。`JSON.stringify` と同じエスケープ）。
7. **`sign.rs` / `dkg.rs`**: FROST の薄い包み。方針（kind）検査と nonce の一回性を型で保証している部分。

テスト専用でレビュー不要なもの: `src/tests/mod.rs` の `dealer_pair`（公式ベクトルを通すためのディーラー分割）。本番コードには
テスト用の既知鍵は入っていない。`tests/fixtures/interop.json` の相手鍵は使い捨て。

## 残る危険と次にやること

**危険**

- `frost-secp256k1-tr` は NCC 監査の対象外（BIP-340 用の hook、`post_dkg` の tweak、even-Y 正規化）。3.0.0 は新しい。
- 再共有は自作。安全性は (a) 3 本の秘密メッセージが E2E で守られること（特にサーバが `u` を見ない、D2 が `δ` を見ない、
  D1 が `ε` を見ない）と (b) 正直だが好奇心のある相手、に依存する。能動的な不正は有効化前の検査で**検出**するだけ。
  形式的な証明はない。
- サーバが落ちた後にサーバ DB のバックアップと失効済み端末の持ち分が両方漏れると、完全な鍵が復元できる（2-of-2 を
  端末ごとに持つ以上避けられない）。失効はサーバが本当に消すことに依存する（バックアップの保持期間を設計で決める）。
- 復旧キットを D1 上で作ると、D1 が一時的にキットの持ち分を知る。別のコンテキスト（専用 Worker）で作って即消去するなどの
  設計が要る。
- nonce: 型で一回性を保証しているのは同一プロセス内だけ。サーバが HTTP リクエストをまたいで nonce を保持する場合は、
  「署名の前に nonce を消す」永続化の設計が要る（未実装。`sign::Nonce` は今はシリアライズできない）。
- 協調 ECDH のサーバは、認証済みの端末が頼めば任意の P に `λ_S·s·P` を返すオラクル。端末の認証・レート制限・記録が要る。
  サーバはどの相手と通信しているか（P）を知る。
- zeroize は best effort。`k256::Scalar` や FROST の `SigningShare` は `Copy` なのでスタック上のコピーは残り得る。
  FROST の `serialize` が返す `Vec` は再確保で消えない領域を残し得る。wasm のメモリ上の消去は保証できない。
- `export_secret` は平文。保存時の暗号化（WebCrypto の非エクスポート鍵、passkey PRF など）は未設計。
- DKG・再共有のメッセージは Rust の型のままで、通信形式・セッション ID・アカウントへの束縛がない。
- NIP-44 の拡張プレフィックスは新しく、65536 バイト以上は他の実装と相互運用できない可能性がある（nostr-tools 2.26.1 での
  対応は未確認）。NIP-46 の用途では問題にならない大きさ。
- `dleq` 0.4.1 と `flexible-transcript` 0.3.4 は監査後の版（差分は上記の通り小さい）。

**次にやること**

1. 再共有の構成を暗号の専門家にレビューしてもらう（Codex レビューの次）。可能なら既存文献の proactive refresh /
   dynamic committee 系（例: CHURP の考え方）と対応づけて安全性の議論を書く。
2. 通信形式を決める: DKG・署名・再共有・ECDH のメッセージのシリアライズ、セッション ID、A/B とアカウントへの束縛、
   E2E 暗号化の経路（端末間は QR／サーバ中継の暗号文）。
3. サーバ側の nonce 永続化と一回性（消してから返す）。
4. 端末側の持ち分の保存（暗号化）と `rime-wasm` からの公開 API。
5. `frost-secp256k1-tr` の版を固定したまま、上流の監査や修正を追う。

## 開発メモ

- このマシンには C コンパイラがないため、zig cc を `cc` に見立てたラッパ（`--target=<triple>` を落とす）を PATH に足して
  作業した。リポジトリには入れていない。本番の依存は純 Rust なので wasm32 では C は不要。C が要るのはネイティブのテスト
  だけ（nostr crate が libsecp256k1 をリンクする）。
- 相互運用フィクスチャの再生成: `cargo test -p rime-core -- --ignored write_interop_fixture`。
