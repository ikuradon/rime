# 既存 nsec の取り込みと新規端末の保存確認（crates/rime-core）

- ブランチ: `ikuradon/rime-nsec-import`（`main` = PR #1 マージ後から分岐）
- 実装: `crates/rime-core/src/import.rs`（取り込み）、`crates/rime-core/src/storage_check.rs`（保存確認）、
  `reshare.rs` の `ServerEnrollment`（状態機械への組み込み）、`sign.rs`（署名の共通部分の切り出し）。
- テスト: `src/tests/import.rs`、`src/tests/check.rs`、`src/tests/reshare.rs`（保存確認の流れに更新）、
  `tests/wasm.rs`（wasm32 で取り込み → 保存確認 → 端末追加）、`packages/crypto-interop`（nostr-tools で取り込んだ組の署名を
  元の nsec の npub で検証）。
- 検証: `just check` と `just build` が通る。

## 結論

- **取り込み**: 信頼済みの端末の中で nsec を 2-of-2 の組（用途 A）に分割する。A は元の鍵そのもので、Taproot tweak を
  掛けない。取り込んだ組の署名は、元の nsec の npub で nostr crate（libsecp256k1）と nostr-tools（noble）が検証する。偶数 Y・
  奇数 Y の両方をテストした。取り込んだ組は普通の組として、既存の再共有で端末追加・失効・復旧キット作成ができる。
- **保存確認**: 新しい組（再共有でも取り込みでも）は、端末が**保存先から読み戻した持ち分**でサーバとテスト署名を通すまで
  有効化されない。テスト署名はドメイン分離した確認用メッセージだけに対するもので、任意のハッシュに署名する入口はない。
- **限界**: 取り込む前の nsec を知っている人は、取り込み後も Rime と無関係に署名・復号できる（「取り込みの限界」）。

## 1. 取り込み（`import.rs`）

### 流れ

1. サーバ → 端末: アカウント ID と、一回限りの登録 ID（取り込み用）。
2. 端末（WebApp）: `import::import_nsec(nsec, account, enrollment_id, rng)` が `NsecImport` を返す。
   - `context: ImportContext`（アカウント・登録 ID・A。公開）
   - `device: PairShare`（端末が保持する値。保存して読み戻し、保存確認に使う）
   - `for_server: ForServerImport`（サーバ向けの値。サーバの持ち分 `s` と、検査に要る公開値 `D`・`S`・文脈。サーバへの
     暗号化経路で送り、送ったら捨てる）
3. サーバ: `import::server_accept_import(account, enrollment_id, for_server)` が、自分が発行したアカウントと登録 ID に
   一致するか、`s·G = S`、`2D − S = A`、A が偶数 Y、どれも単位元でないかを確かめ、pending の `ServerEnrollment`
   （ソース組なし）を返す。
4. 以後は再共有と同じ保存確認（下記 3 章）で active にする。

「サーバ向けの値」と「端末が保持する値」は型で分けた。`ForServerImport` は `PairShare` ではなく、サーバ側で
`server_accept_import` を通さないと何にもならない。端末の `PairShare` にはサーバの秘密は入らない。

### A は元の npub と一致する（tweak なし）

- DKG 経路は `frost-secp256k1-tr` の `post_dkg` が BIP-341 の tweak を足した `Q` を A にしている（`crypto-spike.md` 1 章）。
  取り込みは DKG を通らず、生の部品から `PairShare::from_parts` で組を作るので tweak は入らない。`A = x·G` そのもの。
- 偶数 Y: `x·G` の y が奇数なら、分割の前に `x` を `−x` にする（`−x·G` は x 座標が同じ）。DKG 経路の `into_even_y` と
  同じ正規化で、BIP-340 の署名者もこうする。npub（x-only）は変わらない。
- 分割の後に、組の x-only 公開鍵が nsec から計算した x-only 鍵と一致することを確かめる（一致しなければエラー）。
- テスト `imported_pair_signs_under_the_original_npub` は、偶数 Y と奇数 Y の鍵それぞれで、A が nostr crate の
  `Keys::parse(nsec)` の公開鍵と一致し、取り込んだ組で署名したイベントが nostr crate で検証され、イベントの `pubkey` の
  bech32 が元の npub と一致し、`2d − s` が `x`（奇数 Y なら `−x`）に戻ることを示す。nostr-tools の側は
  `tests/fixtures/interop.json` の `imported`（偶数 Y・奇数 Y の 2 件）を `nip19.decode` → `getPublicKey` → `npubEncode` →
  `verifyEvent` で検証する。

### 分割

組はほかの組と同じ 1 次の Shamir `f(z) = x + c·z`（端末 z=1、サーバ z=2）。端末の持ち分 `d = f(1)` を一様な乱数で選び、
`s = f(2) = 2d − x`。`λ_D·d + λ_S·s = 2d − s = x`。`d` も `s` も単独では一様。`d` か `s` が 0 なら拒否する（確率は無視
できる）。分割は信頼済みの端末の中だけで行う（端末は利用者が貼り付けた完全な鍵をもともと持っている）。

### nsec の扱い

- nsec を受け取る API は `import_nsec` の一か所だけ。引数は `Zeroizing<String>` で所有権ごと受け取り、関数を抜けるときに
  消去する。`rime_core::Zeroizing` を再公開した。
- デコードは bech32 crate の `CheckedHrpstring`（入力の文字列を参照するだけで、データをヒープに複製しない）。バイトは
  `Zeroizing<[u8; 32]>` に、スカラーは `Zeroizing<Scalar>` に入れる。符号反転した `x`、`d`、`s` も `Zeroizing`。
- エラーは固定文字列の `Error::Nsec(..)` だけ。bech32 crate のエラー（入力の文字やチェックサムの剰余を含み得る）は捨てる。
  `NsecImport`・`ForServerImport` の `Debug` は秘密を出さない（`errors_and_debug_show_no_secrets`）。
- 拒否する入力（`invalid_nsecs_are_refused`）: 0、曲線の位数 n、n+1、全ビット 1、プレフィックス違い（`npub`、`nsecx`）、
  チェックサム誤り、Bech32m のチェックサム、大文字小文字の混在、31・33 バイト、0 でないパディング、前後の空白・改行、
  16 進の生鍵、空文字列、データなし、長すぎる文字列。すべて大文字は Bech32 の規則どおり受け付ける。前後の空白は
  呼び出し側で取り除く（コアは受け付けない）。

### A だけ

取り込みが作るのは A（`KeyPurpose::User`）だけ。B（NIP-46 の通信用の鍵）は既存どおり DKG で独立に作る
（`b_comes_from_its_own_dkg`）。取り込んだ A は A の方針（kind 24133 を署名しない）に従う。

### 取り込んだ組のその後

取り込んだ組は普通の組。`imported_pair_takes_part_in_reshare_revocation_and_recovery` は、取り込んだ組から再共有で
D2 を追加し、D2 から復旧キットを作り、取り込んだ組を失効させ（サーバ持ち分を捨てる）、失効した端末持ち分がほかの組の
サーバ持ち分と署名できないこと、D2 は署名できること、キットから戻して署名し、キットから D3 を追加できることを示す。
wasm32 でも取り込み → 保存確認 → 端末追加を通す（`import_an_nsec_and_add_a_device`）。

`EnrollmentInfo::source_pair` は `Option<PairId>` にした。取り込みの最初の組はソース組を持たない（`None`）。
`RegistryStatus::source_revoked` はソースがなければ常に `false` を返す前提。

## 2. 取り込みの限界（UI の注意書きの要件）

**取り込む前の nsec を知っている人（本人の過去の端末・ほかのクライアント・バックアップ・漏えい先）は、取り込み後も署名
できる。** A の秘密鍵そのものが変わらないので、Rime の失効や端末管理はその人には効かない。NIP-44/NIP-04 の暗号文も
復号できる（過去・未来とも）。取り込みは鍵の安全性を上げない。下げないように、端末上で完全な鍵を扱う時間を短くする
だけである。

UI の要件:

- 取り込みの前に、上の限界を明示する（「この nsec を入れたことのあるアプリ・端末・メモは、取り込み後も同じ鍵で署名
  できます。漏れた疑いのある鍵は取り込まず、新しい鍵を作ってください」）。漏えいの疑いがある鍵は、取り込みではなく新しい
  鍵（DKG）を勧める。
- 取り込み後、ほかのクライアントや保管場所から nsec を消すよう案内する（Rime はそれを確かめられない）。
- nsec の入力欄は秘密を扱う専用オリジンのページに置き、オートコンプリート・パスワードマネージャへの保存・入力の記録
  （分析・エラー報告・ログ）を切る。値は `Zeroizing<String>` に移したら入力欄から消す。クリップボードに残った値は
  ブラウザからは消せないことを伝える。
- 取り込みは「この端末で完全な鍵を一度だけ扱う」操作なので、拡張機能・同じオリジンのスクリプトに対しては無防備。
  `crypto-spike.md` の端末側の保存と同じオリジン分離・CSP の要件がここにも掛かる。

## 3. 新規端末の保存確認（`storage_check.rs`）

### 流れ

再共有の D2 でも、取り込みの最初の端末でも同じ。

1. サーバ → 端末: `ServerEnrollment::storage_challenge(registry, rng)` が返す `StorageChallenge`（サーバの FROST
   nonce の commitment、文脈ダイジェスト、結果組の `PairId`）。先に Registry を `activate` と同じ規則で照会する。nonce は
   pending の記録の中に一つだけ置く（新しいチャレンジは古いものを置き換える）。
2. 端末: `storage_check::store_and_respond(share, store, binding, challenge, rng)`。`store` は端末の保存先のアダプター
   （trait `ShareStore`。WebApp では IndexedDB、次の段階）。`binding` は端末自身が同意した文脈
   （`EnrollmentContext::binding()` または `ImportContext::binding()`）。中で次を行う:
   1. チャレンジが自分の登録のもので、`share` がその結果組の端末持ち分であることを確かめる（違えば何も書かない）。
   2. 保存先のスロットは結果組の `PairId` で決まる（`write(pair, bytes)`・`read(pair)`。アダプターは PairId ごとに別の
      スロットを割り当てる）。書く前に `read(pair)` でスロットを確かめる。上書きしてよいのは**空のスロット**と**同じ組の
      有効な持ち分**（再試行）だけ。それ以外（別の組の持ち分、デコードできない・壊れたデータ、持ち分でないバイト列、
      読めないスロット）は**何も書かずに** `Error::Storage` で止める。アダプターのキーの割り当てが壊れていても、動いている組の
      持ち分や、まだ復元できるかもしれない壊れたデータを上書きしない。
      コアは何も消さない（`ShareStore` に削除はない）。中断した書き込みの残骸の扱いは保存層（IndexedDB）の段階で行う
      （6 章「次の段階の要件」）。
   3. `export_secret` の出力を `store.write(pair, …)` で書く。書き込みが成功しなければ `Error::Storage`。書いたバイト列は
      ここで消去。
   4. **同じ `store` の同じスロットから `read(pair)` で読み戻す**。失敗した、または空なら `Error::Storage`。
   5. 読み戻したバイト列だけを通常の `import_secret`（全整合性検査、期待する用途と A）でデコードし、チャレンジの結果組と
      同じ組かを確かめ、`StorageCheck` を返す:
      - 文脈に結び付いた端末持ち分の知識証明（再共有で使っていた DLEQ の単一生成元の証明。transcript のラベルは
        `rime/storage-check/v1/pok` にした）
      - 端末の nonce commitment と、確認用メッセージへの端末の署名の持ち分

   生のバイト列から回答を作る関数は非公開（`store_and_respond` の中からだけ呼ぶ）。回答を作る公開の入口はこれ一つ。

3. サーバ: `ServerEnrollment::activate(check, registry)`。pending では次の順で調べる:
   1. 未回答のチャレンジの nonce を**先に取り出す**（成否によらず一回限り）。なければ拒否。
   2. チャレンジの照合（文脈ダイジェスト・結果組・サーバの commitment が取り出した nonce のもの）。
   3. 知識証明（期待する端末検証点、同じ transcript）。
   4. pending の `s'` で確認用メッセージに署名し、端末の持ち分と集約して A で BIP-340 検証（FROST の集約は失敗時に各持ち分を
      検証点と照合する）。サーバの署名の持ち分と集約した署名はここで捨て、外に出さない。
   5. `EnrollmentRegistry::status` を一回照会。
   6. 通れば `Activation::Prepared`（状態は pending のまま）。以後は既存どおり `mark_stored` で active。

確認用メッセージは `tagged_hash("rime/storage-check/v1/message", 用途, 文脈ダイジェスト, A, 結果組)`。両者が登録の記録から
計算し、呼び出し側は渡せない。`CheckMessage` 型は `storage_check` の中でしか作れず、それを受け取る署名関数
（`sign::sign_check`・`sign::verify_check`）は crate 内に閉じている（`compile_fail` の doctest で、公開されていないことを
示す）。公開 API で署名できるのは、これまでどおり方針を通ったイベントだけ。確認用メッセージは Nostr のイベント ID ではない
（`[0,...]` の形の SHA-256 原像が要る）。端末は完全な署名を持たない。サーバは両方の持ち分を持つので完全な署名を作れるが、
それは Rime 専用のタグ付きハッシュに対する署名で、イベントとしても、ほかのプロトコルのメッセージとしても使えない
（SHA-256 が破れない限り）。

### 状態機械との関係

| 状態    | `storage_challenge`                                    | `activate(check)`                                                                               | `mark_stored`                | `open_stored` |
| ------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------- | ---------------------------- | ------------- |
| pending | 照会 → nonce を作って記録に置き（前のは破棄）、`Check` | nonce を取り出す → チャレンジ照合 → 知識証明 → テスト署名 → 照会 → `Prepared`（pending のまま） | `Prepared` を照合して active | 拒否          |
| active  | 照会 → `AlreadyActive(PairId)`（秘密なし）             | 知識証明 → 照会 → `AlreadyActive(PairId)`（テスト署名は見ない。nonce はもうない）               | 拒否                         | 開く          |
| revoked | 拒否                                                   | 拒否                                                                                            | 拒否                         | 拒否          |

- 照会の規則（pending は取り消し・ソース失効・結果失効で拒否、active は結果失効だけ）と一方向の遷移は変えていない。
  `storage_challenge` も同じ規則で照会するので、記録が active のままでも Registry が結果組の失効を知っていれば
  `AlreadyActive` は返らず、記録は revoked になる（PR #2 のレビュー、軽微 2）。照会の失敗は `Error::Lookup` で何も変えない。
- `mark_stored` が受け取れるのは `activate` の戻り値だけ、という型の上の制約もそのまま。保存確認はその前段に入る。
- `activate` の引数は `NewDeviceConfirmation` から `StorageCheck` に変わった。知識証明だけで pending を確定する道は
  なくなった（`enrollment_confirmation` は公開 API から外した）。

### 再試行と失敗

| 場面                                                       | 起きること                                                                                                                 | 端末がすること                                     |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 書き込み・読み戻しが失敗、読み戻した値が壊れている・別の組 | `store_and_respond` がエラー（`Error::Storage` など）。何も送らない                                                        | 保存し直し、新しいチャレンジで再試行               |
| 検査の失敗（別の文脈・別の持ち分・古いチャレンジ）         | `Error::Check` / `Error::InvalidProof`。pending のまま、チャレンジは使用済み                                               | 新しいチャレンジで再試行                           |
| 照会の失敗                                                 | `Error::Lookup`。何も出さず pending のまま、チャレンジは使用済み                                                           | 新しいチャレンジで再試行                           |
| サーバ側の保存（トランザクション）の失敗                   | `Prepared` を捨てる。pending のまま                                                                                        | 新しいチャレンジで再試行（同じ持ち分が準備される） |
| 確定後に応答を失った                                       | 同じ `StorageCheck` の再送に `AlreadyActive(PairId)`。チャレンジの要求にも同じ（どちらも Registry の照会を通ったときだけ） | 自分の組の `PairId` と比べる                       |

どの場面でもサーバが出すのは nonce commitment（公開）と `PairId` だけ。サーバの署名の持ち分は一度も出ない。端末が出すのは
知識証明と自分の署名の持ち分で、どちらも公開してよい値（新しい nonce に対する FROST の持ち分）。チャレンジは回答を一つしか
受け付けないので、同じ nonce が二つの署名に使われることはない（そもそもサーバの持ち分は外に出ない）。

テスト: `the_answer_needs_a_successful_write_and_read_back`（テスト用アダプターで書き込み失敗・書く前の確認の失敗・読み戻し
失敗・成功を報告して保存しない書き込み・別の組や壊れた値の読み戻し・結果組でない持ち分を拒否）、
`another_pairs_slot_is_never_overwritten`（キーの割り当てが壊れたアダプターで、D1 の持ち分・別の鍵の持ち分・末尾に 1 バイト
付いた復元できる D1 の持ち分・持ち分でないバイト列が入ったスロットへの書き込みを拒否し、元のバイト列が残ること。同じ組への
再試行は通ること。中断した書き込みの残りも拒否して残し、保存層がスロットを空にした後は通ること）、`a_new_challenge_asks_the_registry`（Registry
だけが失効・取り消しを知る場合と照会の失敗）、`the_device_answers_only_with_its_stored_share`（壊れた・短い・空・別の組・B の読み戻しを端末側で拒否）、
`a_device_without_the_share_cannot_pass`（D1 の持ち分による回答、別のチャレンジの署名、D2 の証明と D1 の署名の組み合わせ）、
`challenges_are_single_use`（チャレンジなし、置き換えられたチャレンジ、使用済み、成功した回答の再送）、
`checks_are_bound_to_the_enrollment`、`imported_pairs_use_the_same_check`、`tests::reshare::*` の有効化系（保存確認つきに
更新）、`registry_errors_release_nothing`。

### 保存確認が示すこと・示さないこと

- 示す: 確認の時点で、端末が渡したバイト列が、その登録の組の端末持ち分として正しくデコードでき、サーバの pending の持ち分と
  合わせて A の署名になる（と、その持ち分の所持）。
- 示す（型と API で）: 回答は、アダプターが書き込みの成功を報告し、同じアダプターから読み戻した値からしか作れない。書き込みの
  失敗を取りこぼして手元の値で答える、という正直な端末の誤りは公開 API では起こせない。
- 示さない: アダプターが正直であること（成功を偽る、書いた値をメモリにだけ持って返す実装は防げない）。アダプターの要件
  （確定してから成功を返す、同じ場所から読む、書いた値をキャッシュしない）は `ShareStore` の rustdoc に書いた。悪意ある
  端末は自前のアダプターで手元の値を返せる（それで困るのはその端末自身）。後で消えないこと（ブラウザのストレージ追い出し）も
  示さない。
- `ShareStore` は同期の trait。IndexedDB は非同期なので、wasm の束縛では同じ構造（書く → 成功を確認 → 同じ保存先から読む →
  内部で回答を作る）の非同期版を用意する（次の段階）。JS 側で読んだバイト列を渡す形にはしない。
  → 非同期版は `AsyncShareStore` と `store_and_respond_async` として入れた（[`architecture.md`](architecture.md) 2.3・3 章）。

## 4. 自作した暗号処理（レビューの重点）

1. **`import.rs`**
   - 分割式 `s = 2d − x`（λ_D = 2、λ_S = −1）と、`d` を一様に選ぶこと。
   - 奇数 Y のときの符号反転と、x-only の一致検査。tweak を掛けない経路（`PairShare::from_parts`）。
   - `decode_nsec`: チェックサムは bech32 crate、プレフィックス・パディング・長さ・範囲（`1..n`）・0 の検査は自前。
   - `server_accept_import` の検査（`s·G = S`、補間式・偶数 Y・単位元は `from_parts` と `PairId` の導出で）と、
     アカウント・登録 ID の照合（定数時間比較）。
   - 文脈ダイジェスト `rime/import/v1/context`（アカウント・用途・A・登録 ID）。再共有の `rime/reshare/v2/context` と
     タグで分離。
2. **`storage_check.rs`**
   - 確認用メッセージの組み方とドメイン分離、`CheckMessage` による入口の制限。
   - `activate` の中の順序（nonce を先に取り出す → 照合 → 知識証明 → テスト署名 → 照会）。
   - pending の `s'` を `PairShare` に組み立てて確認用メッセージに署名すること（記録の外には出さない）。
   - 知識証明の transcript（ラベル変更、文脈ダイジェストと端末検証点）。FROST の署名の持ち分も知識証明として働くはずだが、
     形式的な議論はしていないので、DLEQ の知識証明を残した。
3. **`sign.rs`**: イベント署名と確認用署名で共通の部分（nonce の照合、署名、集約と検証）を切り出した。イベント側の方針
   検査の順序は変えていない。
4. **`reshare.rs`**: `PendingServerShare` を文脈非依存（`EnrollmentBinding`）にし、取り込み用の pending を作る
   `pending_import`、`storage_challenge`、`activate` の変更。`EnrollmentInfo::source_pair` を `Option` に。

## 5. 残る危険

- **取り込みの限界**（2 章）。技術的には解決できない。
- **端末上の完全な鍵**: 取り込みの間、WebApp は完全な鍵を持つ。同じオリジンのスクリプト・拡張機能・入力の記録・
  クリップボードは防げない。
- **消去の範囲**（`import_nsec` の rustdoc の「Zeroization」に同じ内容）: 消すのは、渡された `Zeroizing<String>` の
  バッファ、デコードした 32 バイト、秘密のスカラー（奇数 Y の反転もその場で行う）、両方の持ち分（`PairShare` は FROST の
  `KeyPackage`、`ForServerImport` は `Zeroizing`）、保存確認で書き出したバイト列と読み戻したバイト列。消さない（best
  effort）のは、呼び出し側が包む前に作ったコピー（`String` の再確保、JS の文字列、入力欄、クリップボード）、コンパイラが置く
  一時値（`Scalar::from_repr` に値渡しするバイト列、反転・倍算の結果を格納する前の値、bech32 の反復子の中の値、`k256`・
  FROST の内部のコピー。`Scalar` と `SigningShare` は `Copy`）、保存先のアダプターが作るコピー。PR #2 のレビュー（軽微 3）を
  受けて、名前の付いた複製を減らした: スカラーの乗算は参照渡し、`s = 2d − x` は `Zeroizing` の中でその場で計算、
  `scalar_from_be` はバイト列を借用して余分な配列を作らない。Debug とエラーの検査は「出力に秘密が混ざらないこと」を
  確かめるテストで、メモリの消去を確かめるものではない。
- **サーバ持ち分の送信**: `ForServerImport` には `s` が平文で入る。端末とサーバの間の暗号化・認証された経路（未実装）が
  要る。`s` が漏れても、取り込みの時点では端末が `x` を持っているので新しい危険ではないが、取り込み後に端末の持ち分と
  合わせられると完全な鍵になる（再共有のサーバ持ち分と同じ扱い）。
- **サーバのチャレンジ nonce**: 記録の中に置く。HTTP リクエストをまたぐなら、記録と一緒に暗号化して永続化し、検証の前に
  消す（署名の nonce と同じ要件。`crypto-spike.md` の「残る危険」）。サーバの持ち分は外に出ないので、nonce の再利用で直ちに
  漏れるわけではないが、一回性は保つ。
- **失敗の回数**: 失敗した回答もチャレンジを消費するだけで、回数の上限はない。通信層で登録 ID ごとのレート制限と、上限での
  取り消し（`enrollment_cancelled`）を入れる。
- **保存の永続性**: 保存確認は確認の時点の読み戻しだけを見る。ブラウザがストレージを追い出す（Safari の ITP の 7 日など）と
  後で失われる。IndexedDB の段階で `navigator.storage.persist()` と、有効化直後の復旧キット作成を UI で求める。
- **同じ鍵の重複取り込み**: 同じ nsec を何度・どのアカウントにでも取り込める（組はそれぞれ無関係）。サーバはアカウントごとに
  A を一意にする、既存アカウントの A と同じ鍵の取り込みを拒否するなどの方針を決める（コアは関与しない）。
- **形式的な証明なし**: 保存確認の構成（とくに、確認用署名が他の用途の署名と混ざらないこと）はドメイン分離による議論だけ。

## 6. 次にやること

1. `rime-wasm` に取り込みと保存確認の束縛を足す（nsec を受け取る入口は一つのまま）。
2. 端末側の保存（IndexedDB の `ShareStore`、その非同期版、`navigator.storage.persist()`）。
3. 通信形式: `ForServerImport`・`StorageChallenge`・`StorageCheck` のシリアライズ、サーバへの暗号化経路。
4. サーバのチャレンジ nonce の永続化、失敗回数の制限、取り込みの方針（重複・アカウントごとの A）。
5. UI: 2 章の注意書きと入力欄の要件。

### 次の段階の要件（保存層）

- **中断した書き込みの残骸の掃除は保存層で行う。** `store_and_respond` は空のスロットか同じ組の有効な持ち分にしか
  書かず、それ以外は `Error::Storage` で止める。残骸を消すのは保存層の責任で、コアには削除の API を置かない（以前の
  `discard_unusable_slot` は、検査と削除の間に別のタブ・Worker がスロットを有効な持ち分に書き換えると、それを消し得た）。
- 削除は**検査した値を条件にした原子的な compare-and-delete** にする。IndexedDB なら、一つの `readwrite` トランザクションの
  中で読み、読んだ値と検査した値が一致したときだけ消す（またはバージョン番号を条件にする）。検査と削除を別々のトランザクション
  にしない。
- **復元できるかもしれない壊れた持ち分は自動で消さない。** デコードできないバイト列でも、別の組の持ち分に余分なバイトが
  付いただけ、などの可能性がある。自動で消すのは、保存層が自分で「確定していない書き込み」と区別できる値（例: 書き込み中の
  印を付けた一時レコード）だけにする。それ以外は別の場所に退避して利用者か復旧手順に任せる。
- 有効な持ち分（どの組のものでも）を消すのは失効の手順であって、掃除ではない。

## PR #2 のレビュー（Codex）への対応

| 指摘                                                        | 対応                                                                                                                                                   | テスト                                                   |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| 重要 1: 保存前の値で有効化できる                            | 端末側の入口を `store_and_respond`（`ShareStore` に書き、成功を確認し、同じ保存先から読み戻した値だけで回答）に。生バイト列からの `respond` は非公開に | `the_answer_needs_a_successful_write_and_read_back`      |
| 軽微 2: チャレンジの再要求が失効済みの組を有効と報告し得る  | `storage_challenge` が全状態で `activate` と同じ規則で Registry を照会してから答える                                                                   | `a_new_challenge_asks_the_registry`                      |
| 再レビュー 軽微: 別の組のスロットを上書きし得る             | `ShareStore` のスロットを結果組の `PairId` で決める（`write(pair, …)`・`read(pair)`）。書く前にスロットを読み、別の組の有効な持ち分なら書かずに拒否    | `another_pairs_slot_is_never_overwritten`                |
| 3 回目 軽微: 復元できる壊れたデータを上書きし得る           | 上書きは空のスロットと同じ組の有効な持ち分だけ。それ以外は書かずに `Error::Storage`                                                                    | `another_pairs_slot_is_never_overwritten`                |
| 4 回目 軽微: 掃除が復元できるデータや有効な持ち分を消し得る | コアから削除（`discard_unusable_slot`・`ShareStore::remove`）を外した。掃除は保存層の原子的な compare-and-delete に（6 章の要件）                      | `another_pairs_slot_is_never_overwritten`                |
| 軽微 3: 消去の保証の範囲                                    | `import_nsec` の rustdoc に「Zeroization」節（消すもの・消さないもの）。参照渡しとその場の演算で名前の付いた複製を減らした                             | `errors_and_debug_show_no_secrets`（出力への混入の検査） |
