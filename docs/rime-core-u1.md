# rime-core の暗号と通信形式（U1）

`docs/architecture.md` 8 章の U1（2.4 の a〜h）の実装メモ。範囲は `crates/rime-core/src/**`（`nip46.rs` を除く）。
既存の方針（用途 A/B の分離、`PairId` と登録文脈への拘束、状態機械、`Prepared` と `mark_stored`、保存確認、SEC1 正規形、
zeroize）は変えていない。

- PR #9（この文書の 1〜6 章）: U1-a 通信形式、U1-b サーバの永続形式、U1-c DKG の保存確認、U1-d 端末間の封筒と
  ペアリング、U1-e 端末鍵、U1-f イベント署名の検証、U1-g A のイベント ID への署名。
- PR 2（7〜8 章）: U1-h 権限ログの暗号（Issue #7 の U1-h 分を含む）、取り込みの移管の証明（`TakeoverProof`）。

## 1. 通信形式（U1-a、`wire.rs`）

- すべてのメッセージは `"rime" ‖ kind（1 バイト）‖ version（1 = 今の版）` の 6 バイトで始まり、続きは固定長の欄か、
  `ForNewDevice` の既知の組の一覧だけが 2 バイトの件数つき。`Wire` トレイト（`to_bytes` / `from_bytes`、`MAX_LEN`）。
- デコードの順: 全体の長さを `MAX_LEN` と比べる → 見出し（magic・kind・version）→ 各欄。一覧は件数を
  `MAX_KNOWN_SHARES` と比べてから、残りの長さが件数 × 33 にちょうど等しいことを確かめて読む（確保の前に止める）。
- 一つの値に一つの符号化だけ: 点は厳密な圧縮 SEC1（`02`/`03` だけ、単位元なし、正規形）、スカラーは群の位数未満、
  x-only 鍵は曲線上、末尾の余りなし。FROST の DKG パッケージは、デコードの前に 2-of-2 の長さちょうど（round 1 は
  137 バイト = 係数 2 個、round 2 は 37 バイト）であること、デコードして再エンコードしたバイト列が一致すること、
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

## 7. 権限ログの暗号（U1-h、`sync.rs`）

JS/WASM（rime-core）の暗号だけで動き、WebCrypto を使わない（4.4.5）。

- **世代の鍵**（`EpochKeys`）: アカウントと世代ごとに乱数の 32 バイトを二つ（暗号化の鍵とタグの鍵）。zeroize、`Clone` なし。
- **封**（`wrap_keys` / `open_wrap`、`rime_api::SyncKeyWrap`）: 作者の端末鍵からメンバーの端末鍵へ。鍵は
  `HKDF-SHA256(salt = "rime/sync/v1/wrap", ikm = x(k_作者·K_メンバー), info = アカウント ‖ 世代 ‖ 作者 ‖ メンバー)`、
  中身（アカウント ‖ 世代 ‖ 二つの鍵）を NIP-44 v2 の構成で封をする。内側の平文は 104 バイト、パディング後 128 バイト、見出しと nonce・長さ前置・MAC を含めた
  封の wire は 200 バイト（API の上限 256）。別の受け手・
  アカウント・世代・送り主のラベルでは開かない。
- **記録**（`seal_record` / `open_record`）: 暗号化の鍵は世代の鍵から記録の位置で導く
  （`HKDF-expand(enc, "rime/sync/v1/record" ‖ アカウント ‖ 世代 ‖ seq ‖ 作者)`）。同じ暗号文を別の位置に置き直すと
  開かない。端末鍵は `header_digest` に BIP-340 で署名する。印無しヘッダは `rime/sync/v1/header` で従来の欄を取り、
  印付きヘッダは `rime/sync/v2/header` で同じ欄の末尾に `rules_id` の 32 バイトを加える。鎖は
  `header_hash`（`rime/sync/v1/header-hash`、digest と署名）で、`prev_hash` と `SyncHead::hash` はこの値。
  `ciphertext_hash` は暗号文のバイト列の SHA-256（`server::ciphertext_hash`）。サーバは `server::verify_header` と
  `server::header_hash` を使う（同じ定義を端末とサーバが共有する）。
  `open_record` は アカウント・世代・鎖・作者がその世代のメンバー・暗号文のハッシュ・署名・復号の順に確かめる。
- **一意タグ**（`EpochKeys::unique_tag`）: `HMAC-SHA256(タグの鍵, "rime/sync/v1/tag" ‖ ラベル ‖ 部分…)`（各部分に
  4 バイトの長さ前置）。`request_tag`（`req` ‖ クライアント ‖ 要求 ID）、`secret_tag`、`retry_tag`（ジョブ ID）。
- **チェックポイント**（`seal_checkpoint` / `open_checkpoint`）:
  - **二段**: 作る側はまず新しい世代の鍵を作り（`EpochKeys::generate(account, epoch, rng)`）、その鍵の `request_tag` 等で
    持ち越すタグを作ってから `seal_checkpoint(author, keys, draft, rng)` に鍵ごと渡す。こうしないと、新しい世代で同じ要求が
    来たときのタグが持ち越したタグと衝突しない（サーバの一回性の索引が効かない）。試験
    `a_repeated_request_collides_with_the_carried_tag`（読む端末が同じ入力から作ったタグが断片にあり、旧世代のタグとは違う）。
  - 作る側はメンバーちょうど全部（作者を含む）に封をし、本文を暗号化して `EpochPart` に分け
    （各断片の暗号文 32 KiB まで、タグ 128 個まで。タグが暗号文より多いときは本文に 0 の詰め物を足して全断片に
    暗号文を持たせる）、`ciphertext_hash` = `parts_root` のヘッダに署名する。`SealedCheckpoint::publish(op_id)` が
    `PublishEpoch` を作る。本文の長さは確保の前に積算（桁あふれ検査つき）して 4 MiB
    （`MAX_CHECKPOINT_PLAINTEXT`）以下を確かめる。暗号文の上限 `max_checkpoint_ciphertext()` は NIP-44 のパディングと
    拡張長前置（平文 65536 バイト以上は 6 バイト）を数えた値で、書く側も読む側もこの一つの値を使う（試験
    `the_largest_checkpoint_and_the_prefix_boundary_read_back`: 65535・65536・65537 バイトと最大の本文）。
  - 本文（`CheckpointBody`、暗号文の中なので `parts_root` を通じて署名に覆われる）の先頭は**作者の `wraps_root`・
    メンバーの版・メンバーの鍵の一覧**（並べて重複なし）。続いて未解決の仮記録（`Provisional`: 元の位置
    `origin_seq`・ジョブ ID・中身）、状態（WebApp の形式、ここでは不透明）、詰め物。
  - 暗号化の鍵は `rime/sync/v1/checkpoint` ‖ アカウント ‖ 世代 ‖ seq ‖ 作者 ‖ 候補 で導く。
  - 読む側（`open_checkpoint`。断片を取る前に `check_checkpoint_info` で件数の範囲を確かめる）: (0) **大きさを先に**:
    断片と封の数が `CheckpointInfo` どおり、各断片のタグ 128 個以下・データが 32 KiB 以下、断片のデータの復号後の合計が
    `max_checkpoint_ciphertext()` 以下、各封が 256 バイト以下（ダイジェスト・署名・復号の前）。続いて信頼の起点
    （`CheckpointTrust`）: `known_head` があれば `CheckpointInfo.base` がそれに一致、作者が `authors` の中 → (1)
    `rime_api::verify_checkpoint` → (2) ヘッダのアカウントと作者の署名 → (3) 封がちょうど `wrap_count` 個・受け手が
    重複なし・すべてこの世代で作者が送り主・取った封の `wraps_root` がサーバの申告と一致、自分の封を開く → (4) 断片を
    つないで復号 → (5) 本文の `wraps_root`・メンバーの版・メンバーの一覧が、取った封と `CheckpointInfo` に一致し、
    自分と作者がメンバー。どこかで合わなければ何も返さない（古い権限で署名しない）。
- **Issue #7（U1-h 分）**:
  - 取った封とサーバ申告の根が互いに一致しても、復号した作者の根・メンバー一覧と違えば拒否する
    （`tests/sync.rs` の `the_author_s_member_list_decides`。封の削除と根の付け替え、送り主の付け替えを含む）。実際の署名と
    復号を通す。
  - **チェックポイント前後の遅延確定でも logout が勝つ**: 未解決の仮記録を元の位置（`origin_seq`）つきでチェックポイントに
    残す形にした。確定は仮の記録の位置で効くので、その後の logout（状態にその位置ごと入る）が勝つ。試験
    `a_late_confirmation_does_not_undo_a_logout_across_a_checkpoint`: 仮の connect（seq 1）→ logout（seq 2）→ 世代交代
    （seq 3、新しい端末 D3 を含む）→ 遅れた確定（seq 4）。旧世代を読めない D3 が、次の署名の要求を拒否する（畳み込みは
    試験の中の模型。本物の畳み込みは U8）。位置を持たずに確定を末尾で効かせると logout が負けることも同じ試験で示した。
  - 読み取りの件数の上限（`1 ≤ part_count ≤ MAX_EPOCH_PARTS`、`1 ≤ wrap_count ≤ MAX_MEMBERS`（= 144。API の `MAX_EPOCH_WRAPS` = 1024 より小さい。`crates/rime-core/src/sync.rs:1679-1689`））は
    `check_checkpoint_info`。
- 端末の失効で新しい世代を作り、残るメンバーにだけ封をするので、失効した端末は以後の記録を読めない（封がない）。
- **信頼の起点**（`TrustAnchor`、再レビューの重要 1）: チェックポイントの署名と本文の一覧は同じ候補から来るので、それだけでは
  「正規の作者が認めた状態」にならない。作者の根拠はサーバの応答からは取らず、端末が持つ**信頼の起点**から順にたどる。
  - `TrustAnchor` = アカウント・最後に検証したチェックポイントの世代と head・**次の世代を公開してよい端末**（publishers）。
    publishers は各チェックポイントの作者が決める（現役のブラウザ端末。キットは読むだけなので入れない）。チェックポイントの
    データの先頭に**公開の一覧**として置き、`parts_root` を通じて作者の署名に覆われる（メンバーでない世代でも読める）。
    一覧はメンバーの部分集合で、書く側と読む側の両方が確かめる（上限 128）。
  - 起点の出どころ（どれもサーバではない）: 最初の端末は `TrustAnchor::first(account, 自分の鍵)`、公開した端末は
    `SealedCheckpoint::anchor()`、読んだ端末は `OpenedCheckpoint::anchor`。**新しい端末とキット**は、D1 の起点を
    `ForNewDevice` と一緒にペアリングの封筒で受け取る（`channel::seal_bundle`、QR の秘密で認証、
    `OpenedBundle::anchor`）。キットはこれをファイルに書く。`TrustAnchor` は `Wire` で保存する（IndexedDB・キットのファイル）。
  - **間の記録と履歴**（再々レビューの重要 2）: 起点の head は最後に検証した位置で、チェックポイントの後の通常の記録を
    `TrustAnchor::extend(headers, members)` でたどって進める（ヘッダだけ。seq の連続・`prev_hash` の鎖・同じアカウントと
    世代・タグ数の上限・作者の署名、メンバーが分かれば作者がその中）。次のチェックポイントの base は、進めた head と
    **完全に一致**しなければならない（同じ作者・同じ世代・大きい seq でも、別の履歴の上に作られたものは拒否）。試験
    `a_checkpoint_on_another_history_is_refused`。
  - **キットからの復旧と公開権の引き継ぎ**: チェックポイントの公開部には publishers のほかに **recoverers**（メンバーのうち
    復旧に使えるキット = `active` と期限前の `revocation_pending` の**全部**。publishers とは重ならない）を置く。
    - **件数の契約**: 復旧に使えるキットはアカウントあたり `sync::MAX_RECOVERERS`（16）まで。U3 はキットの登録の開始時に、
      復旧に使えるキット（猶予中を含む）がすでに 16 個なら新しいキットを受け付けない（`rate_limited`、`retry_after_ms` は
      最も早い `revocation_at` まで）。こうすると、どの時点でも復旧に使えるキットを全部 recoverers に載せられ、上限に
      達しても既存のキットはどれも復旧に使える（猶予は縮めない、4.5）。書く側は 17 個目を拒否する（試験
      `every_kit_that_can_recover_fits`: 16 個は載り、チェックポイントと起点を通って残る、17 個は作れない）。
      `docs/architecture.md` 4.5 にも同じ上限を書いた。
    - **現役のブラウザも同じやり方**: publishers は現役のブラウザちょうど全部（M2）なので、現役のブラウザはアカウントあたり
      `MAX_BROWSERS`（= `MAX_PUBLISHERS` = 128）まで。メンバーは最大 `MAX_MEMBERS` = 144（封の上限 1024 以下、書く側・読む側
      とも 144 を超える一覧を拒否）。U3 は登録の開始時と有効化（T2）で `sync::admit(SlotKind, 占有, 端末鍵)` を使い（枠は端末鍵ごとに一つ、A と B と T2 は同じ
      枠）、
      上限ちょうどで新しい登録を拒否する（メンバーの版が変わる前）。`check_publish` も上限を超える台帳を拒否する。試験
      `the_account_limits_fit_one_checkpoint`（128 台＋16 個で公開・サーバの役割照合・起点の往復・`follow` が通る、
      129 台目は書く側・台帳とも拒否）、`the_last_slot_is_one_device_s`（127 台 → 端末 N の A → B → 再送 → T2 で 128 台、
      その間の別の端末 M は拒否、一台失効すれば M が入れる。キットの 15 → 16 も同じ）、`the_wrap_count_is_bounded_by_the_members`
      （取得前の件数検査は 144 で通り 145 で拒否）。
    - **grant**: 全ブラウザを失ったとき、キット K は復旧（4.7。K の A・B の組をソースとし、新しいブラウザ N を
      `new_device_key` とする二つの再共有）で N の A と B が active になってから、最新まで進めた起点から
      `sync::grant_recovery(kit, &anchor, 自分の組, &RecoveryEvidence)` で、N に**次の一世代だけ**の公開権を与える。
      `RecoveryEvidence` は K が D1 として作った二つの `EnrollmentContext` と、N の二つの結果の組（`Accepted` の
      `pair_id`）。`RecoveryGrant` はアカウント・次の世代・base（起点の head）・K・証拠に K の端末鍵で署名したもの
      （タグ `rime/sync/v1/recovery-grant`）。K は自分の組がソースでない証拠、別アカウント、A/B の取り違え、別の新端末、
      同じ登録の重複、自分や他の recoverer への付与を拒否する。
      チェックポイントの公開部では `wraps_root` の直後の 1 バイトで、grant 無し（0）、通常の grant（1）、
      [ログ復旧版の grant](i6-log-repair.md)（2）を区別する。印 2 の grant は通常の署名対象に復旧の範囲と規則などを加え、
      `rime/sync/v1/log-repair-grant` で署名する。
    - **作者の規則（一か所）**: 書く側・読む側（`TrustAnchor::open`・`TrustAnchor::follow`）・サーバの公開の確認
      （`TrustAnchor::check_publish`）は、同じ一つの関数（`sync.rs` の `authorize_author`）で作者を判定する。条件の一覧は
      `RecoveryGrant` の doc にだけ書き、ここに写す:

      | 記号   | 条件                                                                                                                       | 書く側           | 読む側                         | サーバ |
      | ------ | -------------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------ | ------ |
      | P1     | grant がなく、作者が前のチェックポイントの publisher（grant が付いていれば必ず G1–G9 を満たす。余分な grant は無視しない） | —                | ✓                              | ✓      |
      | W1     | 取った封の根が、署名された公開部の作者の `wraps_root` に一致（サーバ申告の `CheckpointInfo` だけでなく）                   | —                | ✓（`follow` も）               | ✓      |
      | G1     | grant がこのアカウント・この世代・この base のもの                                                                         | ✓                | ✓                              | ✓      |
      | G2     | 証拠がこのアカウントの A と B の、別々の二つの登録で、新端末が一つ                                                         | ✓                | ✓                              | ✓      |
      | G3     | 証拠の新端末 = 作者                                                                                                        | ✓                | ✓                              | ✓      |
      | G4・G5 | 付与者が前の recoverer で、作者は前の recoverer でない                                                                     | （前を知らない） | ✓                              | ✓      |
      | G6     | 作者がこの世代の publisher で recoverer でない（ブラウザとして公開する）                                                   | ✓                | ✓                              | ✓      |
      | G7     | 付与者がこの世代の publisher でも recoverer でもない                                                                       | ✓                | ✓                              | ✓      |
      | G8     | 付与者がこの世代の封の受領者（= メンバー）でない（復旧の後に失効し、新しい鍵を受け取らない）                               | ✓                | ✓（`follow` も封の一覧を取る） | ✓      |
      | G9     | 付与者の署名                                                                                                               | ✓                | ✓                              | ✓      |
      | R1     | 二つの登録が存在し、アカウント・用途・ソース（付与者の端末と組）・新端末（作者）・結果の組が証拠どおり                     |                  |                                | ✓      |
      | R2     | 登録の新端末がブラウザ（`new_device_kind: browser`。キットからキットへの交代は grant にならない）                          |                  |                                | ✓      |
      | R3     | 両方の結果の組が active                                                                                                    |                  |                                | ✓      |
      | R4     | 有効化（T2）の時点で付与者が復旧に使えた（その後の自己失効は可）                                                           |                  |                                | ✓      |
      | M1     | 封の受領者が、そのメンバー版の台帳のメンバーちょうど全部                                                                   |                  |                                | ✓      |
      | M2     | publishers が台帳の現役のブラウザちょうど全部（キットを載せない）                                                          |                  |                                | ✓      |
      | M3     | recoverers が台帳の復旧に使えるキットちょうど全部（一つも落とさない）                                                      |                  |                                | ✓      |

      どの入口も、前提として: 世代 = 起点 + 1、base = 起点（サーバは今の）head にちょうど一致、断片と封の件数と大きさ、
      断片の根と作者の署名、作者と公開の一覧がメンバー、publishers と recoverers が重ならない。

    - **公開の確定（サーバ、U3）**: サーバはアカウントごとに `TrustAnchor` を持ち（`first` から始め、公開が確定するたびに
      `check_publish` の戻り値に置き換える）、公開のトランザクションの中で
      `anchor.check_publish(今の head, header, info, parts, wraps, registry)` を呼ぶ。読む側と同じ規則に、grant の R1–R4
      （`RecoveryFacts::new_device_is_browser` を含む）と、どの世代にも M1–M3（`PublishRegistry::roles`: そのメンバー版の
      現役のブラウザと復旧に使えるキット）を足したもの。M1–M3 で、正しい作者が誤って作った役割の一覧（キットを publisher に
      する、キットを一つ落とす）も公開されず、P1 の根拠になる前の名簿は台帳と一致したものだけになる。失効が効いた後の K からの
      新しい復旧は、サーバが再共有を受け付けないので登録が完了せず、R1 で通らない。試験 `a_grant_rests_on_a_completed_recovery`
      （登録なし・別の登録の事実・ブラウザでない・片方だけ active・有効化時に K が復旧できなかった・改ざんを拒否、自己失効は
      通る）、`server_and_readers_refuse_the_same_grants`、`the_server_checks_the_roles_against_its_registry`（受領者は正しい
      まま役割だけ違う、キットが一つ欠ける、余分・不足の受領者を拒否）、`follow_checks_the_wraps_against_the_signed_root`
      （付与者の封を除いた封とサーバ申告の根・件数が互いに一致しても `follow` が拒否）、`an_extra_grant_is_not_ignored`。
    - **読む側**: 上の表の P1 か G1–G9、と W1。M1–M3 も読む側には台帳なしに分からないのでサーバの公開条件に依る。登録が実際に完了したこと（R1–R4）は読む側にはサーバの台帳なしに分からないので、
      サーバが公開の条件として `check_publish` を行うことに依る（4.4.5 の他の公開条件と同じ前提）。盗まれた有効なキットは
      もともと復旧できる（4.6 の 72 時間の猶予が防御）ので、grant はその範囲を超えない。
    - 試験 `a_device_recovered_by_a_kit_publishes_and_old_anchors_accept_it`（旧ブラウザが全て不在 → キットから N を実際に
      再共有と保存確認で復旧 → K を外して N が公開 → サーバの照合 → 古い起点を持つ別のキットが受理、N の次の世代も受理。
      grant なし・K を残した世代・別の base・別の鍵を拒否）。
  - ペアリングで保存する起点は、同じペアリングの中で後退しない。世代と head の seq の**両方**が前以上のときだけ置き換え、
    両方が前以下なら今のものを保つ。世代と seq の向きが食い違う起点（世代が大きいのに seq が小さい等）や、同じ位置の
    別の起点は一本の履歴にないので拒否（`PairingSession::anchor`）。試験 `the_pairing_anchor_never_moves_back`、
    `pairing_anchors_must_agree_on_epoch_and_head`。
  - たどり方: 起点の次の世代から順に一つずつ。メンバーの世代は `TrustAnchor::open`、メンバーでない世代（加わる前に
    公開された世代）は `TrustAnchor::follow`（公開のデータ・封の一覧と署名だけ）。どちらも、世代 = 起点 + 1、base が（間の記録で進めた）起点の
    head にちょうど一致、作者が起点の publishers の中（または上の grant）、を求め、次の起点を返す。読むだけの鍵（キット）や publishers から
    外れた端末が作者のもの、世代を飛ばしたもの、起点より前の base のものは拒否する。
  - これで、キットを作った端末と最新の世代を公開した端末が違っても復旧できる。試験
    `a_kit_recovers_from_epochs_another_device_published`（D1 がキットを作り、D2 が世代 2・3 を公開し、D1 を失効、キットだけで
    最新まで開く。作った端末だけを信頼すると開けないことも示す）、`an_epoch_before_joining_is_followed_publicly`、
    `only_a_publisher_of_the_previous_epoch_authors_the_next`、`a_new_device_starts_from_the_anchor_in_its_pairing_box`。
  - `open_checkpoint` と `CheckpointTrust`（作者と既知の head を呼ぶ側が直接渡す形）は下位の入口として残す。
  - 前提（U3・U8・U10、API の型は変えない）: サーバは起点以後の**すべてのチェックポイント**（ヘッダ・断片・封）を読み出せる
    ように保つ（`/v1/sync/records/after/{seq}` の `checkpoint` 項目と断片・封の GET）。起点が古いキットはそれを順にたどる。
    起点からの鮮度（最新の head まで来たか）は保証しない（Issue #7 の (B)）。
- 記録の検証も書き手の上限（タグ 16 個、暗号文の長さ）を先に確かめる（`verify_header` はタグの数を digest の前に）。試験
  `oversized_inputs_are_refused_first`。
- `RecordDraft`・`CheckpointDraft`・`Provisional`・`CheckpointBody`・`OpenedRecord` の `Debug` は平文・状態・仮記録の中身を
  出さない。仮記録の中身は `Zeroizing`（試験 `debug_shows_no_plaintext`）。

## 8. 取り込みの移管の証明（`import::TakeoverProof`）

- `import_nsec(nsec, account, enrollment_id, origin, expires_at, rng)` が、nsec を扱っている間に作る（nsec の入口は
  増やしていない。結果の `NsecImport::takeover`）。`origin` はサーバの公開 origin（正規形でなければ拒否）。
- 証明: serai `dleq` の単一生成元（G）の知識の証明。transcript のラベル `rime/import/v1/takeover`、中身は origin・
  アカウント・登録 ID・取り込みの文脈ダイジェスト・`expires_at`・A（偶数 Y の点）。符号化は見出し ‖ c ‖ s（70 バイト）。
- 検証（サーバ）: `TakeoverProof::from_bytes` → `verify(origin, &ImportContext, expires_at, now)`（`now > expires_at`
  なら拒否。どこまで先の `expires_at` を受け付けるかはサーバの方針）。
- **BIP-340 署名ではない**: challenge は transcript（Blake2b）で `BIP0340/challenge` ではなく、符号化も別。組の協調署名
  （`sign_event_id`）で任意の 32 バイトに署名できる相手でも、この証明は作れない。試験
  `a_cooperative_bip340_signature_is_not_a_takeover_proof`: 組で作った BIP-340 署名は、そのままではデコードできず、見出しを
  付けても検証を通らない。

## 自作した暗号処理（レビューの重点）

PR #9 の分（1〜8）と PR 2 の分（9・10）。それぞれ優先度順。ソースでは module doc に `REVIEW` と書いてある。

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
9. **`sync.rs`**: 封の鍵の導出と中身、記録とチェックポイントの位置で導く鍵、ヘッダの digest と鎖のハッシュの欄、
   タグの HMAC の入力、チェックポイントの分割（詰め物）と、読む側の検査の順（特に作者の一覧と取った封の照合）。
10. **`import.rs` の `TakeoverProof`**: transcript の中身と、BIP-340 と混ざらないこと。

## 残り・決めたこと

- サーバの DKG の途中状態（`Part1State`・`Part2State`）の永続形式は作っていない（2.4 の U1-b の一覧にない）。
  ラウンドの間はメモリに持つか、登録をやり直す（U3 が決める）。必要なら U1 で足す。
- `EnrollmentContext` は JSON ではなく二進の形にした（D2 は `PairingSession` の中で照合するので JS は解釈しない）。
- `PairId::from_bytes` を公開した（API や保存層から読んだ ID を `SignNonceBinding` 等に渡すため。識別子にすぎない）。
- `import_nsec` に `origin` と `expires_at` を足した（2.3 の `importNsec` の引数が増える。U2 が合わせる）。
- 最初の世代（チェックポイントがない世代）のメンバーは、その世代の封の作者（最初の端末）だけとして扱う前提。端末が増えると
  メンバーの版が変わって次の世代が要る（4.4.5）。
- 権限の畳み込み（仮記録・確定・狭める変更の規則）は U8 の持ち物。rime-core は位置を運ぶ形式と、それで足りることの試験だけ。
