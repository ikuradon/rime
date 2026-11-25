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
- PR #1 の Codex レビューを受けて再共有を v2 にし、ECDH・NIP-44/04 を用途で縛った（末尾の「レビューへの対応」）。

| #   | 項目                   | 結果                                                       | 主なテスト                                                                                     |
| --- | ---------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| 1   | ライブラリ選定         | 済（下記）                                                 | —                                                                                              |
| 2   | 生成（ディーラーなし） | 通った                                                     | `tests::keygen_sign::dkg_creates_independent_keys_a_and_b`                                     |
| 3   | 署名（A・B、独立検証） | 通った                                                     | `keygen_sign::*`、`packages/crypto-interop`（nostr-tools）、`tests/wasm.rs`（k256 の BIP-340） |
| 4   | 再共有（端末追加）     | 通った・**危険あり（自作）**                               | `tests::reshare::*`（v2: コミットメント・文脈拘束・知識証明の負例を含む）                      |
| 5   | 失効                   | 通った                                                     | `tests::reshare::revocation`、`tests::ecdh::bad_partials_are_rejected`                         |
| 6   | 協調 ECDH ＋ DLEQ      | 通った（DLEQ は監査済み実装、transcript の組み方は自作）   | `tests::ecdh::*`                                                                               |
| 7   | NIP-44 v2 / NIP-04     | 通った（公式ベクトル正例・負例、nostr crate、nostr-tools） | `tests::nip44_vectors::*`、`tests::nip04::*`                                                   |
| 8   | 復旧キット             | 通った                                                     | `tests::reshare::recovery_kit`                                                                 |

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

## 4. 再共有（端末追加）— 自作（v2、3 回のレビューを反映）

`crates/rime-core/src/reshare.rs` の冒頭に構成を書いた。要約:

組は 1 次の Shamir `f(z) = x + c·z`（端末 z=1、サーバ z=2、`x = 2d − s`）。新しい組は
`f'(z) = f(z) + r·z`（ゼロ共有 `g(z) = r·z` による proactive refresh と同じ形）で、`d' = d + r`、`s' = s + 2r`、
`r = δ + ε`。すべてのメッセージ・ハッシュ・証明を `EnrollmentContext`（アカウント・用途・グループ鍵・ソース組の
`PairId`・一回限りの登録 ID・新端末の鍵・既知の端末検証点の一覧のダイジェスト）のダイジェストに結び付ける。

1. サーバ → D1: `h = H(ctx, ε)`。**サーバは `δ` を見る前に `ε` を拘束する**（`server_commit`）。サーバは自分の台帳の
   一覧が文脈のダイジェストと一致することを確かめる
2. D1 → D2: `ctx, u = d + δ, Δ = δ·G, D, S, h` と、その鍵の**全組（現役・失効済み）の端末検証点の一覧**（D1 も
   文脈のダイジェストとの一致を確かめる）
   （D2 の鍵への E2E 暗号化。D2 の鍵と登録 ID は D2 が QR などでサーバを通さず D1 に渡す）
3. D1 → サーバ: `ctx, δ`（D2 に見せない）
4. サーバ → D2: `ε` と `S' = s'·G`（D1 に見せない）（`server_respond`）
5. D2: `D`・`S` が単位元でなく、そこから再計算した `PairId` が `ctx.source_pair` と一致し、`2D − S = A`（旧補間式）、
   一覧が文脈のダイジェストと一致、`H(ctx, ε) = h`、`u·G = D + Δ`、`S' = S + 2(Δ + ε·G)`、`2·D' − S' = A`、更新が非零、`D'` が一覧のどれとも
   違う（更新が実際に起きた）ことを確かめて保存（`new_device_finish`。期待する `ctx` は D2 自身が持つもの）
6. D2 → サーバ（保存の後）: `D'` と、`ctx` に結び付いた `d'` の知識証明（`enrollment_confirmation`。serai `dleq` の
   単一生成元の証明 = Schnorr 証明。何度でも作り直せる）
7. サーバ（`ServerEnrollment::activate`）: どの状態でも `D' = D + Δ + ε·G` と知識証明を同じ transcript で検証し、
   次に権威あるストア（`EnrollmentRegistry`）に「登録 ID の取り消し」「ソース組の失効」「結果組の失効」を照会する。照会が
   失敗したら何も出さずに状態はそのまま（`Error::Lookup`）。pending なら保存すべき持ち分を返すが状態は pending のまま
   （`Activation::Prepared`）。呼び出し側が持ち分と新しい状態を保存してから `mark_stored` で active にする。active での
   再試行は `PairId` だけを返し、秘密は返さない（`Activation::AlreadyActive`）。登録 ID・アカウント・用途・グループ鍵・
   ソース組・結果組（`EnrollmentInfo`）は revoked を含む全状態で保持する。ここで旧組には触らない

- 指摘 1（サーバが `δ` を見てから `ε` を決め、更新をゼロにしたり別の組に合わせたりできる）: 5 のコミットメント照合で
  拒否する（`server_cannot_choose_its_contribution_after_seeing_delta`）。サーバの台帳に頼らず、D1 由来の一覧との比較でも
  拒否する（`a_known_share_is_refused`）。一覧は D1 とサーバの両方が文脈のダイジェストと照合するので、どちらかが古い
  一覧を持っていれば登録は止まる（`a_stale_list_is_refused`）。ただし両者が同じ欠けた一覧で合意している場合や、悪意ある
  当事者が省略した場合は検出できない。完全性には認証済みの履歴が要る（「本番に向けた要件」）。
- 再レビュー指摘 2（D2 がソース組の二点と `PairId` を照合していない）: 5 で照合する。二点をずらしても更新式と旧補間式は
  成り立つが、`PairId` が一致しないので拒否する（`substituted_source_shares_are_refused`）。
- 再レビュー指摘 3（失効後の再有効化）と 3 回目の指摘 1〜3: 7 の一方向の状態遷移、登録 ID と両組の照会、照会失敗時の
  不発行、active でも知識証明を検証、保存の確定まで pending を保持
  （`activation_needs_a_bound_proof_and_retries_do_not_create_pairs`、`pending_is_kept_until_the_share_is_stored`、
  `revoked_or_cancelled_enrollments_cannot_be_activated`、`registry_errors_release_nothing`）。永続化と、古い状態を
  新しい状態の上に戻さないことは保存層の責任（「本番に向けた要件」）。
- 端末検証点の復号は厳密にした: 圧縮 SEC1 の `0x02`/`0x03` だけを受け付け、正規の符号化と一致しなければ拒否する
  （k256 単体は 33 バイトの「compact」タグ `0x05` も受け付ける）。一覧は最大 `MAX_KNOWN_SHARES`（1024）件
  （`known_share_list_edge_cases`）。
- 指摘 2（組・当事者・セッションの拘束）: 別の登録・別の端末鍵・別のアカウント・別の組・別の用途のメッセージを各段で拒否
  （`messages_are_bound_to_the_enrollment`）。別の文脈の証明、別端末（D1）による確認を拒否する。
- 既存の再共有方式: 能動的安全性が分析されている再配布・動的委員会の方式（Wong–Wang–Wing の検証可能な再配布、CHURP、
  動的 proactive secret sharing）は、旧・新委員会の正直な多数と放送路を前提とする。2 者でどちらも不正をし得る本件では
  前提が成り立たないため、そのままは採用しなかった。代わりに「コミットしてから公開」と、D2 が D1 から受け取る値に対する
  検査（Feldman 型の検証点の関係、ソース組の `PairId`）を組み合わせた。D1 も信頼しない: 悪意ある D1 は、未公開でコミット
  済みの `ε` を打ち消せないので `d'` を選べない。形式的な証明はない。
- D1 は `ε` を、サーバは `d` を知らないので `d'` はどちらにも一様。D2 が見るのは `u`（`δ` で一様）と `ε` だけ。ただし
  これは各当事者が自分の寄与を一様な乱数で作り、漏らさない場合に限る（「本番に向けた要件」）。
  `new_share_is_none_of_the_others_values` はただの確認で、秘匿の証明ではない。
- ラグランジュ係数・偶数 Y: 係数は固定の識別子 {1,2} から計算（λ_D = 2、λ_S = −1）。正規化は生成時に一度だけ行う。

## 5. 失効

サーバが D1 の組の自分側（`s`）を捨てると、D1 の `d` と D2 の組の `s'` は `2d − s' = x − 2r ≠ x` なので署名にならない
（`revocation`）。署名の nonce も組に結び付く（`nonce_from_another_pair_is_refused`）。

**失効の要件（レビュー指摘 3、設計メモ）**

- 削除対象は旧組のサーバ持ち分のレコードだけでは足りない。精密な条件は「本番に向けた要件」の「削除」にまとめた。
- 任意に状態を保管できる悪意あるサーバに対しては、この構成では削除を保証できない。保証の範囲は「正直に実行し、上記を
  消去するサーバ」である。
- 協調 ECDH の部分点 `λ_S·s·P` は同じ相手 P に対して静的。失効した端末も、一度受け取った部分点（や会話鍵）で既出の相手
  との ECDH を完了でき、その相手との将来の暗号文にも及ぶ。失効の保証は「サーバが新しく協力しない」ことと定義する。
  既出の相手について失効後の暗号文まで守るには、静的な A/B を使う NIP-44/04 では無理で、会話側の鍵更新か、プロトコルの
  変更が要る。サーバは失効組に部分点を出さず、要求元の現役組を自分で選ぶ。

## 6. 協調 ECDH

`ecdh::server_partial` がサーバで `Q_S = λ_S·s·P` と DLEQ 証明（`log_G(λ_S·S) = log_P(Q_S)`、transcript に用途・A・P を
入れる）を作り、`ecdh::device_complete` が端末で証明を検証して `λ_D·d·P` を足し、x 座標を返す。サーバは結果を計算できない
（`device_complete` は端末の持ち分でしか動かない）。

- 単一鍵との一致: 相手側の `peer_secret · A`（k256）と一致、nostr crate（libsecp256k1）の NIP-44 会話鍵とも一致
  （`matches_the_peers_single_key_ecdh`）。
- パリティ: 元の秘密が奇数 Y（正規化で負にされる）／偶数 Y、相手の点が奇数 Y／偶数 Y の 4 通りすべてで、正規化前の元の
  秘密と元の点での ECDH と一致（`parity_of_secret_and_peer_does_not_matter`）。x 座標は `±x`、`±P` で変わらないため。
- 部分点のずらし、別の相手 P への流用、別の組のサーバ持ち分を DLEQ で拒否（`bad_partials_are_rejected`）。
- 指摘 4: `device_complete(share, expected_peer, partial)` は呼び出し側が要求した相手を必須で受け取り、部分点の相手と
  違えば拒否する（同じ組の別の相手の真正な部分点も拒否）。要求 ID の照合は通信層で行う。
- 指摘 5: 結果の `SharedSecret` と `ConversationKey` は用途（A/B）を持つ。A は `nip44::{encrypt,decrypt}_rpc` と
  NIP-04 だけ、B は `nip44::{encrypt,decrypt}_nip46`（平文は `id` を持つ NIP-46 の JSON オブジェクトに限る）だけ。
  B で kind 24133 の内容を暗号化・復号し、nostr crate のクライアントと往復するテストを追加
  （`signer_key_round_trips_nip46_content`）。A の NIP-46、B の RPC と NIP-04 は拒否する。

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
（形式は検証用の仮のもの）。読み込みは `import_secret(bytes, 期待する用途, 期待するグループ鍵)` で、バイト列中の用途タグを
信用しない。テスト `recovery_kit` は、キットから戻して署名でき、キットから新しい端末を作れ、別の用途・別の鍵として
読み込めないことを示す。

**復旧キットの信頼境界（レビュー指摘 6、設計メモ）**

- キットの持ち分を作る（再共有の D2 役をする）環境は、旧端末から独立した信頼境界でなければならない。旧端末のアプリと
  同じオリジンの Worker では、悪意ある旧端末に対して独立にならない。別の端末か、別オリジンで配信される専用ページで作り、
  表示・保存した後に消去する。
- キットは A と B の両方について作る。復旧後にキットの組を維持するか失効させるかを UI と手順で明示する（推奨: 復旧に
  使ったキットの組は、新端末の登録が済んだら失効させ、新しいキットを作り直す）。
- 未実装のテスト要件: B の transport 往復を含む復旧、誤アカウント・誤用途・古い世代の拒否、復旧後の旧組の拒否、片方だけ
  永続化されたときの再試行。

## 自作した暗号処理（レビュー対象）

優先度順。ソースでは module doc に `REVIEW` と書いてある。

1. **`reshare.rs` 全体**: 再共有の構成（v2）、`ε` のコミットメント、文脈ダイジェストとタグ付きハッシュの組み方、
   係数 `k = −λ_D/λ_S`、D2 の検証式と既知の組との比較、知識証明の transcript、有効化の再試行。
2. **`ecdh.rs`**: 部分点の重み（λ）、DLEQ の生成元・点の並びと transcript の中身（ドメイン分離、A・P・用途の束縛）、
   役割の制限、結果が単位元のときの扱い。
3. **`point.rs`**: ラグランジュ係数、FROST ⇄ k256 の変換（公開 API の (de)serialize 経由）、`lift_x`。
4. **`share.rs`**: `PairShare` の整合性検査、even-Y 正規化の使い方、`PairId` の導出、書き出し形式と読み込み時の照合。
5. **`nip44.rs`**: 仕様の実装（拡張プレフィックス、長さ検査、MAC の定数時間比較は `hmac` の `verify_slice`）、用途別 API と
   NIP-46 メッセージの検査。
6. **`nip04.rs`**、**`event.rs`**（NIP-01 のシリアライズを `serde_json` に任せている。`JSON.stringify` と同じエスケープ）。
7. **`sign.rs` / `dkg.rs`**: FROST の薄い包み。方針（kind）検査と nonce の一回性を型で保証している部分。

テスト専用でレビュー不要なもの: `src/tests/mod.rs` の `dealer_pair`（公式ベクトルを通すためのディーラー分割）。本番コードには
テスト用の既知鍵は入っていない。`tests/fixtures/interop.json` の相手鍵は使い捨て。

## 本番に向けた要件

通信層・永続化・KMS・Safari での検証は次の段階。ここでは、そこで守るべきことをまとめる（再レビュー指摘 1・4 を含む）。

**再共有の寄与とコミットメント（再レビュー指摘 1）**

- 登録 ID ごとに、サーバのコミットメント（`ε`）と D1 の寄与（`δ`）を一つずつ永続的に固定する。再送してよいのは同じ
  メッセージだけ。条件を変える・やり直すときは、新しい登録 ID と新しい寄与で始める。一度出した `δ` を別のコミットメントと
  組み合わせると、サーバの後出しが再び可能になる。
- 通信層には、タイムアウト・並行要求・再送・クラッシュ後の再開でこの固定が破れないことの負例テストを入れる。
- **各寄与の秘匿は、それを作った当事者の一様な乱数と、それを漏らさないことに依存する。** ハッシュのコミットメントは
  低エントロピーの値を隠さない。サーバが予測できる `ε` を使えば D1 は候補を照合して**新しい**端末持ち分 `d'` を知り得る。
  D1 が予測できる `δ` を使えば、D2 は自分の `d'` に加えて**旧**端末持ち分 `d = u − δ` を知り得る。自分の秘密を意図的に漏らす当事者を含む保証が要るなら、方式と脅威モデルを見直す。
  コードの検査（非零、既知の点との重複）は乱数の質を証明しない。
- 一覧（現役・失効済みの端末検証点）の完全性には、認証済みの履歴（端末が署名する追記型の台帳など）と、最新性・並行登録の
  扱いの設計が要る。今のダイジェスト照合は D1 とサーバの食い違いを止めるだけ。
- D1 と D2 の間の E2E 認証、サーバによる端末鍵の認証、役割ごとの認可は通信層で行う。知識証明は `d'` の所持を示すが、
  新端末の通信鍵の所持や実際の永続化は示さない。

**有効化と保存（3 回目の指摘 2）**

- 登録 ID をキーに、(1) 登録の取り消し・ソース組と結果組の失効の照合、(2) pending → active の状態更新、(3) 新しい
  サーバ持ち分の保存、を一つのトランザクションで確定させる。コアの `EnrollmentRegistry` の照会はこのトランザクションの
  中で行い、照会が失敗したら発行しない。
- 確定に失敗したら永続化された pending から再開する（同じ持ち分がもう一度作られるが、まだ保存されていないので問題ない）。
  確定後に応答を失ったときは、秘密を返さず既存の結果（`PairId`）だけを返す。`activate` と `mark_stored` はこの順序を
  型で表す（`Prepared` は状態を変えず、`mark_stored` だけが active にする）。
- `&mut self` による逐次性は一つのプロセス内に限られる。複数インスタンスでは、行ロックや条件付き更新で同じ登録 ID への
  並行な有効化と失効を直列化する。
- サービス層のテストに、クラッシュ、DB 書き込み失敗、有効化と失効の同時実行、スナップショットの復元を含める。
- メッセージ長・一覧件数（`MAX_KNOWN_SHARES`）・重複の扱いの上限は、通信層でもデコード前に適用する。

**削除（再レビュー指摘 4）**

- 再共有の値と、それで何が戻せるか:
  - `δ` だけ、または `ε` だけが残る: それだけでは何も戻らない。ただし片方を持つ当事者がもう片方を得れば `r` が分かる。
  - `r`（または `δ` と `ε` の両方）が残る: 新しいサーバ持ち分 `s'` と合わせて旧サーバ持ち分 `s = s' − 2r` が戻る。
    失効した D1 の `d` と組めば完全な鍵になる。
  - 旧サーバ持ち分そのもの（DB、スナップショット、展開済みのメモリ、KMS の過去のラップ鍵で戻せる暗号文）: 同上。
  - pending 記録: 新しい組のサーバ持ち分 `s'` を含む。旧持ち分を直接は戻さないが、その組を失効させるときは消す。
- 組を失効させるときは、その組のサーバ持ち分、その組を作った（またはその組から作った）登録の `δ`・`ε`・`r`・pending
  記録、それらが残るログ・再試行キュー・バックアップ・過去のラップ鍵を消去・期限切れにする。保持期間を決めて文書化する。
- 任意に状態を保管する悪意あるサーバに対しては、削除は保証できない。保証の範囲は「正直に実行し、上記を消すサーバ」。
- 復旧キットの読み込みは用途と公開鍵を照合するが、同じ鍵の失効組や古い世代のキットとの差し替えは `import_secret` だけ
  では分からない。運用では信頼済みの組 ID・役割・アカウント・世代・失効状態と照合する。

## 残る危険と次にやること

**危険**

- `frost-secp256k1-tr` は NCC 監査の対象外（BIP-340 用の hook、`post_dkg` の tweak、even-Y 正規化）。3.0.0 は新しい。
- 再共有は自作。v2 でサーバの後出しと組の再利用は防いだが、安全性は (a) 秘密メッセージの E2E 保護（サーバが `u` を、
  D2 が `δ` を、D1 が `ε` を見ない）、(b) D2 が D1 から信頼済みの経路で文脈と組の一覧を受け取ること、に依存する。
  形式的な証明はない。
- 失効の限界（上記「失効の要件」）: 再共有の中間値を消さないサーバ、静的な部分点による既出の相手との ECDH。
- 復旧キットの信頼境界（上記）。
- nonce: 型で一回性を保証しているのは同一プロセス内だけ。サーバが HTTP リクエストをまたいで nonce を保持する場合は、
  「署名の前に nonce を消す」永続化と、アカウント・組・用途・一回限りの署名 ID への拘束が要る（未実装）。
- 協調 ECDH のサーバは、認証済みの端末が頼めば任意の P に部分点を返すオラクル。端末の認証・レート制限・記録が要る。
  サーバはどの相手と通信しているか（P）を知る。
- NIP-04 は認証のない CBC。本番では呼び出し元を認証し、イベント経由なら署名を先に検証し、暗号文の大きさを制限し、
  外部に返す失敗を一つにまとめる（パディングオラクル対策）。
- zeroize は best effort。ChaCha20・AES・CBC は `zeroize` 機能を有効にし、HKDF の PRK は消去し、UTF-8 検査はコピーの前に
  するようにした。それでも `k256::Scalar` や FROST の `SigningShare` は `Copy` でスタックにコピーが残り得る。HKDF・HMAC の
  内部状態、FROST の `serialize` が返す `Vec`、WASM/JS 境界のコピーは消去できない。
- **端末側の持ち分の保存**: 予定は IndexedDB に平文（`export_secret` の出力）。同じオリジンで動くコードはすべて読めるので、
  秘密を扱うページは専用のオリジンに分け、そのオリジンにはサードパーティのスクリプトを入れない（CSP で縛る）。サーバ側の
  持ち分は KMS の境界で守る。端末側の暗号化（WebCrypto の非エクスポート鍵、passkey PRF など）は今回はしない。
- DKG・再共有のメッセージは Rust の型のままで、通信形式とセッション管理は未実装（再共有は文脈で拘束済み）。
- NIP-44 の拡張プレフィックスは新しく、65536 バイト以上は他の実装と相互運用できない可能性がある。
- `dleq` 0.4.1 と `flexible-transcript` 0.3.4 は監査後の版（差分は上記の通り小さい）。

**次にやること**

1. 再共有 v2 を暗号の専門家にレビューしてもらう。2 者・不正な多数を前提にした再共有の文献をもう一度当たる。
2. 組の一覧（現役・失効済みの端末検証点）を、端末が署名して同期する台帳にする（サーバの台帳だけに頼らないため）。
3. 通信形式: 各メッセージのシリアライズ、E2E 暗号化の経路（端末間は QR／サーバ中継の暗号文）、要求 ID の照合。
4. サーバ側の nonce 永続化と一回性、失効時の削除対象（上記）の実装。
5. 復旧キットの生成環境と、上記の未実装テスト。
6. `frost-secp256k1-tr` の版を固定したまま、上流の監査や修正を追う。

## PR #1 のレビュー（Codex）への対応

| 指摘                                 | 対応                                                                                   | テスト                                                                                                                                               |
| ------------------------------------ | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 致命的 1: サーバの後出し・組の再利用 | `ε` の事前コミットメント、D1 由来の全組の一覧との比較、非零の更新                      | `server_cannot_choose_its_contribution_after_seeing_delta`、`a_known_share_is_refused`、`tampered_contributions_are_caught_before_activation`        |
| 重要 2: 拘束・知識証明・再試行       | `EnrollmentContext` に全メッセージを拘束、D2 の知識証明、`activate(&self)`             | `messages_are_bound_to_the_enrollment`、`activation_needs_a_bound_proof_and_is_retriable`                                                            |
| 重要 3: 失効の削除範囲・静的な部分点 | 設計メモ（5 章）に要件として記載。コードは変更なし                                     | —                                                                                                                                                    |
| 重要 4: ECDH の期待する相手          | `device_complete` に `expected_peer` を必須化                                          | `bad_partials_are_rejected`                                                                                                                          |
| 重要 5: 用途の境界                   | `SharedSecret`・`ConversationKey` に用途、操作別 API、`import_secret` で用途と鍵を照合 | `signer_key_round_trips_nip46_content`、`user_key_refuses_nip46_content`、`nip04::signer_key_is_refused`、`export_import_round_trip`、`recovery_kit` |
| 重要 6: 復旧キットの信頼境界         | 設計メモ（8 章）に要件として記載                                                       | —                                                                                                                                                    |
| 軽微: nonce の組への拘束             | `Nonce` に `PairId`                                                                    | `nonce_from_another_pair_is_refused`                                                                                                                 |
| 軽微: zeroize・UTF-8                 | 暗号プリミティブの `zeroize` 機能、PRK の消去、UTF-8 検査をコピーの前に                | —                                                                                                                                                    |
| 軽微: 端末側の保存の記述             | IndexedDB に平文の予定、オリジン分離の要件に揃えた                                     | —                                                                                                                                                    |
| 軽微: NIP-04 のパディングオラクル    | 設計メモ（危険）と `nip04::decrypt` の doc に記載                                      | —                                                                                                                                                    |

再レビュー（`ed065ac` に対して）:

| 指摘                       | 対応                                                                                                                     | テスト                                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| 重要 1: 寄与の時系列と秘匿 | 「本番に向けた要件」に記載（登録 ID ごとの固定、秘匿は作った当事者の乱数次第）。`reshare.rs` の「D1 は信頼される」を訂正 | —                                                                                                                    |
| 重要 2: ソース組の照合     | D2 が二点から `PairId` を再計算して照合、単位元と旧補間式も検査。一覧のダイジェストを文脈に入れ D1・サーバ・D2 が照合    | `substituted_source_shares_are_refused`、`a_stale_list_is_refused`、`a_known_share_is_refused`（重複の分岐そのもの） |
| 重要 3: 再有効化の防止     | `ServerEnrollment`（pending → active → revoked）、再試行は `AlreadyActive`、失効記録を有効化の前に照合                   | `activation_needs_a_bound_proof_and_retries_do_not_create_pairs`、`revoked_enrollments_cannot_be_reactivated`        |
| 重要 4: 削除要件の精密化   | 「本番に向けた要件」の「削除」                                                                                           | —                                                                                                                    |
| 軽微: B 経路の契約         | `nip44::{encrypt,decrypt}_nip46` の doc に、形の検査だけであること、呼び出し側の照合項目、JSON 解析の複製を明記          | —                                                                                                                    |
| 軽微: エクスポートの説明   | 片側の持ち分で、もう一方の協力が要ることを明記                                                                           | —                                                                                                                    |
| 軽微: テストのコメント     | 秘匿の確認でないこと、失効テストの内容を正確に                                                                           | —                                                                                                                    |

3 回目のレビュー（`ae3de5b` に対して）:

| 指摘                              | 対応                                                                                                                                                                                     | テスト                                                                                    |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 重要 1: 取り消した pending の復元 | 全状態に `EnrollmentInfo`（登録 ID・アカウント・用途・ソース組・結果組）。有効化前に `EnrollmentRegistry` で登録 ID の取り消しと両組の失効を照会。照会は `Result` で、失敗時は発行しない | `revoked_or_cancelled_enrollments_cannot_be_activated`、`registry_errors_release_nothing` |
| 重要 2: 状態更新と保存の分離      | `Prepared` は pending のまま、保存後の `mark_stored` で active。トランザクションの要件は「本番に向けた要件」                                                                             | `pending_is_kept_until_the_share_is_stored`                                               |
| 重要 3: active で証明を検証しない | どの状態でも同じ transcript で知識証明を検証                                                                                                                                             | `activation_needs_a_bound_proof_and_retries_do_not_create_pairs`                          |
| 軽微: 再試行の返り値・照会失敗    | 返すのは `PairId` と明記、`Error::Lookup`                                                                                                                                                | —                                                                                         |
| 軽微: 一覧の上限と境界            | `MAX_KNOWN_SHARES`、順序・重複・不正点・単位元・タグの直接テスト。テストで見つかった `0x05` タグの受理を修正                                                                             | `known_share_list_edge_cases`                                                             |
| 軽微: δ/ε で漏れる対象            | `reshare.rs` と本番要件で区別（ε → 新端末持ち分、δ → 旧端末持ち分）                                                                                                                      | —                                                                                         |

## 開発メモ

- このマシンには C コンパイラがないため、zig cc を `cc` に見立てたラッパ（`--target=<triple>` を落とす）を PATH に足して
  作業した。リポジトリには入れていない。本番の依存は純 Rust なので wasm32 では C は不要。C が要るのはネイティブのテスト
  だけ（nostr crate が libsecp256k1 をリンクする）。
- 相互運用フィクスチャの再生成: `cargo test -p rime-core -- --ignored write_interop_fixture`。
