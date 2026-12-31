# 境目の設計（部品・プロトコル・型・作業の分け方）

- ブランチ: `ikuradon/rime-boundary`（`main` = PR #2 マージ後から分岐）
- 目的: NIP-46 の処理、Web Push、WebApp の画面、Service Worker の自動署名、内蔵 Relay を別々のワーカーが並行して作れる
  よう、部品の境目を文書と型で決める。**後続のワーカーはこの文書だけ読めば作業を始められる**ことを目標にした（暗号の
  詳細は [`crypto-spike.md`](crypto-spike.md) と [`nsec-import.md`](nsec-import.md)）。
- PR #5 の Codex レビュー（重要 1〜12・軽微）と再レビュー（重要 1〜7・軽微）、再々レビュー（重要 1〜3・軽微）、4 回目のレビュー（重要 1〜3）、main 取り込み後のレビュー（重要 1・軽微）、セッション管理のレビュー（重要 1〜3・軽微）、オーナーの判断の反映後のレビュー（重要 1〜6）とその再レビュー（重要 1〜4・軽微）、続く再レビューの公開契約（重要 2・軽微）と読み取りの契約（重要 1）を反映した。オーナーの判断（9.2）は確定し、本文に反映した。
- この PR で入れたコード（中身の実装は最小限）:
  - `crates/rime-api`: WebApp とサーバ間の JSON の型（Rust、serde）と、要求の署名の正規形（`auth.rs`）。
  - `packages/api-types`: 同じ型の TypeScript 版と、ずれを検出するフィクスチャ（`fixtures/` の正例・負例）、要求の
    署名の試験ベクトル（`vectors/request-auth.json`）。
  - `crates/rime-core`: 端末側・サーバ側の入口（`rime_core::device`、`rime_core::server`）と、非同期の保存アダプター
    （`AsyncShareStore`、`store_and_respond_async`）。
  - `crates/rime-server/src/ports.rs`: 内蔵 Relay・外部 Relay と NIP-46 処理、Web Push の間のインターフェース。
  - `crates/rime-server/src/config.rs`: `REGISTRATION=invite|open|closed` の入口。

## 0. 一番大事な帰結: サーバは NIP-46 の要求を読めない

B（NIP-46 の通信用の鍵）も 2-of-2 の組でしか存在しない。Nostr クライアントの要求（kind 24133）は B 宛てに NIP-44 で
暗号化されているので、**サーバ単独では要求を復号できず、応答に B で署名することもできない**。したがって:

- **すべての** NIP-46 要求（`ping` や `get_public_key` も）は端末を起こして処理する。サーバは「要求を受け取り、端末に
  届け、端末が決めた応答に自分の署名の持ち分を足して Relay に出す」だけ。
- **NIP-46 の 10 メソッドの解釈は端末側**（WebApp / Service Worker と rime-wasm）で行う。サーバ側の「NIP-46 処理」は
  要求の受け付け・振り分け・応答の公開（ジョブの経路）である。
- 端末が一台も応答しなければ、サーバはクライアントにエラーすら返せない（エラー応答にも B の署名が要る）。クライアントは
  タイムアウトで知る。
- サーバは「どのクライアント（公開鍵）がいつ要求したか」と、NIP-04/44 の相手の公開鍵（協調 ECDH に要る）を知る。
  要求・応答の平文と、NIP-04/44 の平文は知らない。`sign_event` でサーバが見るのは**イベント ID だけ**（9.2 (a)、確定）。
- 悪意あるサーバは、自分で作った「新しいクライアント」になりすまして要求を送れる（そのクライアントの鍵を自分で持てば
  B との会話鍵が分かる）。既知のクライアントにはなりすませない（その秘密鍵が要る）。端末の権限判断は「未知の
  クライアントの `connect` は利用者の承認が要る」を必須にする（5 章）。

## 1. 部品と信頼境界

```mermaid
flowchart LR
  subgraph Client["Nostr クライアント（外部）"]
    C[NIP-46 client]
  end
  subgraph Relays["Relay"]
    RB["内蔵 Relay<br/>kind 24133 のみ"]
    RE["外部 Relay"]
  end
  subgraph Server["rime-server（1 バイナリ）"]
    HUB["RelayHub<br/>(ports.rs)"]
    N46["NIP-46 ジョブ経路"]
    API["HTTP API /v1"]
    PUSH["PushSender<br/>(ports.rs)"]
    STORE[("保存層<br/>持ち分・登録・ジョブ")]
    CORE1["rime-core<br/>server"]
  end
  subgraph Device["端末（ブラウザ、秘密を扱うオリジン）"]
    SW["Service Worker<br/>自動署名"]
    APP["WebApp 画面"]
    WASM["rime-wasm<br/>(rime-core device)"]
    IDB[("IndexedDB<br/>持ち分・端末鍵")]
  end
  C <--> RB & RE
  RB & RE <--> HUB
  HUB -- Inbox --> N46
  N46 --> STORE
  N46 --> PUSH
  PUSH -. Web Push .-> SW
  SW & APP -- HTTPS + 端末鍵の署名 --> API
  API --> STORE & CORE1
  API -- publish --> HUB
  SW & APP --> WASM --> IDB
```

鍵と秘密:

| 名前       | 何か                                           | どこにあるか                                             | 用途                                               |
| ---------- | ---------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------- |
| A          | 利用者の Nostr の鍵（2-of-2 の組）             | 端末ごとに組を一つ（端末持ち分 `d`）、サーバに各組の `s` | イベント署名、NIP-44/04                            |
| B          | NIP-46 の通信用の鍵（2-of-2 の組）             | 同上                                                     | kind 24133 の署名と NIP-44                         |
| 端末鍵     | 端末ごとの普通の secp256k1 鍵（単独）          | その端末の IndexedDB だけ                                | API 要求の署名（認証）、端末間の封筒（ペアリング） |
| VAPID 鍵   | サーバの P-256 鍵                              | サーバ                                                   | Web Push の送信者認証                              |
| 復旧キット | 「紙・ファイルの端末」の端末鍵と A・B の持ち分 | 利用者の手元（ファイル）                                 | 全端末を失ったときの復旧                           |

信頼の前提:

- 端末: 利用者のもの。秘密を扱うページと Service Worker は専用のオリジンに置き、サードパーティのスクリプトを入れない
  （CSP）。LP は別オリジン。API はページと同じオリジンか、ビルドで決めた別のオリジンに置く
  （[server-storage.md](server-storage.md#アプリapiキットの-origin-を分ける)）。
- サーバ: 正直に実行することを前提にするが、**単独では A・B で署名・復号できない**。サーバが嘘をついても端末は
  （a）自分で決めた内容にしか署名せず、（b）協調 ECDH の部分点を DLEQ で検証し、（c）再共有と保存確認の検査を自分で行う。
  サーバに対する TLS（オリジン）以外の認証はしない。
- 端末間（ペアリング）: サーバは中継するだけで、封筒（`SealedBox`）を読めない・書き換えられない。
- **保証の前提と例外**（レビューの「致命的」の確認結果）: 正規の DKG・再共有から、サーバ単独で A・B の完全な鍵や端末の
  持ち分を得る経路はない。ただしこれは**端末に配られるコード（WebApp・Service Worker・rime-wasm）が信頼できる**ことが
  前提で、配布元が侵害されれば IndexedDB の秘密はすべて漏れる（配布元を API サーバと同じ管理にすれば、サーバの侵害が
  そのまま及ぶ。アプリとキットのページを別の静的ホストに置き、API のオリジンを分ければ、分けた名前の下だけにある秘密には及ばない。
  一つのオリジンから移るときの順番は [server-storage.md](server-storage.md#一つの-origin-から移る)）。また既存 nsec の取り込みの間だけは端末に完全な A があり（`nsec-import.md` 2 章）、サーバは自分の持ち分と
  署名するイベントの ID（9.2 (a)）を見る。運用者と利用者に示す保証の説明には、この二つを例外として書く。

## 2. rime-core の公開 API

`rime_core::device`（端末が呼ぶ）と `rime_core::server`（サーバが呼ぶ）に入口を集めた（中身は既存モジュールの
再公開）。どちらの側も同じ crate をリンクする（cargo の feature で分けるのは後でよい）。

### 2.1 端末側（`rime_core::device`）

| 操作                 | 関数                                                                | 入力 → 出力                                                                                                                                        | 運ぶ API（4 章）                          |
| -------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| 鍵生成（DKG）        | `dkg_part1/2/3`（`Role::Device`）                                   | → `Round1Package`、`Round2Package`（秘密）→ `PairShare`                                                                                            | `dkg_round1`・`dkg_round2`                |
| nsec の取り込み      | `import_nsec(Zeroizing<String>, account, enrollment_id, rng)`       | → `NsecImport { context, device, for_server }`                                                                                                     | `import_shares`                           |
| 保存確認             | `store_and_respond` / `store_and_respond_async`                     | `PairShare`・保存先・`EnrollmentBinding`・`StorageChallenge` → `StorageCheck`                                                                      | `storage_challenge`・`storage_check`      |
| 端末追加（D1）       | `reshare_device_start(old, ctx, server_commitment, known, rng)`     | → `ForNewDevice`（D2 へ封筒で）、`ForServer`（秘密、サーバへ）                                                                                     | `reshare_contribution`                    |
| 端末追加（D2）       | `reshare_new_device_finish(expected_ctx, from_old, from_server)`    | → `PairShare`                                                                                                                                      | `NewDeviceBundle`                         |
| 署名                 | `commit`、`sign_event`、`aggregate`                                 | `Nonce`（一回限り）・`Commitment` → `SignatureShare` → `SignedEvent`。A はイベント全体から ID を作り方針を検査してから（サーバには ID だけを送る） | `JobClaim`・`sign_user_event`・`complete` |
| 協調 ECDH            | `ecdh_complete(share, expected_peer, partial)`                      | DLEQ を検証して `SharedSecret`（用途付き）                                                                                                         | `JobClaim.signer_ecdh`・`ecdh_partial`    |
| NIP-44 / NIP-04      | `nip44::{encrypt,decrypt}_nip46`（B）、`_rpc`（A）、`nip04::*`（A） | `ConversationKey` / `SharedSecret` → 文字列                                                                                                        | —                                         |
| 保存した持ち分を開く | `PairShare::import_secret(bytes, purpose, group_key)`               |                                                                                                                                                    | —                                         |

### 2.2 サーバ側（`rime_core::server`）

| 操作             | 関数                                                                                | 備考                                                                             |
| ---------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| 鍵生成（DKG）    | `dkg_part1/2/3`（`Role::Server`）                                                   | 現状は `PairShare` を直接返す（保存確認を通らない。2.4 の U1-c）                 |
| 取り込み         | `accept_import(account, enrollment_id, ForServerImport)`                            | → pending の `ServerEnrollment`                                                  |
| 端末追加         | `reshare_commit(old, ctx, ledger, rng)` → `reshare_respond(old, state, ForServer)`  | → pending の `ServerEnrollment` と `ServerToNewDevice`（秘密、D2 へ）            |
| 保存確認・有効化 | `ServerEnrollment::{storage_challenge, activate, mark_stored, open_stored, revoke}` | 照会は `EnrollmentRegistry`（保存層が実装）                                      |
| 署名（B）        | `commit`、`sign_event`、`aggregate`                                                 | B は kind 24133 だけ（コアの方針検査）。応答のイベントは公開されるので全体を見る |
| 署名（A）        | `commit`、`sign_event_id`（U1-g）、`aggregate_id`                                   | **イベント ID だけ**に署名する。ジョブに結び付いた nonce でしか呼べない（下）    |
| 協調 ECDH        | `ecdh_partial(share, peer, rng)`                                                    | 認証済みの端末の、そのジョブに結び付いた要求にだけ出す（オラクル対策、4.4）      |

**A の署名とコアの「任意のハッシュに署名する API を出さない」方針**（9.2 (a) の確定による整理）:

- サーバは A のイベントの中身を見ないので、ID を計算し直せず、A の方針（kind 24133 を署名しない、利用者の権限）も検査
  できない。**それらは端末の責務**（`rime_core::device::sign_event` が端末側でイベント全体から ID を計算し、方針を検査
  してから端末の持ち分を作る。今までどおり）。
- サーバ側には 32 バイトの ID に署名する入口が要る。これを「任意のハッシュへの署名」にしないため、入口を絞る:
  - `rime_core::server::sign_event_id(share, nonce: ConsumedSignNonce, event_id, device_commitment, server_commitment)`。
    `share` は用途 A（`KeyPurpose::User`）・役割サーバの組だけ（B やほかの用途は型・検査で拒否）。
  - `ConsumedSignNonce` は U1-b の永続形式の nonce を、**アカウント・組・ジョブ ID・fence** に結び付けた形で開いたもの
    だけから作れる（4.4.3 の T1 で取り出す。T1 の条件がリース・fence・端末鍵の認証・組の現役を確かめる）。公開の
    コンストラクタはない（`compile_fail` の doctest で示す）。nonce は一回で消える。
  - したがってサーバが A で ID に署名できるのは、「認証した端末が持つ現役の組の、そのリース中のジョブの、一回の
    `sign_user_event`」に限られる。端末の持ち分もその ID に対するものでなければ集約・検証（A で BIP-340）が通らない。
  - 端末の側には「任意のハッシュに署名する」入口を足さない（端末はイベント全体から ID を作る）。保存確認の確認用
    メッセージも従来どおりタグ付きハッシュで、イベント ID にならない。
- 限界: 端末が侵害されれば、その端末はサーバに任意の ID への署名を頼める（端末はもともと持ち分を持つので、2-of-2 の
  前提の範囲）。サーバが A の方針を最後に止めることはもうできない。

### 2.3 rime-wasm から呼ぶ形

方針: **秘密は JS に出さない**。wasm 側のクラス（ハンドル）が `PairShare`・`Nonce`・DKG の途中状態を持ち、JS には
公開値と、`rime-core` の符号化済みメッセージ（`Uint8Array`。API では base64url）だけを渡す。例外は保存のための書き出し
（`export_secret` の出力を IndexedDB に書くため、バイト列が JS のメモリを一度通る。避けられない）。

保存先は JS のオブジェクトを wasm に渡す（`wasm-bindgen-futures` で `AsyncShareStore` に包む）。**読み戻した値を
JS から wasm に渡す入口は作らない**（コアの `store_and_respond_async` が読み戻しまで自分で行う）。

```ts
// rime-wasm の JS API（U2 が実装。名前は目安、形は固定）
interface JsShareStore {
  /** pairIdHex のスロットに書く。確定してから resolve。失敗は reject（詳細は捨てられる）。 */
  write(pairIdHex: string, bytes: Uint8Array): Promise<void>;
  /** 空なら null。 */
  read(pairIdHex: string): Promise<Uint8Array | null>;
}

class DeviceShare {
  // PairShare のハンドル（端末側）
  static open(stored: Uint8Array, purpose: "user" | "signer", groupKeyHex: string): DeviceShare;
  readonly pairId: string;
  readonly purpose: "user" | "signer";
  readonly publicKey: string;
  verifyingShare(): string; // Hex33
  free(): void; // drop（zeroize）
}

// 鍵生成・取り込み
class DkgSession {
  static start(purpose): DkgSession;
  round1(): Uint8Array;
  round2(serverRound1: Uint8Array): Uint8Array;
  finish(serverRound2: Uint8Array): DeviceShare;
}
function importNsec(
  nsec: string,
  accountHex: string,
  enrollmentIdHex: string,
): { share: DeviceShare; forServer: Uint8Array; binding: Binding }; // nsec の入口はここだけ

// 保存確認（非同期の保存アダプター）
function storeAndRespond(
  share: DeviceShare,
  store: JsShareStore,
  binding: Binding,
  challenge: Uint8Array,
): Promise<Uint8Array>; // StorageCheck

// 端末追加（D1）
function reshareStart(
  old: DeviceShare,
  ctx: EnrollmentContextJson,
  serverCommitment: Uint8Array,
  knownShares: string[],
): { forNewDevice: Uint8Array; forServer: Uint8Array };

// 端末追加（D2）: 文脈の中身を JS に解釈させない入口（4.5）
class PairingSession {
  static create(deviceKey: DeviceKey): PairingSession; // pairing_secret を作り、wasm の中に持つ
  invite(serverOrigin: string): string; // QR に出す rime-pair: URI
  /**
   * 封筒を開き（送り主の認証）、D1 由来の EnrollmentContext を取り出し、自分の鍵・登録 ID・用途・
   * 同じペアリングの同じ送り主とアカウント（A と B で一致）を確かめてから finish する。
   */
  openBundle(
    enrollmentIdHex: string,
    purpose: "user" | "signer",
    bundle: NewDeviceBundle,
  ): {
    share: DeviceShare;
    accountId: string;
    groupKey: string;
    senderKey: string;
    binding: Binding;
  };
  free(): void; // pairing_secret を消す（QR の期限切れ・完了時）
}

// 署名・ECDH（ジョブ 1 件分の状態を持つ）
class SigningRound {
  static commit(share: DeviceShare): SigningRound;
  commitment(): Uint8Array;
  signEvent(event: UnsignedNostrEvent, serverCommitment: Uint8Array): Uint8Array;
} // Nonce を消費
function ecdhComplete(
  share: DeviceShare,
  peerHex: string,
  partial: Uint8Array,
): ConversationKeyHandle;
function nip44DecryptNip46(key: ConversationKeyHandle, payload: string): string; // ほか encrypt/rpc/nip04

// 端末鍵・封筒（U1 の新規 API の包み）
class DeviceKey {
  static generate(): DeviceKey;
  static open(stored: Uint8Array): DeviceKey;
  readonly publicKey: string;
  signRequest(r: RequestToSign): string; // 4.1 の Authorization ヘッダー（rime-api::auth の形）
  export(): Uint8Array;
}
function seal(
  from: DeviceKey,
  toHex: string,
  pairingSecret: Uint8Array,
  enrollmentIdHex: string,
  plaintext: Uint8Array,
): SealedBox;
function open(
  to: DeviceKey,
  box: SealedBox,
  pairingSecret: Uint8Array,
  enrollmentIdHex: string,
): Uint8Array;
```

### 2.4 rime-core に足す API（U1 の作業。この PR では宣言しない）

この PR の型（`rime-api`）は `rime-core` のメッセージを不透明なバイト列（`B64`）として運ぶ。中身の符号化と、
次の API は U1 が足す。

- **U1-a 通信形式**: 各メッセージの `to_bytes` / `from_bytes`（版付き、固定長か長さ前置。デコード前に長さと件数の上限、
  `MAX_KNOWN_SHARES`）。対象: `Round1Package`・`Round2Package`・`ForServerImport`・`ServerCommitment`・`ForNewDevice`・
  `ForServer`・`ServerToNewDevice`・`StorageChallenge`・`StorageCheck`・`Commitment`・`SignatureShare`・`Partial`（既存）・
  `EnrollmentContext`（JSON でもよい。D1 と D2 の照合に使う）。`ForNewDevice` からは D1 由来の `EnrollmentContext` を
  取り出すアクセサを足す（D2 の `PairingSession` が照合に使う、4.5）。
- **U1-b サーバの永続形式**: `ServerEnrollment`（pending・active・revoked）、サーバの `PairShare`、**署名の nonce**
  （`Nonce` を「アカウント・組・用途・ジョブ ID・fence」に結び付けた暗号化前提の形式。読み込みは一回限りで、保存層は
  署名の前に消す）、保存確認の nonce。nonce の表はバックアップに入れない（4.4.3）。
  - **保存確認の nonce の受け渡し**（U1-b と U3）: 永続化する pending の `ServerEnrollment` には nonce を入れない（入れると
    バックアップに残る）。nonce は登録 ID と `challenge_id` に結び付けた永続形式（`PersistedCheckNonce`）で nonce の表にだけ
    置く。コアに次の入口を足す:
    - `ServerEnrollment::storage_challenge` は nonce を記録の中に置く代わりに `(Challenge, PersistedCheckNonce)` を返す形を
      持つ（保存層が nonce の表に書く）。
    - `PersistedCheckNonce::open(bytes, enrollment_id, challenge_id) -> ConsumedCheckNonce`（結び付けの照合つき。
      `ConsumedCheckNonce` は `Clone` もシリアライズもできない）。
    - `ServerEnrollment::activate_with(check, nonce: ConsumedCheckNonce, registry)`: 渡された nonce を（記録の中ではなく）
      一回だけ使う。nonce の `enrollment_id`・`challenge_id` が記録と回答のチャレンジに一致しなければ使わずに拒否。
    - 受け入れ条件: nonce を持たない永続 pending からでも、T1 で取り出した nonce を渡せば正規の回答が有効化される。T1 の
      直後に再起動すると nonce はどこにもなく、新しいチャレンジからしか再開できない。
- **U1-c DKG の保存確認**: DKG の結果も pending の `ServerEnrollment` にし、取り込み・再共有と同じ保存確認を通す
  （今は DKG だけ保存確認なしで使える）。
- **U1-d 端末間の封筒**（`channel`）: 端末鍵同士の ECDH の x 座標を IKM、`pairing_secret` を salt、
  `"rime/pair/v1" ‖ enrollment_id ‖ 送信者鍵 ‖ 受信者鍵` を info にした HKDF で会話鍵を作り、NIP-44 v2 と同じ形
  （ChaCha20 + HMAC-SHA256）で封をする。nip44 モジュールの用途別 API とは型で分ける（A・B の会話鍵と混ぜない）。
- **U1-e 端末鍵**（`device_key`）: 生成、書き出し・読み込み、要求の署名と検証。署名する digest は
  `rime_api::auth::signing_digest`（試験ベクトル `packages/api-types/vectors/request-auth.json` の署名と一致させる）。
  端末鍵は Nostr のイベントに署名する入口を持たない。
- **U1-f イベント署名の検証**: `SignedEvent` を A（期待する公開鍵）で検証する公開 API（ID の再計算と BIP-340）。引き継いだ
  `progress.user_signature` の照合（ID と署名を A で検証）に使う（4.4.3）。
- **U1-g A のイベント ID への署名**（サーバ側だけ）: `server::sign_event_id` と `ConsumedSignNonce`（2.2 の整理）。
  端末側の `sign_event`（イベント全体から ID と方針の検査）はそのまま。端末に ID だけへの署名の入口は足さない。
- **U1-h 権限ログの暗号**（`sync`）: 世代の鍵（暗号化・タグ）の生成、端末鍵への封（`SyncKeyWrap`）、記録の暗号化と
  ヘッダの署名・検証（印無しは `rime/sync/v1/header`、印付きは従来の欄の末尾に `rules_id` を加える
  `rime/sync/v2/header`）、一意タグの鍵付きハッシュ、世代交代のチェックポイント（タグの作り直しと
  状態の引き継ぎ。復号したチェックポイントの先頭に作者の `wraps_root`・メンバーの版・メンバーの鍵の一覧を置く）。
  チェックポイントの公開部の grant の印は、0 が grant 無し、1 が通常の grant、2 がログ復旧版の grant（[I6](i6-log-repair.md)）。
  JS/WASM だけで動き、WebCrypto を使わない（4.4.5）。
- **U1 取り込みの移管の証明**（`import::TakeoverProof`）: `import_nsec` が nsec を扱う間に作る、A の秘密鍵の**知識の証明**
  （serai `dleq` の単一生成元の証明。transcript のラベルは `rime/import/v1/takeover`、サーバの origin・移管先のアカウント・
  登録 ID・取り込みの文脈ダイジェスト・`expires_at` を入れる）。**BIP-340 署名ではない**: A の組の協調署名（`sign_event_id`、
  2.2）が作れるのは BIP-340 の署名（challenge = `BIP0340/challenge` のタグ付きハッシュ）だけで、この証明の challenge
  （Blake2b の transcript）にはならない。検証器は BIP-340 の署名を受け付けない形式（別の符号化・別の challenge）にする。
  したがって、現役の端末の持ち分を操れる相手でも、組の署名からこの証明は作れない。nsec の入口は増やさない（`import_nsec`
  の結果に含める）。
- `rime_core::nip46`（要求の解釈と応答の組み立て）は U5 が単独で持つ（8 章）。

## 3. 端末の保存（IndexedDB）

WebApp の `rime` とキットの別オリジンの `rime-kit` は同じスキーマを使う別の DB。
以降は I4d を実装する際の保存の契約。書き手の一覧は 3.2、既存 DB の切替は 3.5。

### 3.1 書き手の所有権と取引

- **端末登録の排他**。Web Locks の `rime:device-write`（exclusive、`ifAvailable: true`）を使う。
  同じブラウザプロファイル・WebApp origin の同じストレージ区画を共有する全タブが、アカウントや端末鍵の決定前から
  同じ名前を使う。D1/D2、アカウントの作成・取り込み、復旧受取、キット作成・置換の WebApp 側が参加する。
  同じ名前をキット origin でも使い、そこでのキット作成の受取・キットからの復旧供与を互いに排他する。
  別 origin・別プロファイルの排他はサーバの認可・登録状態が担う。両 origin のロックは互いに待たず、busy は相手画面にも返す。
  復旧の `rime:recovery` はこの共通名で置き換える。Web Locks が使えない、または取得に敗れた場合、鍵選択、保存、登録通信を開始しない。
- **ロックの保持と世代**。ロックを保持するコールバックだけが保存モジュール内の権限を発行する。
  `meta` の所有行に新しい所有 ID と単調増加する所有の版を確定してから作業を開始する。旧所有行が残っていても新しいロック保持者が
  置き換え、旧試行を閉じる。同じ保持期間に試行を切り替える場合も新しい試行世代を発行する。
  開始準備・引継ぎ用の権限は初期化と片付けに限定し、通常の書き手は開いている一つの世代、操作の種類と対象に束縛する。
  アカウント作成や復旧も登録操作として独自の世代を持つ。SAS の sid と試行枠は SAS にだけ適用する。
- **現行の参照**。`meta` に現行鍵とその版、登録中の手続き・予約鍵、失効情報を保持する。鍵が未選択でも「空とその版」を比較する。
  版は鍵の予約・切替・関連する紐付け/pin の変更および確認済みの自己失効で進め、同じ鍵でも古い参照を拒否する。
  版を変えた登録操作には取引の完了後に新しい参照を渡す。子の処理に古い参照を付け替えることはできない。
  現行鍵の変更は空からの予約か、旧鍵の終端（取消、確定した全体失効など）を照合した明示的な置換だけ。
  有効な現行端末があるプロファイルでは新規アカウント、D2 の新規追加、新規復旧受取を開始できない。
  再開は保存済み手続き・origin・鍵・アカウントと一致する入口から行う。未完の別手続きは明示的な取消と閉鎖の確認が先。
  D1 とキット供与側は保存済みの既存鍵（キット側は検証済みファイルの鍵）だけを使う。
- **同じ取引で判断**。3.2 の各行の書き込みは、対象ストアと必要な根拠行（所有・世代・現行・墓標・対象行）を含む
  一つの `readwrite` で行う。ロックを取る操作では所有行の ID・版と生存中のローカル権限を照合し、通常の操作では
  開いている世代・手続き・モード・役割・現行の版・期限も照合する。対象が判明した時点でサーバ origin、アカウント、
  K1/K2、用途、登録 ID、組 ID、op_id を固定し、未確定の項目は検証済みの値で一度だけ埋める。
  変更の対象はその世代が予約・採用した行、または引継ぎで明示的に預かった旧行に限る。
  値が違う場合は副作用なしで拒否する。同値の再送でも所有と期限は照合する。
- **確定の順序**。HTTP、WASM、タイマー、画面入力は取引の外。取引内では DB の要求・応答だけで照合から変更まで進め、
  書き込みの直前と最後の要求の成功時にもローカル権限と単調時計・壁時計の締切を確認する。失効時はまだ中止できる取引を
  メモリの失効状態から `abort()` する。取引の成功は `complete` で返す。すでに commit 処理に入った取引は結果まで待ち、
  終了・交代・失効の取引がそれより後に並ぶ。締切の検査点は最後の DB 要求の処理時で、物理的なディスク完了時刻を期限には使わない。
  中断済みの呼び出しには確定済みの結果も返さず、次の所有者が行を読み直す。仕様上の取引の順序は
  [IndexedDB の取引の寿命](https://w3c.github.io/IndexedDB/#transaction-lifetime) を参照。
- **SW の排他**。ジョブは `rime-job:<account>:<job>`（5.2）。取得コールバックが作るローカル権限はジョブと fence に限定する。
  ジョブ関連の同期書き込みにもこの寿命を渡す。ジョブに属さない同期・ページの承認判断・ロック前の通知差し替え記録・通知掃除・診断は
  3.2 の取引内の比較で排他する。登録ロックとジョブロックを入れ子にしない。取得できないことを理由に別の入口から代行しない。

### 3.2 ストアごとの書き手

「登録ロック」は 3.1 の共通ロック。「取引内」は Web Lock を持たず、表の条件を対象行の変更と一緒に検査する操作。
表の書き手以外には更新・削除を許さない。行の種類が同じストアに共存する場合も許可は行の種類に限る。

| ストア・行                                                             | 書き手と排他                                                                                                                  | 同じ取引で確認する条件・許す変更                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `device_keys`、`meta/current_device_key`、現行の版・予約               | D2、登録・取り込み、復旧受取。登録ロック                                                                                      | その手続きの予約に対して空、同一鍵、または終端確認済みの置換元を照合。鍵の挿入と予約・ポインタは原子的。保存済み同一鍵は同じバイト列のみ。D1、キット受取、SW はポインタを保存しない。                                                                                                                                                                                                                                                |
| `device_accounts`                                                      | D2、登録・取り込み、復旧受取。登録ロック                                                                                      | 現行鍵と世代、認証済みの紐付け先。空から一回だけ設定、同じアカウントは冪等。他アカウントに付け替えない。                                                                                                                                                                                                                                                                                                                             |
| `meta/pairing:…` と B 用の保持 A の pin                                | D2、登録・取り込み、復旧受取。登録ロック。自己失効は次行                                                                      | 版、鍵、アカウント、認証済み送信元、A/B の用途と登録・組 ID。保存確認の送信前に認証済みの候補を世代に束縛して記録する。保持 pin への昇格は A の読み戻しと 4.5.3 の対象 ID 付き照会に基づく。確定した A の閉鎖のみで、対応する pin を比較して解除する。完了の identity は必要な A/B のローカル保存とサーバ状態を照合して確定する。                                                                                                    |
| `meta` の失効情報・pin、`shares`、`permission_log`、`approval_mailbox` | 自己失効を適用するページ・SW。取引内                                                                                          | push は照会の合図。認証付き notice の現行鍵、origin、アカウントと既知の対象を照合。新しい全体失効を墓標にし現行の版を進め、対象の試行を閉じ、現行鍵の登録予約を終端化し、同じ鍵の権限ログ・承認と無効な pin を片付ける（3.3）。組単位の失効は確定した組を墓標にし、依存する試行と pin だけを閉じ、権限ログと有効な別用途は保持する。持ち分の削除は notice に列挙され、検証済みバイトと同一のスロットのみ。後述の条件で再適用できる。 |
| `meta` の所有・世代・試行歴・SAS 枠・使用済み sid・開始記録            | 端末登録の各操作。登録ロック                                                                                                  | 所有確立と旧世代の閉鎖は取引内で行う。世代開始と SAS 枠の消費・sid の登録は一体。開始 op_id・最大 ts・チケットの関連は追記または単調更新。閉鎖・引継ぎは対象世代と記録を指名する。                                                                                                                                                                                                                                                   |
| `meta` の登録・移管・復旧・キット状態                                  | 登録、復旧受取、キット作成・置換・復旧供与。それぞれの origin の登録ロック                                                    | 手続きと鍵、サーバ origin、アカウント、供与元と受取先、同じ手続きの版。作成・移管待ち、`recover` 系の予約、`kit-recovery` と置換の進捗の保存・解除。復旧引継ぎの段階は承認したログ先頭と照合。キットの秘密鍵と持ち分はファイルとメモリに留める。                                                                                                                                                                                     |
| `shares`、`quarantine`                                                 | 持ち分保存は D2・初回登録・取り込み・復旧受取。残骸・隔離は対応する登録操作の片付け。登録ロック                               | WASM の保存 callback も世代と用途・対象組を照合。空のスロットだけに保存、同じバイトなら冪等、失効済み組への書き戻しは拒否。残骸はサーバで非 active の終端が確認できた対象だけ compare-and-delete。壊れた値の隔離は compare-and-move、`quarantine` は追記のみ。有効な持ち分の削除は失効だけ。キットの保存確認はファイルの読み戻しで行う。                                                                                             |
| `known_shares`                                                         | D1 と受取側の登録・復旧・キット操作は登録ロック。SW の `devices_changed` は取引内                                             | 現行の版・墓標・アカウントを照合し、検証済み DeviceList が取引内で読み直したすべての既知検証点を含む場合に追記。遅着応答や片付け権限で追記しない。既知行は消さない。                                                                                                                                                                                                                                                                 |
| `enrollments`                                                          | 供与側（D1、キット作成・置換・キットからの復旧）。登録ロック                                                                  | 登録 ID・用途の固定済み寄与と封筒。QR/SAS ブラウザ登録では秘密の `forNewDevice` は封緘前に永続化せず、サーバ宛て寄与と封緘済みの箱を送信前に一体で確定する。再送は同じ値だけ。終端が確認できた登録の行だけ削除する。                                                                                                                                                                                                                 |
| `ops`                                                                  | D1/D2、初回登録・移管、復旧、キットの durable request とその片付け。登録ロック                                                | 用途、要求種別、op_id と対象を照合。保存済みの要求に別内容を割り当てず、完了の削除も同じ行を比較する。開始の不明結果を解決するまでは関連する非秘密の照合情報を保持する。D2 の保持 A 照会は 4.5.3 の世代・op の規則に従う。                                                                                                                                                                                                           |
| `permission_log`                                                       | ページ・SW の同期とローテーション、復旧の引継ぎ。ジョブ関連はジョブロック、復旧は登録ロック、それ以外は取引内                 | origin・アカウント・端末鍵と現行の版、失効墓標、既存の head (seq/hash) または rotation 候補の版を比較。復旧の仮置き・消去はキット鍵と引継ぎ head も比較。自己失効時の墓標・消去は上記の失効取引だけ。                                                                                                                                                                                                                                |
| `approval_mailbox`                                                     | ページの判断、SW の投影・終端・通知個体の記録・掃除。ジョブ処理はジョブロック、判断・差し替え記録・期限掃除・個体掃除は取引内 | 現行のアカウント・端末鍵、墓標、job・approval fence・表示 digest・期限と状態を操作に応じて照合。期限掃除は読んだ版・期限の行だけ。ロック外では 5.2 の差し替え記録の比較 put と、意図 ID または対象 instance の比較削除だけを行う。                                                                                                                                                                                                   |
| `meta/recovery-answered:…`                                             | 復旧の続きの「失くした端末はどれか」に答えたページ。取引内                                                                    | 現行鍵・版・アカウントと全体失効の墓標を照合し、復旧した端末鍵だけを書く。行が無い・別の鍵なら、まだ答えていないとみなす（4.7）。書き込みの範囲と照合は通知設定と同じ。SW は読み書きしない。                                                                                                                                                                                                                                         |
| `meta/notification_settings`                                           | 版 2 の通知設定ページ。取引内                                                                                                 | 現行鍵・版・アカウントと全体失効の墓標を照合し、取引内で現在値を読んで指定のスイッチだけを更新する。同じスイッチは最後に確定した値を使う。SW は読み取りのみ。                                                                                                                                                                                                                                                                        |
| `worker_diagnostics`                                                   | 診断を有効にした SW と、下記の許可リストにあるページの観測。取引内                                                            | 独立した上限付きリングに追記する。イベント名、時刻、UUID、ジョブ ID、件数・経過時間と下記の固定分類を保持する（実体は別のデータベース `rime-diagnostics`。下の「診断の行の上限」と「保存の持ち主の印」）。現行版・失効墓標の照合は行わず、自己失効後も残す。診断の入口には登録・ジョブ・権限ログ・承認の変更権限を与えない。                                                                                                         |
| スキーマと移行初期化                                                   | DB の `versionchange` 取引のみ                                                                                                | 3.5 のスキーマ変更・変換だけ。通常入口から実行できる書き込み権限を発行しない。                                                                                                                                                                                                                                                                                                                                                       |
| `meta` の旧版停止・待機の記録                                          | 更新後の移行確認入口。登録ロック                                                                                              | 3.5 の確認対象 origin・停止確認・サーバ時刻。現行の所有・版と移行状態を取引内で比較し、根拠が揃った場合だけ進める。                                                                                                                                                                                                                                                                                                                  |

Web Push の購読や他端末の失効要求はサーバへの操作で、上表のローカル鍵を書き換える権限を持たない。
比較結果をキャッシュして使う場合も書き込み時には取り直す。永続化の許可は端末の有効化直後に `navigator.storage.persist()` で求める。
ページで書ける診断は次の許可リストに限る。

- `click-page-received`、`click-page-ignored`、`approval-message-received`、`approval-message-ignored`、
  `approval-broadcast-received`、`approval-broadcast-ignored`、`outbound-reconcile-failed`。
- `approval-anchor-accepted`、`approval-anchor-rejected`、`approval-landed`、
  `confirmation-route-requested`、`confirmation-route-committed`、`confirmation-route-failed`。
  読み取り・遷移の発生源、パスの種類、拒否の分類はそれぞれ固定値だけを保存する。
- `confirmation-outcome-started`、`confirmation-outcome`、`confirmation-mailbox-started`、`confirmation-mailbox`、
  `confirmation-ledger-started`、`confirmation-ledger`、`confirmation-refresh-suppressed`、`confirmation-stage`。
  結果、HTTP の種類と表示段階は固定値。所要時間と抑止回数は数値。
- 診断 probe を有効にしたビルドの画面の probe
  （`probe-reserved`、`probe-showing`、`probe-shown`、`probe-show-failed`、`probe-close`、`probe-close-missing`、
  `probe-close-failed`、`probe-landed`）。
- `storage-stalled`（B1）。処理の名前（固定値）、取引の種類、ストア名、abort までと終わるまでの時間、結果の分類、
  文書の ID と畳んだ件数だけを保存する。
- `storage-aborted`・`storage-resumed`（t544）。ブラウザが捨てた取引と、その後のやり直しの結果。実行の場の種類と ID、操作の名前、
  取引の種類、ストア名、所要時間、回数だけを保存する。
- `app-state`（t511）。ビルド ID、通知の許可（`default`・`denied`・`granted`・`unsupported`）、購読の有無
  （`present`・`absent`・`unsupported`）が変わったときだけ書く。購読の endpoint や鍵は読んでも保存しない。
  購読の有無は通知が `granted` のときだけ調べる（アプリが起動時に購読を読むのもこの状態だけ）。
- `write-snapshot`・`write-started`・`write-queued`・`write-waited`（t511）。停止を見たときの保存の印（下の「保存の持ち主の
  印」）。件数、実行の場の種類と乱数 ID、ロック管理のクライアント ID、操作の名前、ストア名、時刻、待った時間と結果の分類、
  ビルド ID だけを保存する。
- `page-hidden`（t534）。画面が隠れた・置き換えられた時刻、`event.persisted`、そのとき開いていた取引（メインと診断の
  データベース、読み取りも）の数・種類・ストア名・経過時間、文書の ID だけを保存する。操作の名前とデータベースの名前は
  入れない。

`push-windows`、`click-windows`、`notification-issued`、`notification-tapped`、`probe-received`、`push-done` と
`probe-declarative-*` は SW の書き込みに限る。診断には任意の URL・本文・例外文字列・資格情報を保存しない。
許可されないイベントと、時刻が安全な非負の整数でない行は保存入口で拒否する。
リングへの追記の失敗件数は同じストアの別トランザクションで集計する。件数は今までどおり `write-failures` に数で持ち
（更新の途中の旧い版のページや SW も同じ数を足し、消さない）、最初と最後の時刻、書けなかった行のイベント名、エラーの名前
（許可リストの固定値か `other`）は別の値 `write-failure-details` に持つ（旧い版は書かないので、件数より古いことがある）。
ページの 2 秒の時間切れで終えた書き込みは結果が不明なので失敗に数えず、その実行の場のメモリに「未確認」として持つ。後から
失敗で終われば失敗に数え、書かれれば消す。失敗の数の書き込みも同じ扱いで、一つの行を二度数えない。数を書けなかった失敗は、
その実行の場のメモリに「未保存」として持つ。

**診断の行の上限（t511、F20）。** リングは時刻順の一つの列で、失敗と停止の行（イベント名が `-failed`・`-timeout`・
`-rejected` で終わる行、結果が `failed`・`timeout` の行、`storage-stalled`・`storage-lost`・`storage-aborted`・`storage-resumed`・`sw-event-held`・
`sw-event-released`・`job-lock-busy`・`app-state`・`write-snapshot` などの固定の名前）と通常の行に別々の上限を持つ。通常の行は 512 件と
128 KiB、失敗の行は 256 件と 64 KiB で、超えた分はそれぞれ自分の古い行から落とす。`page-hidden` は、取引が開いていた
行だけを失敗の行に数える。通常の活動で失敗の行が消えることはない。
診断の画面は二つを分けて出し、先頭にアプリの版（ビルドの時刻）を出す。書き込み失敗の件数には、エラー名を固定の分類
（時間切れ・中断・容量不足など）にした理由を添える。

**保存の持ち主の印（t511、M1）。** 保存が止まったとき、始まって終わらないメインの readwrite をどの実行の場が持っていたかを
読めるようにする。ページと SW は、メインのデータベースの readwrite ごとに Web Locks のロックを一つ持つ。名前が印の
中身（状態、実行の場の種類と起動ごとの乱数 ID、操作の名前、ストア名、時刻、ビルド ID）で、何も保存せず、鍵・ID・値は
入れない。名前は一度しか使わないので、印が他のロックや書き込みを待たせることはない。印の処理の失敗は呼び出し側へ出さない。
ロックの管理は実行の場の外にあるため、凍結した実行の場の印も残って見え、実行の場が終了すると消える。

- **waiting。** 書き込みを頼んだ時点から、始まるか終わるまで持つ。並んだまま止まった実行の場は、後でデータベースがその
  書き込みを始めると持ち主になりうるので、この印だけが手掛かりになる。一覧に出すのは 2 秒より古いものだけ。
- **started。** 取引の最初の要求が成功してから `complete`・`abort` まで（並んでいるだけの取引は持たない）。同じ書き込みの
  二つの印が両方見えるときは started だけを出す。
- **停止の記録。** 印は実行の場と一緒に消えるので、停止を見た実行の場が `navigator.locks.query()` の結果をリングへ書く。
  停止を見るのは、2 秒たっても始まらない書き込みを持つ実行の場（ページと SW）と、ページの停止の控え（下の B1）。行は
  `write-snapshot`（始まった印と待っている印の数）と、印ごとの `write-started`・`write-queued`（同じ `attempt`）で、
  失敗の行の枠に入る。持ち主が同じ間の書き直しは 1 分に一度まで。記録のきっかけになった書き込みが始まるか中止されたら、
  待った時間を `write-waited` として足す（遅いだけの書き込みと停止を見分ける）。待つ間にその実行の場が止められていた時間は
  `asleepMs` に分ける（t556）。止められている間はタイマーが動かず時計だけが進むので、5 秒以上遅れたタイマーの遅れを足す。
  時計が進められたときも同じに見える。書き込みの期限はスリープの間も数えるので、目覚めた直後に中止された書き込みも残るが、
  診断はスリープだった時間を添え、本当の停止より長いものとしては扱わない。
- 診断の画面は先頭に、今持っている印と、記録された停止（いちばん長いものと、それが別なら最新）を出す。始まったことが
  記録されていない停止は、終わりのない長い停止として扱う。最後に動いた時刻は、残っている診断の行が示すいちばん遅い時刻
  （`sw-event-held` は開始と経過時間の和、畳んだ行は `lastAt`）で、下限である。始まった印が無いときは、持ち主がいないとは
  限らないことを添える。
- **持ち主と言える条件。** 印は「その実行の場が書き込みの終わりを受け取っていない」ことを示すだけで、データベースがまだ
  その書き込みを走らせているとは限らない。止まった実行の場の印は、データベースが書き込みを終わらせた後（コミットを
  送った後や、エンジンが中止した後）も残る。持ち主と言えるのは、2 秒より長く待っている別の書き込みが同じ時点にあるときだけで、
  画面はそのときだけ「持っている」と書き、そうでなければ残った印かもしれないと書く。待ちがあるときも、残った印が混じることは
  ある。
- **見えないもの。** 書き込みを頼んだタスクの中で止まった実行の場（ロックの要求がまだ出ていないことがある）。停止を見る
  実行の場が一つも動いていないとき（何も記録されない）。この版より前のページと SW。診断のデータベース自体が応答しないときは
  行が残らない。並んだ後で止まった実行の場の書き込みをデータベースが後から始めた場合は、`waiting` のまま残る（持ち主で
  あることは印からは分からない）。これは停止を直すものではなく、次の停止で持ち主を特定するための記録である。iPhone での
  挙動は未確認で、稼働の観察で確かめる。

**応答しない取引（B1）。** iOS のホーム画面のアプリでは、取引が complete・error・abort のどれも出さないことがある。
`runTransaction` はイベントで終わる。signal は `tx.abort()` を求め、まだ返事のない取引を確かに止められたときだけ、すぐに
終わらせる（下の t544）。それ以外では、そのままでは Promise が終わらないことがある。
ページの操作の経路だけ、`settleOnStall`（`storage/stall.ts`）で呼び出しを 2 秒の時間切れと競わせ、時間切れなら
`StorageStalledError` ですぐに終える（取引には今までどおり signal で abort を求める）。使うのは確認ページの判断の保存と
読み直し、承認の見張りの読み取り、ページの診断の読み書きだけで、Writer の書き込み・SW の処理・取引の層（同期の検証の
閉包にあるファイル）は変えない。確定の途中だった readwrite は後から書かれることがあるので、時間切れの結果は不明として扱い、画面は
「保存できたかは確認できていません」と言う（判断の保存し直しは、行が `ready` のときと、同じ選択がすでに保存されているときだけ成功にする）。
診断の範囲もこの経路に限る。ページは `settleOnStall` の呼び出しのうち、始めて 3 秒たっても終わらないものと、時間切れで
終わらせたもの（返事のない取引は、止めるとすぐに終わる。下の t544）だけを localStorage に控え（同じ文書・同じ種類は最初の一件に数えて畳む）、次の起動で前の文書の分を `storage-stalled` として
リングへ写す。控えの ID を行の `attempt` にし、リングが書き込みを確かめた後にだけ写し済みにする（確かめられなければ次の
起動で写し直し、同じ ID の行は置き換える）。控えのストアと取引の種類は呼び出しの静的な範囲で、実際に待っていた取引ではない
（保存は先に今の端末を読む）。abort の時刻は包みが signal を止めた時刻で、取引が在ったことや `tx.abort()` が走ったことの
証拠ではない。Writer やその他の取引は控えない。SW の `push-done` は、push のリスナーが登録した処理（処理・観測・共有の
掃除・窓の記録と、それぞれの書き出し）が終わった時点を示す。keepAlive はイベントへ直接渡し、待たない（その後もイベントは
延びうる）。数は、その時点でまだ終わっていないその SW のリングへの書き込みで、別の push の行を含みうる（全取引の数ではない）。
検証ビルドの試験の push は対象外。接続を替えるのは、ブラウザが取引を捨てたときと、返事のない取引を signal が止めたとき（下の t544）だけ。

**ブラウザが捨てた取引（t544）。** ホーム画面の複数のアプリなどで、保存のプロセスが二つ同じファイルを開いていると、書き込みを
始められなかった側のブラウザは、その取引を自分から abort する（`tx.error` は `null`）。WebKit はその後も、その接続が閉じるまで
取引を走っているものと数え、同じプロセスの後の取引（同じアプリのページと SW の両方）に返事をしない。`runTransaction` は、
この abort のイベントの中で、その接続を閉じる。

- **signal が、返事のない取引を止めたときも同じ。** ブラウザがもう捨てていて、そのことがまだ伝わっていないだけかもしれない。
  そのイベントはこちらの中止と見分けられないので、読み取りでも書き込みでも、その場で接続を閉じる。`tx.abort()` が通った
  取引は何も書いていないので、呼び出し側にはすぐ signal の理由で終わりを伝え、やり直さない。`abort()` が投げたときは確定の
  途中で、結果は分からない。今までどおり、その取引のイベントを待つ。一度でも返事のあった取引は、止めてもイベントを待ち、
  接続も替えない。閉じるだけなので、中止が続いても接続は増えない。次に保存を使う処理が、一つだけ開く。
- **凍った SW が塞がない。** 並んでいる書き込みを abort するだけでは、その SW が凍ると、後の書き込みがすべて待つ。接続も
  閉じれば待たない（WPE で確かめた）。だから SW は、止めた取引の終わりを待たずにイベントを終えてよい。
- **接続を替える。** 閉じた接続で新しい取引を始めることはない。同じ接続で待っている他の取引は、その場で止めて呼び出し側を
  すぐに起こす（WebKit は、止めた取引の終わりを知らせないことがある）。止めるのが先、閉じるのが後である。逆にすると、WebKit
  では閉じた接続が残り、後の取引が止まったままになることがある。同じアプリの別の実行の場で待っている取引は、接続が
  閉じると進む。`Connection` は同じもので、中の接続だけが替わる。登録や失効の所有は変わらない。やり直しを待つ間に持ち主が
  `Connection` を閉じたら、開き直さずに終わる。
- **一まとまりをやり直す。** 新しい接続で、読み取り・照合・書き込みを最初から行う。前の試みの読み取りの結果は使わない。確定の
  ときの失敗は、書けたかどうかが分からない。だから、やり直しは先に読み、自分が書いた値がすでにあれば成功とする（権限ログの頭、
  確認の選択、失効の適用）。別の値があれば、今までどおり拒否する。失効は、同じ鍵・紐付け・アカウント・組で、版が一つだけ
  進んでいるときに限って見分けるので、サーバにもう一度は聞かない。ジョブの fence は比べずに自分の ID を置く。間に別の実行が
  取っていれば、後から取ったのと同じになり、その実行は次の照合で止まる。版 1 の承認の公開は、同じ問いにもう付いている判断を
  残す。7 回まで、間に合わせて約 1 秒待つ。signal の期限は延ばさない。
  使い切れば、今までと同じエラーで終わり、画面の文も同じ。同じ接続の別の処理の signal で止められた分は、回数に数えない
  （応答しないデータベースでは、判断のボタンの確かめが時間切れになるたびに起きる）。signal のない処理は、今までどおり
  待ち続け、保存が答えれば終わる。
- **判断のボタンの確かめ（`DecisionGuard`）。** 応答しない間は 2・4・8・16・30 秒と間を延ばして確かめ続ける。時間切れの
  確かめの取引は、次の回が始まるまで待たせておく。ほかの持ち主が放せばすぐに書けるので、そこで今の状態を読み直して
  ボタンを戻す。次の回が始まるとき、ページが隠れたとき、画面を離れたときは、待っている取引を止めて接続も閉じる。返事を
  しなくなった接続は回ごとに替わる。隠れたことを知らされずに凍ったページと、確かめの最初の 2 秒のうちに凍ったページでは、
  待っている取引は再び動くまで残る。
- **繰り返さないもの。** こちらの判断での中止、容量不足、signal による中止（始める前に終わった signal では、何も書かない）。登録の所有の取得（`registration-claim`。
  やり直すと、後から取った別のプロセスの所有を奪いうる）、一度の操作で数が進む SAS の開始（`sas-start`）、
  診断の失敗の件数、閉じる途中のことがあるページの診断の行（`diagnostics-once`）。通信・署名・nonce の作成は取引の外にあり、
  保存のやり直しでは繰り返さない。同じ接続の別の処理が中止されて接続が替わったときも、登録の所有の取得と SAS の開始は
  失敗で終わる。SAS の開始の回数は減らず、どちらももう一度始めればよい。
- **記録。** 捨てられた取引ごとに `storage-aborted`、それで止まった一まとまりごとに `storage-resumed`（続けられたら `ok`、
  回数を使い切ったら `failed`）を、場所（ページか SW）・操作の名前・ストア名・時間・回数だけで残す。接続を替えるために
  こちらが止めた取引は `storage-aborted` に数えない。signal が先に終わらせた一まとまりには `storage-resumed` がない。signal が
  接続を替えたときは、それで止まった他の一まとまりの `storage-resumed` だけが残る。
  診断のデータベース自身のことと、一度も開けなかったデータベースのことは残さない（残すと、行が次の行を呼び続ける）。
- **直らないもの。** 先に abort がないまま返事が来ない取引（ディスクの同期が数秒詰まり、待っていた取引を期限が止めたときにも
  起きる）。凍結したページや、古い版のページ・SW が持ち続ける書き込みは、
  ここからは閉じられない。ページの操作は上の 2 秒の時間切れで終わり、SW の処理は signal の期限まで待つ（signal のない書き込みには期限がない）。
- **確かめた範囲。** 実際の二つのプロセスでの確認は Linux の WebKit（WPE）で行った。iOS の実機では試していない。

ページは `pagehide` で開いた取引を localStorage に控え（32 件まで）、次の起動が `page-hidden` としてリングへ写す。
リングが書き込みを確かめた後にだけ控えを消し、それまでは診断の画面が控えから出す。

SW の行 `sw-event-held`（取引が 3 秒以上止まっている間、同じ行を書き直す）と `sw-event-end` は、メインのデータベースで開いたままの
取引の数 `pending` に加えて、その取引を指す `txs` を持つ（`pending` が 0 の行には付けない）。`txs` は古い順に最大 5 件で、
一件は操作の名前（ラベル）、`rw|ro`（取引の種類）、ストア名（`+` でつなぐ）、始めてからの経過ミリ秒を `:` でつなぎ、5 件を超える分は
最後に `rest=<件数>` と数だけを置く（例: `job-fence:rw:meta+device_accounts+device_keys+permission_log:792870,-:ro:approval_mailbox:3100,rest=2`）。
値はコード上の名前と数だけで、鍵・ID・URL・利用者のデータは入れない。保存の入口で文法を確かめ、外れた値は捨てる。
ラベルは `db.ts` の `write` が持つ操作名で、`runTransaction`（`transaction.ts` の任意の引数 `label`）が `db.transaction` を呼ぶ一回の
同期の呼び出しの間だけ取引の記録（`transaction-census.ts` の `labelled`）へ渡す。記録が読むだけで、取引の範囲・種類・durability・
順序・エラーと abort の扱いは、名前の有無で変わらない。名前を渡さない取引（読み取りの `transact` など）は `-`（名前なし）と書く。ストア名を
読めなかった取引も `-`。取引の層が同期の検証の閉包に入るので、同じ系列の compatible の項目（`repair_reread` は unchanged）を
マニフェストに足し、repair の vector を再生成した。実体は `transaction-census.ts` の `pending`／`describePending` で、診断のページと
写しのテキストにも `txs=` として出る。数え上げ自体が失敗しても取引には何も起きない。取引の終わりを聞く登録を名前の読み取りより先にするので、名前を読めなくても、その取引は
数えたまま終われば数から外れ（`idle` が止まらない）、名前だけが空になる。

### 3.3 競合、終了と引継ぎ

| 場面                                                                 | 進める操作                                                                                                                                 | 停止と残す記録                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| QR/SAS と別タブの端末追加・初回登録（nsec を含む）・復旧・キット操作 | 共通の登録ロックを先に取得し、現在の予約を満たした操作                                                                                     | 後発は busy。鍵、ポインタ、試行枠、op_id、HTTP を変更しない。ロック解放後も未解決予約は残り、同じ手続きの再開・閉鎖だけが進める。予約の解除は明示的な取消と、未送信の記録またはサーバで終端を確認した全関連登録の照合後。active A があれば閉鎖で破棄せず、保持または明示的な失効の手続きへ進む。 |
| 登録・復旧後のキット作成／置換                                       | 有効化を確定し登録ロックを解放してから、現行鍵を読み直し同じロックを取り直す。復旧中の置換の供与は同じ所有者内の次の段階として実行できる。 | 再取得に敗れたらキット作成だけを待たせる。有効化済みの端末とファイルの検証状態を保つ。ファイル保存待ちのロックもチケット等の締切で終える。                                                                                                                                                       |
| そのブラウザの現行端末に対する確認済みの自己失効                     | 失効処理は登録ロックを待たず、現行の版の照合と墓標・対象世代の閉鎖を一つの取引で確定                                                       | 登録書き込みが先なら、確定済みの対象だけを失効処理が照合し削除する。失効処理が先なら旧世代の保存は拒否。全体失効の notice で現行鍵の予約を終端化する。旧鍵は失効照会用に残し、旧開始の記録の扱いは下記のとおり。                                                                                 |
| 古い鍵への通知、照会不能、A だけの移管・組の閉鎖                     | 古い鍵への通知で現行を書き換えない。確認済みの組失効だけは対象組・pin を照合し対象世代を閉じる。                                           | 不明な照会で鍵・pin・持ち分を捨てない。組の失効だけで端末全体の墓標を立てない。保持 A が閉じた場合は 4.5.3 に従う。                                                                                                                                                                              |
| 同じ鍵で動く SW・同期・承認ページと登録                              | 表の対象・墓標・版・fence を満たすものは並行。登録ロックの保持だけを理由に通常の署名や同期を止めない。                                     | 途中で現行の版・対象行が変わった操作は破棄して現行を読む。失効後に権限ログや承認を復活させない。診断のリングは独立。                                                                                                                                                                             |

- **自己失効の照会入口**。ページの登録・再開・前面復帰と SW の revoked push は、完成済み identity や登録ロックを必要としない
  専用の照会を使う。現行ポインタ、登録予約のサーバ origin・鍵・版、既知の紐付けまたは認証済みの保持候補を保存から読む。
  保存鍵を読み戻し、公開鍵が対象と一致することを確認して、その origin の `GET /v1/devices/self/revocation` だけに署名する。
  push の鍵・アカウントは照会のヒント。成功した `RevocationNotice` の鍵は署名鍵・予約鍵・現行鍵と、アカウントは
  既知の紐付け・候補と一致させる。アカウントがまだ未確定なら、予約の origin と鍵で認可されたこの応答の account_id を
  失効墓標の対象としてだけ記録し、紐付けや identity を新設しない。起動時に既知の紐付けがある現行鍵も同じ照会を使う。
  失敗、鍵やアカウントの不一致、組だけの失効では全体失効を適用しない。
- **全体失効と予約解除の確定**。照会に使った現行版・予約・既知アカウントが変わったら取引は行を変えず、
  同じ対象が現行なら読み直して再照会する。失効取引は対象世代の閉鎖と墓標、現行版の更新、当該鍵の未完了予約の終端化を一体で行う。
  サーバの全体失効は自鍵を受取先とする登録および自鍵が供与した未完了登録を無効にし、失効済み鍵での新規開始も拒否する（4.6）。
  そのため、同じ notice が確認できれば予約は解除できる。失効済み鍵で一覧・取消を要求する必要はない。
  ポインタは利用不能な旧鍵を指したままとし、利用者が新規手続きを選び、登録ロックの下で旧鍵の墓標と終端を比較して新鍵に置き換える。
  旧鍵の開始記録は閉鎖・照合用に残す。既に有効化された供与先はそのまま。ID や供与先の確定結果が不明な旧記録は
  有効な同アカウント鍵で別途照合できるまで保留し、現行の予約解除・新鍵への置換を妨げない。
  同じ失効で版を二度進めない。削除の比較が合わず残した持ち分は、対象を読み直して検証できたときだけ消す。
  取引の失敗後は次の状態照会で適用を再試行する。組だけの失効は認証済みの照会で確定した対象 ID に限って記録する。
- **終了順序**。画面の寿命と締切の信号をロック要求の前に作り、開始中も離脱、取消、期限、例外を同じ終了処理へ渡す。
  試行の権限をメモリで失効させ、通信・表示・WASM を止め、手元の取引を abort または終端まで待つ。
  取引で世代を閉じる。閉鎖が確定するまで新世代を発行しない。成功、失敗の非同期応答とも元の世代にだけ返す。
  片付け専用権限はそのロック保持中、対象旧世代の取消・照合と、その結果による表の compare-and-delete／pin 解除・片付け記録の更新に限る。全体上限 20 秒の別の締切を持たせる。
  片付け不能でも予約・開始記録を保ち、全 Writer と派生権限を失効させ、残る取引を abort または終端まで待ってから
  ロックのコールバックを返す。DB に所有の解放を書けなかった場合も同じ順序で、DB の解放行を許可の根拠にしない。
  次の所有者を起動すれば直ることを前提にしない。
- **DB 接続と中断**。権限の生存状態はすべての派生 Writer で共有し、接続取得の前後・要求 callback でも検査する。
  接続終了、版変更、画面破棄・BFCache 入り、SW の通常終了ではそのコンテキストの権限を失効させる。画面は `pagehide` で同期的に失効させる。復帰・再読込・SW 再起動は
  新しい取得として、以前のオブジェクト・保留していた callback を再利用しない。強制終了時はブラウザによるロック解放と
  IndexedDB の取引の終端に任せる。後継の所有行・旧世代の閉鎖は同じスコープの先行取引の終端後に確定する。
  SW のジョブは outcome・ログと新しい fence を取り直す。ロック前の通知処理は 5.2 の現行・承認行・個体の照合を最初から行う。
  [Web Locks の適用範囲と終了](https://w3c.github.io/web-locks/#termination-of-locks) を参照。
- **長い待ちと中断の復帰**。登録、移管、ファイル保存やウィンドウ間転送の待ちは有限の締切で区切る。
  nsec の再入力や移管の 72 時間の間はロックを手放し、手続きの予約と非秘密の進捗を残す。
  登録・復旧・キット操作の再開では新しい世代に、サーバで再確認した進捗と一致する旧記録だけを引き継ぐ。
  QR/SAS の暗号試行は再開しない。4.5.3 で旧登録を片付けてから利用者が新試行を選ぶ。
  古いローカル Writer に新世代の権限を発行しない。

### 3.4 実装での強制と試験

- 生の `IDBDatabase`、`IDBTransaction`、`IDBObjectStore`、`IDBRequest`、cursor は保存モジュール内部に置く。
  ページ、SW、同期、WASM adapter には型付きの読み取り・操作を公開する。読み取りも DB のハンドルや cursor を返さない。
  全ストアのランタイム書き込みは一つの入口を通し、内部で操作 ID ごとのストア・キー・権限・取引条件を決める。
  汎用の `readwrite`、生取引を渡す `also`、自由な `meta` 書き込みを廃止する。
  失効とログ・承認の片付け等の複合処理は入口内で一つの操作として組む。
- 型は操作ごとの能力を表す。能力の発行は Web Lock 保持コールバック、または表で許した比較専用入口内で行う。
  private な発行元と実行時の同一性・生存状態を使い、キャスト、偽 Writer、動的なストア名で条件を緩められないようにする。
  `standalone` の理由文字列を渡すだけで書ける権限は設けない。WASM の write callback と durable op の保存・完了にも同じ権限を渡す。
- lint と境界試験は製品 TS・Svelte と WebApp・キット・SW の推移的な import を対象にする。
  保存内部への公開口以外の import と re-export、本番からのテスト・raw put・代替 DB factory、
  グローバル IDB・生ハンドルへの迂回を禁止する。ドット、ブラケット、別名、分割代入、動的 import、
  キャストと動的ストア名の断片を実際の lint 設定で拒否する。型検査や lint を迂回した不正な呼び出しも入口で拒否する。
  テスト専用 factory は製品の依存グラフから外し、例外は保存内部と versionchange のみにする。
- **書き手 × 場面**。次の表は各操作の適用条件。3.2 の各行で put・削除・複合書き込み・冪等な再送を別に列挙し、
  該当する各セルについて期待する行の値と非対象行の不変を検証する。拒否では例外または定義した no-op に加え
  全対象ストアの前後一致と、失敗後の要求送信がゼロであることを検証する。

| 書き手                                          | 現行・再送                                                                        | 競合・交代                                                                                                                                           | 離脱・期限・失敗                                                                                                                                                       |
| ----------------------------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| QR/SAS D1・D2、登録、復旧受取、キット供与・受取 | 所有している通常入口で期待の行が変わる。B 専用は A が不変。同じ入力の再送は不変。 | 実 Web Lock を二接続で取得。相互の busy、取得前の鍵ポインタ不変、旧所有者・同一所有者の旧世代拒否を別々に検証。                                      | 保留した DB 取得、WASM 保存 callback、HTTP 応答と開始中の画面離脱。期限の直前・直後と時計巻戻し。開いた取引の abort と既に確定中の順序を別々に検証。                   |
| 閉鎖・片付け・次の所有者                        | 旧 ID の記録、指定した残骸だけを掃除。A pin と SAS 枠は条件どおり保持。           | release 成功・解放行が残ったままの再読込を別に行い、新所有者が旧行だけを引き継ぐ。新旧の登録 ID が同時に見えても新区分には触れない。                 | 永続解放だけを失敗させ、後継を起動せず古い Writer と派生 Writer を再開して拒否を検証。後継取得後にも繰り返す。片付けの上限後に遅着した応答では新しい取引が始まらない。 |
| ページ・SW の自己失効                           | 照会済み対象だけを削除し墓標と同時確定、同じ失効の再試行は冪等。                  | 失効と保存の両順序、別鍵・別アカウント、部分失効、保持 A、旧通知の遅着を検証。identity 前の D2・開始応答を失った D1 の全体失効で予約を解除し新鍵へ。 | 失効取引の失敗後に再実行し、全体失効の根拠がない場合は予約を保ち、取引失敗で共有ログや承認が半分だけ消えないことを確認。                                               |
| SW のジョブ・通知、ページ判断、同期             | 正しい fence・状態・比較元で更新。通知掃除は意図 ID／instance 一致時だけ。        | 別ジョブとの並行、同一ジョブ二重起動、判断の競合、先頭更新の両順序、自己失効と現行鍵切替を検証。通知差し替えは 5.2 の割込み試験も行う。              | SW 停止から新しい fence で再開。停止前の Writer、期限後のフォーム、差し替え後の古い通知掃除は対象行を変えない。                                                        |
| 診断・移行                                      | 上限付き追記、版ごとの移行結果を確認。                                            | 診断と他ストアは独立。旧ページ／SW の接続が残る upgrade、閉鎖後の再接続、旧 bundle の VersionError を検証。                                          | upgrade 中止、再試行、保留されていた旧要求の再開。旧取引が新版を上書きせず、有効な鍵・持ち分が残ることを確認。旧 JS の遅い再署名には 3.5 の停止確認・待機を試す。      |

自己失効の結合試験では、未紐付け・未保存の D2 を現役端末から失効させ、ページの再開と SW の push の両入口で
予約鍵の照会に成功することを確認する。D1 は対象の開始応答を遮断してから全体失効させ、閉じた旧 Writer に
副作用がなく、旧鍵による一覧・取消がなくても新鍵で明示的に登録できることを確認する。
D1 が既に有効化した別の受取先は失われず、未解決の旧記録は残る。

通常入口を通す結合試験は実 WASM・実サーバーで QR/SAS の A/B、初回登録（DKG/nsec）、復旧・置換、署名ジョブを通す。
実ブラウザでも二つのタブと SW、Web Lock 保持・解放、DB 更新時の混在版と BFCache からの復帰を確認する。
各ガードを一つずつ無効にしたとき、対応する競合・境界・拒否セルが失敗することを確認する。

**実装の状況（I4d-1a）。** WebApp、SW、キットから使う保存 API は生の IndexedDB ハンドルを返さない。
稼働時の書き込みは `storage/db.ts` の操作名ごとの取引に集約し、SW の自己失効でのログ・承認の掃除も同じ取引内で行う。
通常の ESLint 設定で製品コードの内部モジュールへのアクセスと raw 操作を検査する。
この段階のスキーマは v4。v5 の移行、登録 Writer と QR の互換経路は I4d-1b、同期・承認・通知の現行版と fence の照合は I4d-1c で切り替える。

**実装の状況（I4d-1b）。** WebApp とキットの DB を v5 に上げる。現行鍵、紐付け、持ち分、権限ログ、承認、診断は保持し、
旧登録の寄与から平文の `forNewDevice` を落とす。旧形式の寄与は新しい Writer に渡さない。
初回登録、旧 QR の受取・供与、復旧、キット作成は `rime:device-write` を取得してから始める。
登録の書き込みは所有 ID・世代・現行鍵とその版を同じ取引で照合する。画面の離脱と接続終了で Writer は同期的に失効する。
作成の応答が失われた予約は origin・鍵・操作 ID が一致したときだけ再開し、招待コードは必要な場面で再入力する。
明示的な取消では、登録ロックの下で予約・進捗・関連 op を読み、未送信かサーバで終端を確認できたものだけを同じ取引で片付ける。
復旧予約の取消は、予約と対象 origin の復旧マーカーが現行鍵に一致するときに行う。参加画面は、照合済みの参加予約には「追加を中止」、復旧予約には「復旧を中止」を表示する。
v4 から移行した供与前の復旧は、予約がなくても、対象 origin の復旧マーカーと移行した未紐付けの現行鍵が一致すれば同じ入口で取り消せる。
WebApp の起動・復旧とキットの接続で移行が blocked になった場合は、同じ origin の古いタブを閉じる案内を表示し、閉じた後に v5 で処理を続ける。
作成や開始の応答が不明な op と、有効な持ち分のある手続きは保持する。サーバが招待コードを拒否した作成は同じ予約で再入力できる。
旧 QR は開封まで招待の期限を使い、開封済みの確認はサーバの登録チケットの期限まで続ける。
同期・承認・通知への現行版と fence の適用は I4d-1c に残る。main には I4d-1b と I4d-1c を続けて入れる。

**実装の状況（I4d-1c）。** ページ・SW と同期は、DB で観測した現行鍵・版・アカウントを使い、書き込み取引で墓標と対象行を照合する。
署名器・ページの権限ログを開くときは、版・紐付け・pairing identity を同じ読み取り取引で取り、後続のジョブの fence もその参照で発行する。
SW のジョブ用の権限は、ジョブロックのコールバック内で発行し、取引ではその所有期間の fence も確認する。同期はログの先頭またはローテーション候補を比較し、
端末一覧は取引内で確認した既知の検証点をすべて含む場合に追記する。通知個体の差し替えは承認行・現行版・fence・既存ジャーナルと掃除意図の比較を条件とする。
認証付きの自己失効照会は未紐付けの予約にも使い、対象世代の閉鎖・墓標・予約の終端化・確認済みの持ち分とログおよび承認の掃除を同じ取引で行う。
作業中のページでも、参加待ちの照会で登録が見つからないか認証が拒否されたとき、保存鍵による登録・参加の再開時（登録ロックの取得より前）、前面復帰時に専用の照会を使う。
起動時に現行鍵の予約または既知の紐付けがあれば、認証付きの `GET /v1/devices/self/revocation` を待つ。オフラインでの待ちは最大 3 秒。
時刻のずれによる 401 では、同じ上限の中で署名なしの `GET /v1/server` から時刻を取り、失効照会を再送することがある。
全体失効済みの旧鍵と開始記録は照会・後続の照合のため保持する。この段階でのジョブ版の既定は legacy。

**実装の状況（I3b-2c）。** 版 2 の通知設定ページは型付きの保存操作で `meta/notification_settings` を更新する。
現行端末と墓標を照合し、変更した項目だけを取引内で反映する。同じ項目は最後に確定した値を使う。
画面の初期表示と SW は同じ行を読み、値がない場合は詳細オン・自動処理の通知オフを使う。
保存が確定すると画面を更新し、SW は次の通知を組み立てるときに保存値を読む。版 1 の設定ページにはスイッチを表示しない。

**実装の状況（I4d-1d）。** 保存境界の lint は、単純な別名や、宣言時の 1 段・既定値なしのオブジェクト分割代入を使った反射 API を検査する。
グローバルに対する列挙は `Object.entries` と `Object.getOwnPropertyDescriptors` を検査する。
これらの `.apply` は、第 2 引数が配列リテラルで、対象をグローバルと判断できる場合に拒否する。
配列・オブジェクトのリテラルから直接選んだ要素・プロパティを介した参照や、`Function.prototype.call.call` 経由の反射 API も検査する。
配列リテラルの添字は、最初の spread より手前の位置まで解決する。

静的に判定できる形のうち、現行の規則は次の形を追っていない。

- `Object.values(globalThis)`、`{ ...globalThis }`、`Object.assign({}, globalThis)`、`const { ...rest } = globalThis`。
- 引数列が配列リテラルの `Reflect.apply` と `Function.prototype.apply.call`。
- 入れ子や既定値を含む分割代入、既存の変数への代入式としての分割代入。

検査はファイル内の構文と静的に解決できる名前に限る。変数に格納した配列・オブジェクトの要素、任意の関数の引数・戻り値、
別モジュール経由の別名、実行時に組み立てる関数・プロパティ名は、値の流れや実行結果の追跡が必要なため網羅できない。
動的な引数列の展開や `bind` などで組み合わせた反射呼び出しも、呼び出し時の引数の復元が必要なためこの検査の対象外。
`Reflect.get`、`Reflect.getOwnPropertyDescriptor`、`Object.getOwnPropertyDescriptor` の `.apply` は、
第 2 引数が指定されていて配列リテラルでない場合も保守的に拒否する。

lint の対象外の形による生の IndexedDB への迂回は、製品コードのレビューで防ぐ。保存ゲートウェイは実行時に
能力の同一性と生存状態を検証し、権限のない操作を拒否する。

登録画面では、招待コードの再入力後にアカウント作成を通過したら、後続の失敗を「続ける」または enrollment の知らせで再試行できる。

### 3.5 保存の版と移行

- 現行の v4（未公開の PR #68 のデータは移行対象外）から v5 へ上げる。v1〜v3 は既存の段階を経る。
  鍵、紐付け、持ち分、隔離、既知検証点、ログの墓標、承認・診断を保持する。v5 の初期状態は所有者なし・開いた世代なし。
  既存の現行鍵・pin を既定で空にせず、再開入口で origin・鍵・認証済み一覧と保存内容を照合する。
  v5 の行は種別と版を検証し、未知の版・壊れた所有行は空扱いせず停止する。
- `enrollments` の v4 の寄与・封筒は旧形式として扱い、新しい QR/SAS 世代に再利用しない。
  旧行に保存された `forNewDevice` は v5 の upgrade 取引で取り除き、既知の登録 ID は照合・閉鎖用に保持する。
  復旧キットの既知 ID と置換記録も保持し、閉鎖または既存ファイル・サーバ状態との照合から再開する。
  削った寄与が必要な未完の旧登録は片付けて新規に作る。有効な A/B は保持する。
- 旧 QR には新形式の開始記録がない。既知 ID は 4.5.3 で照合する。不明な旧開始の待機は、
  `versionchange` や v5 初回 open の時刻では始めない。対象 K2 への開始を保留し、供与先を特定できないときは
  旧アプリが使ったアカウントの供与を保留する。新しい B には 4.5.3 の保持 A の証拠が必要。
  旧記録に証拠がなければ A を保持し、状態照会と明示的な片付けへ戻す。
- **旧版停止の確認**。配備では両 origin に旧アセットでの起動・復元を防ぐ更新を揃え、WebApp とキットの旧タブ・ウィンドウ・
  インストール版を閉じる。旧 JavaScript と旧 SW の実行環境を終了させるため、ブラウザとインストール版を完全終了する。
  SW を含むプロセスの終了を確認できない環境では OS を再起動する。閉鎖済みの旧タブは復元せず、ネットワークから新版を開く。
  `/_app/immutable/` の古いファイルを消して止めることはしない（[server-storage.md](server-storage.md#前の版のファイルを残す)）。
  v5 は両 origin の配備の版、登録済み SW の active・waiting・installing と現在の controller の版を更新手順で確認する。
  旧キャッシュ・旧登録から v4 を起動できるなら、サイトデータを削除せず更新を完了してからやり直す。
  ページの一覧・SW から見えるクライアント・IDB 接続状態だけでは、休止中のページや旧 SW の停止は証明できない。
  停止確認手順を完了できないプロファイルでは対象の新規開始を保留する。
- **設定からの承認の旧版の停止（5.1.1 の保証の範囲 (A)）**。5.1.1 の R1〜R5 を含む版を配備するときは、この旧版停止の
  確認と同じ手順で、旧い版のページ（旧い接頭辞 `rime.pending-approval:` の写しを読み、期限と取り消しの規則を持たない
  コード）を止めてから、新しい版の書き手を有効にする。旧い版のページが送る `StartSessionRequest` と、それによるサーバの
  行の変化（block の解除を含む）は、5.1.1 の保証の外。停止を確かめられないプロファイルでは、旧い写しの引き継ぎ（期限切れの
  取り消し）だけを行い、「止まった」の表示は R1 の証拠に限る。
- **同期の規則が変わるリリース（t533）**。サーバは現在の `rules_id` 以外の追記を断るので、`rules_id` が変わるリリースでは、
  新しい版が入るまで各端末の自動署名が止まる。入るのは、その端末で Rime を一度開いたとき（メモリに残っていた画面でもよい。5.2）。それまで古い SW の
  追記は断られ、案内だけを出す（5.2 の「規則が新しくなったとき」）。要求は期限まで待つので、間に合えば開いた後に署名する。
  - 変わるかは、配備の前にマニフェストで確かめる。動いているサーバの値と、出すリリースの最後の項目を比べる。違えば止まる:
    `curl -s https://rime.example.com/v1/server | jq -r .rules_id` と
    `grep -o '"rules_id": "[0-9a-f]*"' packages/api-types/src/sync-rules-manifest.ts | tail -1`。
  - **順番は決まっている（t542）。** 画面のファイルとサーバは、サーバを止めている間に、この順で続けて入れ替える。
    (1) サーバを止める。(2) 画面のファイルを公開する。(3) 新しいファイルが配られていることを、外から（利用者と同じ経路で）
    確かめる。(4) そのあとで初めて、新しい規則のサーバを動かす。サーバだけが新しい間は、案内のとおりに開いても新しい版は
    入らず、案内は同じ版からは繰り返さない。
  - **保存の形が変わるリリースには、旧版が止まったことの確認が別に要る**（L69・L79）。今は上の手作業の手順だけで、製品には
    確かめる仕組みがない。`SCHEMA_VERSION` が上がれば `rules_id` も変わるが（`storage/schema.ts` は検査の対象）、版を上げずに
    行の形だけを変えた場合や、端末の側だけで守る規則を狭めた場合は、CI にもマニフェストにも表れない。リリースごとに人が確かめる。
- **待機の起点**。停止確認の後、未認証のまま残った旧送信がサーバ認証へ新しく届かない時点を確定する。
  配備で管理するクライアントの未送信キューとサーバ手前の転送を停止または排出し、取り残した転送に有限の上限がある場合は
  その時間も経過してから、キャッシュを使わずサーバ時刻 `T` を得る。未認証の旧送信の到達に上限を設けられない場合は保留を続ける。
  `T` までに認証された旧開始の署名 ts は最大 `T + 60`。登録 writer での鮮度の再確認により新規確定は
  最大 `ts + 60`、その登録の期限は最大 900 秒後なので、上限は `T + 120 + 900`。
  4.5.3 の送信ごとの最大 ts が既知なら、その ts から直接 `+ 60 + 900` を用いる。
- 登録ロックの下で停止確認と `T`、対象サーバ origin、配備版を v5 の移行記録に確定してから待機する。
  再読込・SW 再起動で根拠が揃った同じ記録は維持する。途中で停止を確認できなかった、記録が欠けた、旧実行の再出現が分かった、
  版が変わった、サーバ時刻が巻き戻った場合は、記録を開始許可に使わず、再度停止を確かめ新しい `T` から計算する。
  新鮮な server_time が上限を過ぎた後に 4.5.3 の一覧・状態を再照会する。照会不能や旧登録の状態不明は待機を続ける。
- 初回登録の `rime.registration` の旧 v1 進捗は、upgrade 後に登録ロックを取った入口が現行鍵とサーバ状態を照合し、
  非秘密の op_id・登録 ID・移管情報を v5 の予約に一度取り込む。欠落・不一致・複数候補では自動で所有先を選ばない。
  legacy の予約を消すのは v5 の保存完了後。引継ぎ完了マーカーで二重取り込みを防ぐ。招待コードと nsec は移さず、必要なら再入力。
- 旧ページと SW は `versionchange` で接続を閉じ、正確な版を指定して開く。v5 の upgrade が blocked なら
  対象 origin の旧画面を閉じて更新する案内を出し、旧 DB に書き戻さない。旧 bundle の VersionError では停止・更新する。
  別端末の旧クライアントからの通信はサーバと
  4.5.3 の再照会で扱う。v5 を開いたプロファイルへの v4 コードの書き戻しや DB 削除による復旧は行わず、修正は前進する版で出す。
- **移行の受け入れ**。旧画面を開始 op 読み込み後や時刻補正の応答待ちで止め、先に v5 を開いてから、
  旧画面の DB 再接続を伴わない再署名を再開する。最初の v5 open から待機時間を過ぎても、BFCache や旧 SW を含む停止確認前は
  対象への新規開始がゼロであることを確認する。停止確認の中断、記録失敗、旧版の復元、再読込、サーバ時刻の巻戻しを独立に試す。
  認証時に許す最大の未来 ts の旧要求が writer に遅着する場合も、上限直前・直後を検証する。
  v4 の fixture は鍵・持ち分に加えて権限ログ墓標、移管待ち、キット置換と引継ぎ途中を含める。

## 4. サーバと端末のプロトコル

### 4.1 共通

- **経路**: HTTPS（TLS）だけ。パスは `/v1/…`、本文は JSON（`rime-api` / `@rime/api-types` の型）、上限 64 KiB
  （`rime-core` のメッセージのデコード前にも長さを検査）。クエリ文字列は使わない。
- **端末の認証**（端末の通常の鍵、要求ごとの BIP-340 署名）。署名するバイト列とヘッダーの形は
  `crates/rime-api/src/auth.rs` に定義し、試験ベクトル `packages/api-types/vectors/request-auth.json` で固定した
  （Rust: `crates/rime-api/tests/auth_vectors.rs` が digest・署名・ヘッダー・拒否する形・時刻の幅・リプレイの規則を検査。
  TS: `packages/api-types/test/auth.test.ts` が digest を独立に計算し直す）。

  ```
  Authorization: Rime-v1 key=<64 hex>, ts=<10 進>, nonce=<32 hex>, sig=<128 hex>
  ```

  - 署名対象: タグ `rime/api/v1/request` のタグ付きハッシュ（`rime-core` と同じ、各部分に 4 バイトの長さ前置）に、
    (1) **設定上の公開 origin**（`RIME_PUBLIC_ORIGIN`。API の origin で、アプリのページの origin とは限らない。
    `Host` ヘッダーは使わない）、(2) メソッド、(3) 送ったままの
    request-target、(4) 実際に送受信した本文バイトの SHA-256（再直列化しない）、(5) ts（8 バイト BE）、(6) nonce
    （16 バイト）、(7) 端末鍵（32 バイト）。
  - 正規化はしない。代わりに受け付ける形を狭くした: origin は小文字の `https://host[:port]`（既定ポートは書かない、
    `http` は `localhost`・`127.0.0.1` だけ）、target は `/v1/` 以下の `[a-z0-9_-]` のセグメントを `/` 一つでつないだもの
    （クエリ・`.`・`//`・末尾 `/`・パーセント符号化なし、256 バイトまで）。それ以外は認証の前に `bad_request`。
    リバースプロキシはパスを書き換えずに渡す。`GET`・`DELETE` の本文は空。
  - ヘッダーは厳密に上の形だけ（スキーム名・区切り・順序・`ts` の先頭 0 なし）。
  - サーバの順序: ヘッダーの解析 → origin・メソッド・target の検査 → 時刻（`|now − ts| ≤ 60` 秒、**両端を含む**）→
    署名の検証 → `(key, nonce)` を永続的な nonce 表に**一意制約つきで一回の挿入**（衝突はリプレイ。複数プロセスでも
    同じ表）→ ここまでが**認証**。この後に**認可**（鍵の状態・役割・アカウント）と処理。処理が失敗しても nonce は
    使用済みのまま（再送は新しい nonce で署名し直し、冪等性は操作 ID で得る）。行は `now > ts + 60` になったら消してよい
    （もう時刻の検査を通らない）。再起動後も残す（`local.db`。バックアップには入れず、復元でも失わない。
    `docs/server-storage.md`）。
  - 実装での順序の補足（PR #17）: `Authorization` は最初に解析するが、解析の結果を使うのは target・本文の形式の検査の
    **後**。ヘッダーと target・本文の両方が誤りなら、target と本文（64 KiB の上限、`GET`・`DELETE` の空本文）の
    `bad_request` を優先して返す（`crates/rime-server/src/api/mod.rs:150-160`）。認証に成功してから JSON を解釈し、
    writer で鍵と対象への認可を確かめる。
  - 認可（鍵の状態ごとに許す要求）:

    | 鍵の状態                                    | 許す要求                                                                                                                                                                                                                                                                                                                                                                                                                                             |
    | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | サーバが知らない鍵                          | `POST /v1/accounts` だけ、かつ本文の `device_key` が署名した鍵と同じとき                                                                                                                                                                                                                                                                                                                                                                             |
    | アカウントの作成者（`enrolling`、初期登録） | 同じ `op_id` での `POST /v1/accounts` の再取得、そのアカウントに**まだない用途**の `POST /v1/enrollments`（`spec` が `dkg` か `import`）とその登録の全手順、自分の取り込みの移管の照会と確定の催促（`GET /v1/enrollments/{id}/transfer`・`POST …/transfer/complete`）、push の購読、自分の権限ログの封の取得（`GET /v1/sync/keys/self` だけ）（`GET /v1/devices` は A と B がそろうまで `forbidden`。初期画面は登録の応答だけで進む）                |
    | 追加の端末（`enrolling`）                   | その鍵を `new_device_key` とする登録の `GET /v1/devices/self/enrollments`・`new-device`・保存確認、push の購読、登録中の自分の権限ログの封の取得（`GET /v1/sync/keys/self` だけ）                                                                                                                                                                                                                                                                    |
    | 現役（`active`）                            | すべて（アカウントの範囲で）                                                                                                                                                                                                                                                                                                                                                                                                                         |
    | 失効猶予中のキット（`revocation_pending`）  | `revocation_at` より前（サーバの時刻、`revocation_at` ちょうどからは失効扱い）に限り: `GET /v1/devices`、自分の `revoke/cancel`、自分の `revoke`（すぐに効く）、自分の組をソースとする復旧（4.7）、権限ログの読み出し（`GET /v1/sync/keys/self`・`/v1/sync/records/after/{seq}`・チェックポイントの断片と封 `/v1/sync/checkpoints/{seq}/parts/{index}`・`/wraps`。追記・ステージ（`/v1/sync/epochs/{epoch}/parts`・`wraps`）・公開は現役の端末だけ） |
    | 失効（`revoked`）                           | `GET /v1/devices/self/revocation` だけ                                                                                                                                                                                                                                                                                                                                                                                                               |

  - 初期登録の権限はアカウントを作った鍵だけが持ち、その鍵の A と B が両方 active になった時点で消える（以後は現役の
    端末の権限）。「まだない用途」は、その用途の組が active でも pending でもないこと（期限切れで取り消された登録は数えない）。
    追加の端末は、`enrolling` でもこの権限を持たない。U3 の試験: 作成から A・B の有効化までの通し試験、追加の端末が
    `dkg`・`import` の登録を始められないこと、作成者が既にある用途の登録を始められないこと、作成の応答を失った後の再取得。

  - NIP-98 にしなかったのは、端末鍵に Nostr のイベントを署名させないため（ドメイン分離）。セッショントークンは
    持たない（Service Worker が起きるたびに署名するだけで済む）。

- **ブラウザの別オリジンからの要求（CORS）**: `/v1` は、設定したアプリの origin（`RIME_APP_ORIGIN`）とキットの origin
  （`RIME_KIT_ORIGIN`）に完全に一致する `Origin` だけに許可を返す。Cookie は使わず、認証情報付きの要求も許可しない。
- **API の origin とページの origin**: 署名・招待・照合コード・キットのファイル・端末の保存の見出しは API の origin
  （`apiOrigin`、`Runtime.origin`）、画面を開く先・窓の相手の確認・通知の行き先はページの origin（`webOrigin`、
  `location.origin`）を使う。API の origin はビルドの `PUBLIC_RIME_API_ORIGIN` だけで決まり、未設定ならページと同じ。
- **サーバの認証**: TLS のオリジンだけ。端末はペアリング時の `PairingInvite.server` と同じオリジンにしか話さない。
- **操作 ID と再送**（作成する操作の冪等性）: 新しい物を作る要求（`CreateAccountRequest`、`StartEnrollmentRequest`、
  `storage_challenge`）は端末が乱数で選んだ `op_id` を持つ。サーバは `(認証した鍵, op_id)` を一意のキーに、本文の
  ハッシュと結果を、作成と**同じトランザクション**で保存する。
  - 同じ `op_id`・同じ本文 → 保存した結果を返す（応答を失った後の再送。招待コードの消費も一回だけ）。
  - 同じ `op_id`・違う本文 → `conflict`。キャッシュは `(鍵, op_id)` に、メソッド・パス（登録 ID を含む）・本文の
    ハッシュを結び付ける。同じ鍵の同じ `op_id` を別のパス（別の登録）に送ったら、本文が同じでも `conflict`（別の登録の
    チャレンジを返さない）。
  - 新しい `op_id` → 新しい操作（取り消した後に同じ内容で始め直すと、新しい登録 ID になる）。
  - `storage_challenge`: 同じ `op_id` は未回答の同じチャレンジを返し、新しい `op_id` は新しいチャレンジ（前のものは
    無効）。
  - 端末は `op_id` を、応答を受け取って保存するまで IndexedDB に置く。
  - 作成以外の手順（DKG の各ラウンド、`import_shares`、`reshare_contribution`）は登録 ID と手順で一意なので、同じ本文の
    再送には保存した結果を返し、違う本文は `conflict`。ジョブの再送は 4.4。
  - **冪等の例外: サーバのメモリだけにある途中状態**（D6・D8、PR #17。`crates/rime-server/src/store/enrollments/rounds.rs`）。
    DKG の途中のラウンド（`dkg_round1` の応答と `dkg_round2` の状態）と、再共有のサーバ側の秘密 `ε`（`ServerCommitState`。
    保存する API がない）と新端末向けバンドルは**永続化せず**、メモリだけに持つ（全体で 256 件、寿命は登録の期限の 15 分）。
    このため、サーバが再起動した後は上の「同じ本文の再送には保存した結果」が成り立たない手順がある。起動時（再起動のとき）に
    DB 上で閉じる登録は 3 種類（`store/mod.rs:282`、`enrollments/mod.rs:446-472`）:
    (a) 途中の DKG（`protocol`。ラウンドを完了する前）、(b) 再共有の `protocol`、(c) 再共有の `pending`（**寄与を受理済みで、
    新端末がバンドルを取得済みでも、保存確認の前なら閉じる**。`ε` もバンドルもメモリだけで作り直せないため）。
    **閉じた登録 ID は二度と進まない**（`ε` を作り直す経路を持たず、再起動前のコミットメントへの応答も拒否する）。端末は
    **新しい `op_id`** で登録を始め直す。同じ `op_id` の `POST /v1/enrollments` の再送も、途中の DKG・未完了の再共有なら新しい登録を
    作らず `enrollment_closed`（410）を返す。`new-device`（バンドル）の取得が 410 になるのは、再起動で閉じた登録、またはバンドルがメモリにない `pending` のとき。通常の `protocol` でバンドルがまだ作られていなければ 404 `not_found`（`enrollments/mod.rs:865-875`）。
    一方、DKG の `pending`（`dkg_round2` が確定して保存確認を待つ登録）は閉じず、記録を暗号化して保存してあるので、保存確認
    （`storage_challenge`・`storage_check`、メモリのラウンドを使わない）へ**直接**進める。**ただし、再起動の後に旧いラウンドの
    再送（`dkg_round1`・`dkg_round2` の同じ本文を含む）をすると、メモリにラウンドがないので `close_missing_dkg` がその
    `pending` 自体を閉じて `enrollment_closed` になる**（`rounds.rs:82-91,145-159,193-198`）。端末は `dkg_round2` の応答を
    受け取っていれば保存確認から再開する。応答を失ったときは、**新しい `op_id` だけでは始め直せない**: 同じ用途の `pending` が
    残っていると、期限前の新規開始は 409 `conflict` になる（`enrollments/mod.rs:527-531,557-560,631-656`）。旧ラウンドを再送して
    410 `enrollment_closed` で閉じる（または旧登録を取り消す）か、期限が切れて旧登録が閉じたのを確かめてから、新しい `op_id` で始める
    （実 DB 試験の順序: 再起動 → pending 確認 → 旧 `dkg_round2` の再送で 410 と閉鎖 → 新規開始。`tests/api_foundation/enrollment.rs:1280-1315`）。
  - `storage_check` はチャレンジごと（`challenge_id`）。チャレンジ C1 の回答が失敗して C2 を取り直した後の C2 の回答は、
    本文が違っても正規の手順。サーバは**コアに渡す前に** `challenge_id` と回答の中のチャレンジ（commitment）が現在の
    未回答のチャレンジと一致することを確かめる（コアの `activate` は検査の前に nonce を取り出すので、古い回答を渡すと
    現在のチャレンジを消費してしまう）。
    - 現在のチャレンジへの回答 → 処理する（下の「保存確認の T1/T2」）。
    - 古いチャレンジ・知らない `challenge_id` への回答 → `check_failed`。現在のチャレンジには触れない。
    - 判定済みのチャレンジへの同じ回答の再送 → 保存した判定（失敗なら `check_failed`、成功なら `active`）。
  - **保存確認の T1/T2**（登録用。ジョブの条件（4.4.3）とは別。保存確認にはリース・fence・ジョブがない）:
    1. **T1（消費）**: 条件「登録 ID が一致、回答した鍵がその登録の保存確認をする鍵（追加の端末なら `new_device_key`、
       初回の DKG・取り込みなら作成者）、登録が pending、`challenge_id` と commitment が**現在の**チャレンジ」で、その
       チャレンジの nonce だけを表から消し、**試行**（`attempt = challenge_id`）を「消費済み」として登録に記録して
       コミットする。
       T1 は nonce を表から**読み出してメモリに保持したまま**削除し、コミットが成功したときだけ次に進む（コミットに失敗したら
       読み出した nonce を捨てる）。
    2. **検証**: 永続化した pending（nonce を持たない）から読み直した `ServerEnrollment` に、回答と T1 で読み出した nonce
       （`ConsumedCheckNonce`、2.4 の U1-b）を渡す（`activate_with`。nonce はこの試行で一回だけ使われる）。コアは証明・
       テスト署名・Registry の照会を行い、`Prepared` を得る（メモリの中だけ）。
    3. **T2（確定）**: 条件「登録の現在の試行がこの `attempt` のまま（T1 の後に新しいチャレンジが発行されていない）、登録が
       pending、期限内、取り消されていない、ソース組が失効していない、一覧の版が登録時のまま（4.5）」を確かめ、
       `storage_bytes` の保存と active への遷移を一つのトランザクションで行い、`mark_stored` する。崩れていたら `Prepared`
       を捨て、試行を失敗として記録する（端末は新しい `op_id` でチャレンジを取り直す）。
    - チャレンジの発行（`storage_challenge`）は登録の行で T1・T2 と直列化する（同じ行の条件付き更新）。消費済みの試行が
      あるあいだに新しいチャレンジを発行したら、その試行の T2 は「現在の試行」の条件で必ず拒否される。
- **エラー**: 2xx 以外は `ApiError { error: { code, message, retry_after_ms? } }`。端末は `code` だけで分岐する。

| `code`                | HTTP | 意味・端末の動き                                                                                                                 |
| --------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------- |
| `bad_request`         | 400  | 形式の誤り（request-target の形を含む）。直して送り直す                                                                          |
| `unauthorized`        | 401  | 署名・時刻のずれ・nonce の再利用・知らない鍵。時刻を `GET /v1/server` で合わせて署名し直す                                       |
| `forbidden`           | 403  | 認可されない（別アカウント、失効した端末、登録範囲の外）                                                                         |
| `not_found`           | 404  | ない（新端末の `NewDeviceBundle` がまだ、など）                                                                                  |
| `conflict`            | 409  | 状態と合わない（手順の順番違い、同じ `op_id` で違う本文、他の端末がリース中）。`retry_after_ms` があれば待つ                     |
| `registration_closed` | 403  | `REGISTRATION=closed`、または `invite` で招待コードなし                                                                          |
| `invite_invalid`      | 403  | 招待コードが無効・使用済み・期限切れ                                                                                             |
| `enrollment_closed`   | 410  | 登録が取り消し・期限切れ・ソース組の失効・再起動で途中状態を失った（上の冪等の例外）。閉じた登録への新しい手順                   |
| `check_failed`        | 422  | コアの検査の失敗（証明、保存確認）。新しい `op_id` でチャレンジを取り直す                                                        |
| `lease_lost`          | 409  | リースが切れた・他の端末に移った・ラウンドがやり直しになった。claim し直す（4.4）                                                |
| `job_closed`          | 410  | ジョブは応答済み・期限切れ                                                                                                       |
| `rate_limited`        | 429  | `retry_after_ms` 待つ。保存確認の検証に失敗した 5 回目の回答（とその同じ本文の再送）にも返り、そのとき登録は閉じている（下の注） |
| `unavailable`         | 503  | 一時的（復元後のセーフモード・ログの隔離を含む）。同じ本文を新しい認証ヘッダーで `retry_after_ms` 後に再送してよい               |
| `internal`            | 500  | それ以外                                                                                                                         |

**保存確認の失敗回数と HTTP**（`enrollments/activation.rs:248-268`、`mod.rs:768-777`）: 現在のチャレンジに対応する回答の証明の検証が
失敗すると、1〜4 回目は 422 `check_failed`。**5 回目は登録を閉じて 429 `rate_limited`**（`retry_after_ms` = 登録の寿命）を返し、
同じ回答の再送にも保存した同じ判定（429）を返す。その後に同じ登録で新しいチャレンジを取りに行く（`storage_challenge`）など
新しい手順を始めると、閉じた登録として 410 `enrollment_closed` になる。端末は 429 を受けたら元の登録を再試行せず、
新しい `op_id` で登録を始め直す（5 回目の 429 は通常の流量制限ではない）。

API の一覧:

| メソッドとパス                                 | 誰が                                                                   | 本文 → 応答                                      |
| ---------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------ |
| `GET /v1/server`                               | 誰でも（認証なし）                                                     | → `ServerInfo`                                   |
| `GET /v1/ready`                                | 誰でも（認証なし）                                                     | → 204。保存できないあいだは 503                  |
| `POST /v1/accounts`                            | 新しい端末（鍵は未登録）                                               | `CreateAccountRequest` → `CreateAccountResponse` |
| `GET /v1/devices`                              | 端末                                                                   | → `DeviceList`                                   |
| `POST /v1/devices/{device_key}/revoke`         | 端末                                                                   | `{}` → `RevokeDeviceResponse`                    |
| `POST /v1/devices/{device_key}/revoke/cancel`  | 端末・キット                                                           | `{}` → 204（遅延中のキットの失効を取り消す）     |
| `GET /v1/devices/self/revocation`              | 失効した端末                                                           | → `RevocationNotice`                             |
| `PUT` / `DELETE /v1/devices/self/push`         | 端末                                                                   | `PutPushSubscription` → 204                      |
| `GET /v1/devices/self/enrollments`             | 新しい端末（D2）                                                       | → `PendingEnrollments`                           |
| `POST /v1/enrollments`                         | 端末（D1・最初の端末）                                                 | `StartEnrollmentRequest` → `EnrollmentTicket`    |
| `POST /v1/enrollments/{id}/messages`           | 端末                                                                   | `EnrollmentMessage` → `EnrollmentReply`          |
| `GET /v1/enrollments/{id}/new-device`          | 新しい端末（D2）                                                       | → `NewDeviceBundle`                              |
| `GET /v1/enrollments/{id}/status`              | 元の現役の供与端末（D1）の鍵で署名                                     | → 既存の `Active`（active のみ、読取専用）       |
| `POST /v1/jobs/{job_id}/claim`                 | 端末                                                                   | `JobClaimRequest` → `JobClaim`                   |
| `POST /v1/jobs/{job_id}/steps`                 | リースを持つ端末                                                       | `JobStep` → `JobStepReply`                       |
| `POST /v1/jobs/{job_id}/complete`              | リースを持つ端末                                                       | `JobCompletion` → `JobCompleted`                 |
| `POST /v1/jobs/{job_id}/release`               | リースを持つ端末                                                       | `JobRelease` → 204                               |
| `POST /v1/sessions`                            | 現役の端末                                                             | `StartSessionRequest` → `ClientSession`          |
| `POST /v1/connect-tickets`                     | 現役の端末                                                             | 本文なし → `{ ticket }`（`docs/relay.md`）       |
| `POST /v1/sessions/end`                        | 現役の端末                                                             | `EndSessionRequest` → `ClientSession`            |
| `GET /v1/sessions`                             | 現役の端末                                                             | → `ClientSessionList`                            |
| `POST /v1/outbound`                            | 現役の端末                                                             | `StartOutboundRequest` → `OutboundJob`           |
| `POST /v1/sync/records`                        | 現役の端末                                                             | `AppendSyncRecord` → `AppendSyncReply`           |
| `GET /v1/sync/records/after/{seq}`             | 現役の端末、期限前の猶予中のキット                                     | → `SyncRecords`（`SyncEntry` の列）              |
| `GET /v1/sync/checkpoints/{seq}/parts/{index}` | 現役の端末、期限前の猶予中のキット                                     | → `EpochPart`                                    |
| `GET /v1/sync/checkpoints/{seq}/wraps`         | 現役の端末、期限前の猶予中のキット                                     | → `SyncKeyWraps`                                 |
| `POST /v1/sync/epochs`                         | 現役の端末                                                             | `PublishEpoch` → `SyncHead`                      |
| `GET /v1/sync/keys/self`                       | 現役の端末、期限前の猶予中のキット（登録中の端末は自分の分の取得だけ） | → `SyncKeyWraps`                                 |
| `POST /v1/enrollments/{id}/takeover`           | 取り込み中の作成者                                                     | `TakeoverRequest` → `TakeoverTicket`             |
| `GET /v1/transfers`                            | 現役の端末                                                             | → `TransferList`                                 |
| `POST /v1/transfers/{id}/cancel`               | 旧アカウントの現役の端末                                               | `{}` → `TransferInfo`                            |
| `GET /v1/enrollments/{id}/transfer`            | 取り込み中の作成者                                                     | → `TransferInfo`（最新の状態）                   |
| `POST /v1/enrollments/{id}/transfer/complete`  | 取り込み中の作成者                                                     | `{}` → `TransferInfo`（確定の催促、冪等）        |
| `POST /v1/sync/epochs/{epoch}/parts`           | 現役の端末                                                             | `EpochPart` → `EpochStaged`                      |
| `POST /v1/sync/epochs/{epoch}/wraps`           | 現役の端末                                                             | `EpochWraps` → `EpochStaged`                     |
| `GET /v1/jobs/{job_id}/outcome`                | ジョブのアカウントの現役の端末                                         | → `JobOutcome`                                   |
| `GET /relay`（WebSocket）                      | Nostr クライアント                                                     | NIP-01（kind 24133 のみ）                        |

登録の状態照会はブラウザ向け再配布が対象。対象外と不在は同じ `not_found`（404）を返す。

### 4.2 アカウント作成と最初の鍵

作成（DKG、nsec 取り込み、移管を含む）では 3.1 の登録ロックを鍵の選択より前に取得する。
鍵の予約と登録進捗は 3.2 の書き込み口に任せ、再読込や移管の長期の待ちからは 3.3 の新しい世代で再開する。

```mermaid
sequenceDiagram
  autonumber
  participant D as 端末（WebApp + rime-wasm）
  participant S as rime-server
  D->>S: GET /v1/server
  S-->>D: ServerInfo（registration、vapid_public_key、relay_url、server_time）
  Note over D: 端末鍵と op_id を生成して IndexedDB へ
  D->>S: POST /v1/accounts（端末鍵で署名、op_id、invite_code）
  S-->>D: account_id（REGISTRATION の判定・招待コードの消費・op_id の記録は同じトランザクション）
  loop A（user）と B（signer）
    D->>S: POST /v1/enrollments（op_id、spec: dkg）
    S-->>D: EnrollmentTicket（enrollment_id）
    D->>S: messages dkg_round1
    S-->>D: dkg_round1（server_package）
    D->>S: messages dkg_round2（秘密）
    S-->>D: dkg_round2（server_package、秘密）
    Note over D,S: 双方 part3。サーバは pending（U1-c）
    D->>S: messages storage_challenge（op_id）
    S-->>D: storage_challenge
    Note over D: store_and_respond_async（IndexedDB に書き、読み戻した値だけで回答）
    D->>S: messages storage_check
    Note over S: activate → 保存のトランザクション → mark_stored
    S-->>D: active（pair_id）
  end
  Note over D: A と B の両方が active で端末が active。navigator.storage.persist()、復旧キットの作成を促す
```

nsec の取り込みは A の DKG の代わりに `spec: import` → `import_nsec` → `import_shares` → 保存確認。B は常に DKG。

**有効化後の B は同じアカウント内で不変。** 最初に保存確認を終えた B の組が、その `account_id` の NIP-46 通信用公開鍵を
確定する。以後の操作で変わるのは持ち分・組・端末・一覧やメンバーの版で、B の公開鍵は同じ。サーバは
`crates/rime-server/src/store/enrollments/` の次の書き込み口でこれを強制する。

- 初回登録と組の有効化。`mod.rs` の `check_purpose_available` は用途の鍵が既にあれば再共有以外の新規登録を拒否する。
  `activation.rs` の `activate_pair` は `account_keys` の `(account_id, purpose)` の公開鍵を上書きせず、
  既存値と候補の公開鍵が異なる場合は同じ取引内で `key_in_use` を返す。並行した初回登録にも確定時にこの照合が効く。
- B のやり直し（4.5.3）は受取側の未完の登録を閉じ、保持 A の pin に束縛された同じ相手・アカウント・B の `groupKey`
  で B を再共有する。キット作成・復旧（4.6、4.7）も同じアカウントの A/B を再共有する。`mod.rs` の `source_share` は
  元の組をアカウント・供与者・用途・active 状態で照合し、`begin_reshare` はその持ち分の公開鍵を再共有の文脈に固定する。
- 移管は A の所有だけを新しいアカウントへ移す。`transfers.rs` の `commit_transfer` の所有更新と
  `transfer_revocations` の対象は `purpose = 'user'`。旧アカウントの B は残り、移管先の B と権限ログは別のアカウントに属する。
  失効は対象の組・端末を閉じ、`devices.rs` の `Revocation::apply` が用途の一覧の版を進める。
  `release_user_key` は A だけを解放するので、最後の B の組が閉じても B の公開鍵は予約されたまま。

この書き込み規則は確定済みの `account_keys` 行を前提とする。バックアップ復元でも同じ B を含む状態を使う（5.8.1）。

取り込みの前に `nsec-import.md` 2 章の注意書きと、次の案内を nsec 入力画面に表示する。

> nsec で戻せるのは、あなたの npub の鍵だけです。以前の bunker URI、接続済みのクライアント、
> 許可した操作を戻すには復旧キットが必要です。キットがない場合はクライアントをつなぎ直し、権限を設定し直してください。

移管の申請前にもこの範囲を表示し、旧アカウントに現役端末があれば証明から 72 時間待ち、
その間は旧端末から取り消せること、現役端末がなければすぐ移管することを伝える。
待機画面には下記の TransferInfo の状態と確定予定時刻を表示する。選択できる手続きはこの移管の 1 本とする。

**取り込んだ A はサーバ全体で一つのアカウントだけ**（9.2 (c)、確定）:

- 一意制約は **active の A の組**に掛ける（アカウントをまたいで、active な用途 A の組の公開鍵は一つのアカウントにしか
  ない）。確定は有効化のトランザクション（4.1 の保存確認の T2）の中の一意制約で行い、先に active になった方が勝つ。
  pending の取り込みは制約に数えないので、未完了の取り込みが他人の A を占有することはない。
- 負けた取り込みは T2 で `key_in_use` になり、pending のまま（取り消すか、下の移管を求める）。
- **全端末を失った所有者の再登録・移管**（重要 1・2）: 所有者は元の nsec を持っている。
  1. 新しいアカウントで取り込みを始め、保存確認まで進める。T2 の一意制約で `key_in_use` になったら、その取り込みは
     **移管待ち**になる（pending のまま。登録の期限は移管の `expires_at` まで延びる）。保存確認の検証を通った `Prepared` は
     暗号化して「移管待ちの持ち分」として保存し、まだ active にしない。
  2. 端末は `POST /v1/enrollments/{id}/takeover`（`TakeoverRequest`）で、`import_nsec` が作った**知識の証明**
     （`TakeoverProof`、2.4。BIP-340 署名ではない）を送る。サーバは証明を A と、自分の origin・この登録・この取り込みの文脈
     ダイジェスト・`expires_at` に対して検証し（`expires_at` は検証時刻から**最大 15 分先まで**受理する。期限内の同じ証明は
     何度でも検証に成功するので、再送が取り消し後の移管を復活させないよう、確定側が所有の版・登録・移管の状態を照合する。
     `crates/rime-server/src/store/enrollments/transfers.rs:140`）、**移管の記録**（`TransferInfo`: `pending`、`effective_at` = 72 時間後（旧
     アカウントに現役の端末がなければすぐ）、`expires_at` = `effective_at` + 24 時間）を作る。記録には、その時点の A の
     **所有の版**（A がどのアカウントに属するかの行の版。所有が変わるたびに +1）と、移管待ちの持ち分の登録 ID を結び付ける。
  3. 旧アカウントの `devices_changed` を送信待ちに記録する（配信は U4）。旧アカウントの現役の端末は `GET /v1/transfers` で `outgoing` の移管を見て、
     `POST /v1/transfers/{id}/cancel` で取り消せる（取り消されたら移管は `cancelled`、取り込みは取り消し）。
  4. 移管先の作成者（取り込みの間は `enrolling`）は `GET /v1/enrollments/{id}/transfer` で、自分の登録に結び付いた移管一件の
     **最新の状態**（`TransferInfo`。旧所有者の取り消しも見える）を読める。チケットの値は申請時点のものなので、端末はこちらで
     確かめる。
  5. **確定は一つのトランザクション**（`effective_at` 以降、`expires_at` まで）。主な契機は**サーバの永続タイマー**
     （`effective_at` に一度、以後は失敗したら数分おきに `expires_at` まで）で、新側の端末は
     `POST /v1/enrollments/{id}/transfer/complete` で早めの確定を催促できる（冪等。まだなら今の状態を返すだけ）。条件
     「移管が `pending`、A の所有の版が記録のまま（途中で A が解放されたり別のアカウントに移ったりしていない）、移管待ちの持ち分の
     登録がまだ pending で取り消されていない」を writer 上で確かめる（先に両アカウントの intent を `local.db` に書く）。続けて
     (1) A の所有を新しいアカウントに移し、(2) 移管待ちの持ち分を保存して新しい
     組を active にし（`mark_stored`）、(3) 旧アカウントの A の組をすべて失効させ（4.6 の削除を含む）、(4) 移管を `completed` に
     する。(1)〜(4) は主 DB の同じトランザクションで、その後に `local.db` の墓標と ratchet を進めて intent を消す
     （順序の詳細は `docs/server-storage.md`）。条件が崩れていたら何も変えず `expired`。新側が期限までに確定できなければ（保存確認がまだ・失敗）`expired` で、
     旧アカウントは何も失わない。
  6. 旧アカウントの B とほかのデータは残る。
- 旧アカウントの最後の A の組が失効した後は、その A は空いているので、普通の取り込みでそのまま active にできる（古い移管の
  記録は所有の版が違うので、その後の所有者には効かない）。
- **移管用の封筒の保管と削除**（PR #19、`enrollments/transfers.rs:91-116,316-352,478-503`）: 取り込みの保存確認が `key_in_use` に
  なると、確定用のレコードと持ち分を移管専用の用途（`TRANSFER_RECORD`・`TRANSFER_SHARE`）で封筒暗号化して保存する。登録の期限は
  移管の申請までは元の期限、申請後は `effective_at` + 24 時間。取り消し・失効・期限切れでは閉鎖の処理が移管用の封筒を削除し、確定では
  active 用に封筒を作り直してから移管用を削除する。ここまでは稼働中の DB の扱いで、バックアップに残る期間は 30 日
  （`docs/server-storage.md` のバックアップと鍵の更新）。
- **復元後の所有の凍結**（PR #19）: バックアップの復元で A の所有行を失っても、ratchet に残した直前の A の公開鍵は凍結して
  別アカウントの取り込み（T2）を止める。未照合の移管 intent は、両アカウントの移管 API（取り消しを含む）を閉じたままにし、
  失効の通知の照会だけ従来どおり扱う。凍結や未照合 intent を解く操作は設けない（独立した肯定的な証拠かオーナー承認済みの手順が
  要る。`docs/server-storage.md`）。移管後に所有行を失った旧側の `DeviceList.user_key` には、所有カウンタに残した直前の A の
  公開鍵を返す。移管済みであることを画面でどう伝えるかは U7 で決める。
- nsec を知る人は誰でも移管を求められる（取り込みの限界、`nsec-import.md` 2 章）。旧アカウントの利用者が取り消せる 72 時間が
  唯一の防御で、両者が nsec を持つなら鍵は漏れている（新しい鍵への移行を勧める）。
- 受け入れ試験（U3・U1）: 組の協調署名（`sign_event_id`）で作った署名が移管の証明として拒否されること。移管待ちの間に旧側が
  取り消せること。新側の保存確認が間に合わないとき旧側が何も失わないこと。A が途中で解放され別のアカウントに移ったとき、
  古い移管が新しい所有者に効かないこと。確定のトランザクションの途中で止めても、所有・新しい組・旧い組の失効が揃って
  起きるか、どれも起きないこと。

### 4.3 Web Push の購読

- 端末は有効化の後に `PushManager.subscribe({ userVisibleOnly: true, applicationServerKey: vapid_public_key })` し、
  `PUT /v1/devices/self/push`。サーバは端末鍵ごとに購読を一つ持ち、保存のたびに版を 1 増やす。push サービスが
  404/410 を返したら `PushOutcome::Gone { subscription_version }` で、**その版のままなら**消す（条件付きの削除。
  送信中に `PUT` で新しくなった購読は消さない）。端末は起動のたびに購読を確かめ、変わっていれば送り直す。
- `PushMessage`（`job`・`enrollment`・`sync`・`devices_changed`・`revoked`）は SW を起こす目印。
  秘密や実行内容は入れず、端末は認証付き API で取りに行く（`revoked` も同じ、4.6）。
- `job` の `lane` は、端末が要求を待たせる列の名前（4.4.5.2、t570）。値は、その署名器につながっているアプリ
  （`job_client_sessions` が `known`）の公開鍵。つながっていない送り手はすべて同じ 0 の並び。暗号化した本文にだけ入れ、
  いつも同じ長さで送るので、push の中身と長さからは、push サービスにアプリのことは何も分からない。ただし、要求が 15 秒より長く
  待つほど混んでいるときは、どの要求の push が繰り返されるかが、どれが同じアプリからのものかによって変わることがある。
- `job` は TTL = 送信時点の締め切りまで、Urgency `high`、Topic はジョブごと。配送済み push の `deadline` は
  延長されないので、承認待ち以後は API と IndexedDB から有効な締め切りを得る（4.4.3、5 章）。
- iOS の Safari は push ごとに通知の表示を求める（PR #4、`docs/ios-probe.md`）。SW は毎回一般通知を表示し、
  表示時点で最短表示時間後の片付けを予約する。承認待ちの案内は全端末に届ける。通知の詳細と片付けは 5 章。

### 4.4 NIP-46 の要求の処理（ジョブ）

#### 4.4.1 どの端末が処理するか（確定: 全端末に push、先着 1 台）

ジョブごとにアカウントの全ブラウザ端末を起こし、先に claim した端末がリースを得る（9.2 (b)、確定）。どの端末が先着しても
同じ判断と一回性になるように、権限・処理済みの要求・`logout`・bunker secret の消費を**端末間で同期する**（4.4.5 の権限
ログ）。利用者の確認が必要なら、SW は承認待ちの照合・表示データを権限ログで E2EE 共有し、サーバには `defer` で
確認が必要という分類だけを知らせる。確認後は現役の適格端末のどれでも先着でリースを得られる。要求内容、アプリ名、
判断の値は平文の API・push に入れない。署名の可否は端末が決める。
つながっていない送り手の要求は、鍵ごとに 1 件ずつ push する（[relay.md](relay.md)「つながっていない送り手の枠」）。

#### 4.4.2 流れ

```mermaid
sequenceDiagram
  autonumber
  participant C as Nostr クライアント
  participant R as Relay（内蔵 / 外部）
  participant S as rime-server
  participant P as Push サービス
  participant D1 as 端末 1（Service Worker）
  participant D2 as 任意の現役端末（ページと SW）
  C->>R: kind 24133（B 宛て、NIP-44）
  R->>S: RelayHub → Inbox（署名検証・重複排除済み。内蔵 Relay の OK はキューに入ったときだけ true）
  Note over S: ジョブを作る（job_id = H(account, event.id)）、締め切り = 今 + 120 秒
  S->>P: PushMessage job（アカウントの全ブラウザ端末）
  P-->>D1: push
  D1->>S: POST /v1/jobs/{id}/claim
  Note over S: リース（fence を +1、10 秒）。D1 の組で B の ECDH 部分点と<br/>nonce（B 用、A 用は未署名なら）を作り永続化。progress に確定済みの結果
  S-->>D1: JobClaim
  Note over D1: 要求イベントの検証 → 協調 ECDH（DLEQ 検証）→ 復号<br/>→ メソッドの解釈 → 重複排除（4.4.5）→ 権限判断（自動 / 利用者に確認）
  D1->>S: steps bind_request（鍵付きの要求タグ・内容タグ）
  Note over D1,S: 代表だけが処理を続ける。追随ジョブは 4.4.4.1
  opt 利用者の確認が必要
    D1->>S: 権限ログへ承認待ちの暗号化レコードを追記
    D1->>S: steps defer（期限切れの暗号文と B の署名持ち分）
    Note over S: 期限切れ応答を 2-of-2 で集約して非公開で保存。承認待ちを確定し旧リースを閉じる
    S->>P: 全端末への承認待ちの案内（一回分）
    P-->>D2: job push
    D2->>S: outcome と権限ログを確認
    Note over D2: ページが表示・判断を保存、SW が共有判断を追記
    D2->>S: claim（approval_fence）
    S-->>D2: 先着端末に新しいリースと nonce
    Note over D2: 再復号・照合・権限ログ確認後、判断を採用
  end
  Note over D1,D2: 以後はリースを取った SW が以下を処理（図では D1）
  Note over D1: 判断を記録し、検証済みのログ head を authorize でリースに結ぶ（4.4.5.2）
  opt nip04_* / nip44_*（A で相手 Q と）
    D1->>S: steps ecdh_partial（Q）
    S-->>D1: A の部分点（DLEQ 付き。ジョブの相手は Q に固定）
  end
  opt sign_event（progress.user_signature がなければ）
    D1->>S: steps sign_user_event（イベント ID だけ、端末の commitment と持ち分）
    Note over S: 条件付き更新で A の nonce を消費 → ID に署名・集約・A で検証 → 署名（UserSignature）をジョブに確定
    S-->>D1: UserSignature（ID と署名）
  end
  Note over D1: 応答 JSON を NIP-44（B）で暗号化、B の持ち分で署名
  D1->>S: POST /v1/jobs/{id}/complete
  Note over S: 条件付き更新で B の nonce を消費 → 署名・集約・検証 →<br/>一つのトランザクションで: 署名済み応答・宛先ごとの未送信記録・セッション更新・ジョブ完了
  S-->>D1: JobCompleted（event_id）
  S->>R: 公開（未送信記録から。再起動後も同じイベント ID で再送）
  R->>C: 応答
```

#### 4.4.3 リース・fence・ジョブに固定する結果（重要 1）

オーナー判断 `msg_407c436943b7`（L24）と `msg_5b1d25836094`。この節と 5 章は実装先の契約。設計 PR のサーバは
新しい claim の項目・`bind_request`・`defer`・`authorize`・`suppress_push` を `bad_request` で拒否し、従来の outcome では追加項目を省く。

- **永続状態（受信ジョブ）**: `queued`、`leased`、`awaiting_approval`、終端の `completed`・`expired`・`cancelled`。
  承認待ちは待ちを作ったリースの参照、開始時刻、ジョブの有効な締め切りを持つ。参照は defer の再送判定用。現役のリースと署名用
  nonce は空。新しいリースの期限は `min(now + 10 秒, deadline)`。`now >= deadline` で終了、`now >= expires_at` でリース失効。
- **通常 claim**（`POST /v1/jobs/{id}/claim` に `{}`）: queued または承認待ちを経ていない期限切れリースを先着で
  取る。有効なリースを既に持つ同じ端末への再送は同じリースと commitment を返す（したがって同じ端末の二つの SW が一つの
  リースに乗りうる。守りは 4.4.5.2 の「拒否のリース」）。別の端末には `conflict` と
  `retry_after_ms`（リース残り時間）。承認待ち由来のジョブには `approval_fence` が必要。終端は `job_closed`。
- **取り直し**（同じ route に `{"restart":{"lease_id":…,"fence":…}}`）: 署名した現役端末が持つ現在の有効なリースと
  ID・fence が一致する場合だけ、同じ状態更新で旧ラウンドを閉じ新しいリースを割り当てる。他端末の有効なリースは
  通常 claim と同じ `conflict`。有効なリースがないか、自分の現在の参照と違えば `lease_lost`。同じ旧参照の再送では
  fence は再度進まない。応答喪失後の回復は 5 章。別端末が先着した後は旧端末から変更できない。
- **承認待ちへの移行**（`POST /v1/jobs/{id}/steps` の `defer`、オーナー判断 `msg_8b835d7b0db0`）:
  端末は復号した要求 ID に `{"id":…,"error":"approval_deadline"}` を対応させ、B と C の NIP-44 で暗号化する。
  kind 24133、pubkey B、p タグ C の未署名イベントを `expiry_response` として、現リースの B の nonce commitment から
  作った端末の `device_commitment`・`signature_share` と `lease` を送る。端末が単独で署名済みイベントを預ける形には
  せず、既存の `complete` と同じくサーバが T1/T2 を使って 2-of-2 を集約する。この B の nonce は期限切れ応答のみに
  消費し、A で署名しない。サーバは kind・B・C・正規形・集約署名を検証し、暗号文の意味は端末が保証する。
  - T2 はリース・現役の持ち分・fence・期限を照合して、署名済みイベントとその作成 fence、待ち、初回の案内 outbox を
    一つの主 DB の更新で書く。通常配送とリースを閉じ、未使用の A nonce と旧リースの仮 Relay 購読を片付ける。別 DB の
    nonce はリース無効化で直ちに使えなくし、応答前に物理削除する。停止後は起動時に掃除する。
  - 応答は `{"step":"deferred","approval":{"fence":…,"deadline":…}}`。現在の待ちを作った同じ端末、同じ lease と
    fence、同じ本文の再送には保存済みの応答を返す。本文を変えた再送や、次のリース・待ちに進んだ後の旧 defer は
    `lease_lost`（終端は `job_closed`）。T1 後に中断して保存がなければ同じ nonce ではやり直せない。
  - 未延長のジョブは受付から 120 秒。初回 defer が期限内に確定すると `deadline = now + RIME_JOB_APPROVAL_TIMEOUT_SECONDS`
    （未指定なら 300 秒、120〜3600 の整数秒。範囲外は起動エラー）。再送・再確認・失効・再起動・設定変更でも同じ期限。
    再 defer は新しい lease の B nonce で署名し、T2 で期限切れ応答を置き換える。新しい候補を保存できるまで旧候補を残す。
  - **応答を選ぶのは代表ジョブだけ**（4.4.4.1）。待ち中は Relay に応答しない。期限前の complete の確定では本結果（拒否なら
    `approval_denied`）を選び、預かった候補を同じ更新で捨てる。期限に達した S2 または S3 は、期限処理が現行候補を
    選び、`expired_with_response` と既存の公開 outbox を同じ更新で書く。期限以降の complete（T1/T2 間の到達も含む）は
    確定させない。資格の失効は再開リースを無効化するが、アカウントの B が有効なら期限切れ候補は共有の待ちに残す。
    アカウント・対象の B が取り消された場合は候補も破棄する。再起動は既存 outbox の同じイベント ID を再送する。
    候補の投函だけでは操作を完了せず、期限切れ応答には権限付与やセッション変更を伴わない。
- **バックアップを戻しても応答の選択を変えない**。版 2 の受信ジョブを終端にするときは、writer が条件を照合した上で、
  最初にアカウント・B・C・要求キー・代表ジョブ ID・終端状態・選択した応答 ID と fence（応答なしなら空）を `local.db` の intent として
  耐久記録する。次に主 DB の終端・既存 outbox・セッション等を確定し、両側の照合後にだけ公開する（既存の
  `applied_ops` による確定照合に従う）。コミット有無が不明な intent、古いバックアップと不一致の終端、journal の
  喪失は対象のジョブを閉じ、別の応答を選ばない。確定した選択を含む整合した保存を復元できたときだけ再開する。
  主 DB に確定していないと証明できる intent（満杯のディスクや停止で書けなかったもの）は、サーバが応答なしの終端として
  完了させる。応答と outbox は終端の選択と同じ主 DB の取引にあり、`local.db` の ratchet がその取引に届くまで公開せず、
  `outcome` や再送への成功の返答もしない。したがって、選択が確定していないジョブは何も送っていない。前の版が書いた、
  応答を指す intent にはこれを言えないので、閉じたままにする。
  束縛は intent のとおりに確定するため、同じ要求 ID に新しい応答は作られない。条件は `docs/server-storage.md` の
  「途中で止まった書き込みの後始末」。
  束縛と選択の墓標の保持は 4.4.4.1 に従う。
  期限切れ候補を含む古い主 DB に戻した場合も、既に通常応答を公開したジョブから期限切れエラーを追加で送らない。
- **承認待ちからの再開**: 5 章の共有判断を確認した現役の適格端末は `{"approval_fence":…}` を送る。
  `approval_fence` は現在の待ちを作った fence。省略なら `conflict`、不一致なら `lease_lost`、`restart` と同時指定は
  `bad_request`。先着の 1 台だけが新しいリースを得る。同じ待ちの処理中は他端末にリース残り時間つき `conflict`、
  持ち主と fence が一致する再送は現在のリースを返す（使った疑いのある nonce は取り直す）。再開リースの失効・release・
  所有端末の失効で同じ共有の待ちに戻る。待ちの作成元が失効しても、現役端末がログの新しい世代に追随して再開できる。
  アカウントや組の変更による既存の取り消しと締め切りは優先する。サーバは判断の値を受け取らない。
- **新しいリース**: どの経路も `fence += 1`、リース ID と nonce を新規発行、古い未使用 nonce を破棄する。
  B の ECDH 部分点も新しい claim に含める。旧リースの authorize は引き継がない。古い steps・complete・release は
  新しいリースを変更できない。
  `renew_lease` は活動中にだけ同じ ID・fence のまま最大 `min(now + 10 秒, deadline)` まで延ばす。
  `prepare_relays` など時間のかかる手順の前に必要なら renew する。`prepare_relays` の候補待ちはリースと締め切りの
  短い方の残りから 2 秒を引いて最大 8 秒。時間がなければ先に renew するか中断する。
- **outcome**: 認証・公開範囲は従来どおり。`approval: {fence, deadline}` は `awaiting_approval` と承認待ちからの
  再開リース中に必須。待ち中は `lease_expires_at` を省略し、再開中は `state: "open"` と `lease_expires_at`。
  終端は `approval` を省略。`completed` と `expired_with_response` は選ばれた応答の `response_event_id` と
  `response_fence`（実処理または期限切れ候補の作成 fence）を返す。旧完了行は fence を省略可。
  `expired_with_response` だけが `approval_deadline`（待ちで確定した有効期限、Unix 秒）を追加で返す。期間集計は
  この時刻を使う。期限後の claim／steps は
  期限処理と競合しても成立しない。期限処理前の outcome は `unavailable` と再照会の間隔を返し、待ちを見せない。
  期限切れ応答は同一イベントの再公開だけが可能で、grant・短時間許可・他ジョブの成功の根拠にはならない。Rust・TS は平たい構造を拡張し、
  項目間の条件を実装で守る。
- **移行**: 既存の行は予約なし・初回延長なしで読み、保存済みの期限・fence・確定結果を使う。既存の有効なリースは
  保存済みの期限で終え、新規発行と更新から短いリースにする。予約と初回延長の有無は追加の保存項目で区別する。
  `/v1/outbound` のジョブ（4.4.7）は別の経路で、既存の 30 秒のリース・`prepare_relays` の待ち上限・専用の宛先を保つ。
  `defer` と `restart` の対象は受信ジョブだけ。
- **結果はリースではなくジョブに属する**（`JobProgress`）:
  - `sign_user_event`: A の署名はジョブに一つ（サーバが持つのは ID と署名だけ、`UserSignature`）。確定したら以後のリースの
    `JobClaim.progress.user_signature` に入り、`user_commitment` は出さない（`JobClaim::check_consistent`: commitment と
    署名はちょうど一方）。新しい担当は**自分で照合してから**使う: 自分で復号した要求の `sign_event` のイベント（`pubkey` = A）
    から計算した ID が `event_id` と一致し、`sig` がその ID について A で検証できること（`rime_core` の検証、U1-f）。一致
    しなければ使わず、エラー応答にする（過去に A が署名した別の ID を差し込まれても採用しない）。許可しないならエラー応答。
  - `ecdh_partial`: ジョブの相手はジョブに一つ（`progress.ecdh_peer`）。新しい担当は同じ相手の部分点だけを新しく
    受け取れる（部分点は秘密ではない）。
- **nonce の消費は二段で確定する**（ここではジョブの署名の nonce。保存確認の nonce も同じ考え方で、条件は 4.1 の
  「保存確認の T1/T2」）。nonce の消去と結果の保存を一つの DB
  トランザクションにしてはいけない（署名の計算の後・コミットの前に止まるとロールバックで消去が取り消され、同じ nonce を
  もう一度取り出せる）。
  1. **消費**（トランザクション T1）: 条件「署名した端末鍵 = リースの持ち主、その端末の組が現役（失効していない）、リースが
     期限内、`fence` とラウンドが現在のもの、ジョブが閉じていない」で、nonce を読み出して**表から消し**、ラウンドに
     「消費済み・対象（署名するイベントの ID や確認用メッセージ）」を記録して**コミットする**。
  2. **署名**: コミットの後に、読み出した nonce で署名の持ち分を作り、集約・検証する（メモリの中だけ）。
  3. **確定**（トランザクション T2）: 同じ条件（ラウンド・`fence`・持ち主・失効）を**もう一度**確かめてから結果を保存する。
     条件が崩れていたら結果は捨てる（署名の持ち分は外に出していない）。
- **消費済みで結果のない nonce**: T1 の後、T2 の前に止まった（クラッシュ・DB の失敗・条件の崩れ）場合、その nonce は表に
  ないので二度と使えない。ジョブはそのラウンドを終わらせ（リースを終わらせる）、端末は `lease_lost` を受けて claim し直し、
  **新しい nonce** で始める。確定済みの結果（`progress`）は残る。
- 同じリースからの同じ手順の再送: 確定済みならその結果を返す（`sign_user_event` は `UserSignature`、`complete` は
  `JobCompleted`）。`complete` の応答を失った場合、**その完了を確定したリースの持ち主が同じ本文で**再送したときに限り、
  ジョブが閉じた後でも保存した `JobCompleted` を返す（判定の順: 完了したリースと本文が一致 → 保存結果、ジョブが閉じて
  いる → `job_closed`、それ以外 → fence の照合）。
- **バックアップからの復元**: nonce（署名用・保存確認用）は**バックアップやスナップショットに入れない別の表**に置く。復元した
  DB は nonce 表が空で始まり、途中のラウンドはすべて無効（リースは切れ、保存確認は新しいチャレンジから）。発行済みの
  nonce が復元で再び使えるようにはならない。失効と nonce の消費を復元で巻き戻さない試験を U3 に入れる。
  - **両 DB のコピー**: 止めて両 DB を写したものはサーバから見分けられず、復元の手順も通らない。そのため、サーバは起動のたびに、
    前回の止まり方によらず、未使用の nonce（署名用・保存確認用）を捨て、それを持つリースを終わらせる。受信ジョブは残り、端末が
    新しい nonce で受け取り直す（`docs/server-storage.md`）。
  - **実装（PR #13・#18）**: nonce 表は `local.db`（`secret_nonces`）。復元後の初回起動はセーフモードで、墓標の再適用と
    nonce の破棄、**復元 epoch** の切り替えを行い、`restore confirm` が終わるまで公開以外の API を `unavailable` にする。
    復元開始時に全リースのラウンドを無効にし、署名の nonce は `SignNonceBinding` でアカウント・組・用途・ジョブ・fence に結び付け、
    復元時に破棄する。ジョブの保存層と `/relay` も復元中は閉じる。
    `GET /v1/ready` もこの間は 503 を返す。
    復元でバックアップより後の操作結果を失った場合、同じ `op_id` の再送は新しい操作として処理され得る（消費済みの招待・
    未照合 intent・失効・認証リプレイの制約は残る。`docs/server-storage.md`）。

#### 4.4.4 再配信と公開（重要 2・3）

- **再配信**（U5、永続タイマー）: 通常ジョブは受付・release・リース切れ・所有端末の失効で適格端末に配る（端末ごと
  15 秒に 1 回まで）。受付・release・リース切れは、保存がコミットされた後に配送の処理を直ちに起こす。1 秒ごとの
  確認は、起こせなかった分（所有端末の失効を含む）と次の再送のために残す。1 回の上限（16 件）を超えた分は次の回で
  配る。処理の間に新しい合図が届いていればその直後、なければ次の 1 秒の確認になる。
  初回 defer では承認待ちを確定する同じ主 DB 更新に、当該ジョブの**一回分の、ほかの全適格端末への案内**を登録する。
  defer した端末は、今の push の中で自分で承認の案内を出す（5.3）。その端末にも送ると iPhone では通知が 1 件
  増えるだけなので送らない（t516）。既存の `PushMessage::Job` とジョブの Topic を使う。画面も SW も
  outcome と暗号化ログを参照して用途を判別する。
  **既知の制限**: ほかに適格端末が無く、defer した端末が案内を表示できなかった場合（OS が表示を拒む、SW が途中で止まる）、
  承認待ちを知らせるものは他に無い。利用者が Rime を開けばホームのバナーで分かる。承認待ち中と再開中は通常の再配送タイマーを動かさない。
  案内の宛先ごとの送信結果を記録し、一時エラーだけを同じ Topic で期限内に再試行する。送信前に期限・状態・購読版を
  再検証し、終端では残りを打ち切る。再 defer・再起動・応答喪失では案内の登録を増やさない。push サービスに渡った遅着は 5 章。
  例外は、承認待ちから再開したリースが終わらずに切れたとき（release・リース切れ・サーバの再起動）。このリースは、保存した
  判断を実行するときと、権限が狭められて聞き直すときに始まる。どちらも画面を閉じていると端末を起こすものが他に無いため、
  **そのリースの端末にだけ**案内を登録し直す。一つの待ち（fence）につき最大 5 回、期限まで。間隔は下の共通の規則による。
  聞き直しが確定すると待ちは新しい fence になり、回数を 0 から数え直す（15 秒の間隔は引き継ぐ）。同じ Topic なので前の案内を置き換える。失効では送らず、
  その端末が再開中の間も送らない。
  もう一つの例外は、承認待ちの claim が鍵の利用の上限（4.4.3 の ECDH、`rate_limited`）で断られたとき（t559）。リースが
  始まらないので、上の案内は出ない。**断った端末にだけ**案内を登録する。時刻は、復号一回分（claim と `ecdh_partial` の 2 回）の枠が
  空くとき以降で、上の案内と同じ 5 回に数える。要求は暗号化されていてサーバは種類を知らないので、
  どの要求も 2 回分で数える。サーバに分かるのは、有効な端末が今の fence で claim したことだけで、利用者が押したことではない。
  断った応答と、ジョブ・リース・fence・枠は変えない。端末は押した判断を最新のログで判断し直すので、間に入ったブロック・
  ログアウト・取り消し・範囲の縮小が勝つ。範囲が狭まったときと、判断した端末が失効したときは、利用者に聞き直す。
  iPhone では、再試行 1 回につき通知が 1 件増える（一つの待ちに最大 5 件）。
  **既知の制限**（t559）: 「許可」を押したまさにその時に通信かサーバが失敗するか、claim の前に iOS が Rime を止め、その後 Rime を
  開かないと、アプリには `approval_deadline` が返る。claim が届いていないか、サーバが記録できなかったので、端末を起こすものが無い。
  Rime を開くか、同じアカウントの別の要求の push が届けば、期限までは続きを行う。枠がすぐにまた埋まって 5 回とも断られた場合と、
  期限までに枠が空かない場合も同じ。
  L31: 外部 push サービスの受理後、送信済みの行を消す前に停止した場合は同じ案内の少なくとも一回の配送を認める。SW は
  ジョブごとの通知 tag で重複を見分ける。iPhone は同じ tag の通知を置き換えないので、2 件目が並ぶ（5.3）。
  二つの例外とも、同じ端末への先の案内の状態から、次の案内の時刻を同じ規則で決める（t559）。
  - **先の案内が残っていない**: この要求の案内を最後に送り終えた時刻（どの端末へでも。まだ無ければ待ちの始まり）から 15 秒以上後。
  - **先の案内が時刻を待っている**（一時エラーの再試行を含む）: そのまま残し、増やさず数えない。開いた画面は 5 秒ごとに
    試すので、これが無いと回数を使い切る。
  - **先の案内の時刻が来ている**: 送信中かもしれないので、今から 15 秒以上後の案内に置き換える。送信の終わりの処理は、成功でも
    再試行でも、自分が送った時刻の行だけを変えるので、新しい案内は残る。間隔は送信の終わりからは数えない。push サービスの
    応答が遅い（上限 10 秒）と、その分だけ短く届くことがある。
  - **新しい時刻が期限以降になる**: 登録せず数えず、先の案内を残す。期限の前の 15 秒では、送信中の案内の次は出ない。
  - **サーバの再起動**: 残っている案内は時刻も回数も変えない。時刻が過ぎていれば起動後すぐに送るので、送信中に止まった案内は
    15 秒を空けずにもう一度届くことがある（L31）。
- **公開**（担当: U5、未送信記録を読む公開器）: `complete` の確定と**同じトランザクション**で、B の署名済み応答、宛先
  Relay ごとの未送信記録、セッション更新を保存する。公開器は起動時、保存のコミット直後、1 秒ごとに未送信記録を読み、
  `RelayHub::publish` に**同じイベント**（同じ ID）を渡し、OK を受けた宛先の記録を消す。保持期限（締め切り + 10 分）
  までに届かなければ諦めて記録する。HTTP の成功を返した直後の再起動でも、応答は Relay に届く。
- 公開先は、要求が届いた Relay、セッションの Relay 一覧（4.4.6）、内蔵 Relay の和集合とする。同じイベントが外部 Relay で
  先に受け付けられた場合も、内蔵 Relay で応答を購読しているクライアントは内蔵 Relay から応答を受け取れる。
  後着の外部 Relay は重複排除により公開先に加わらない場合があるため、NIP-46 クライアントは bunker URI にあるすべての Relay で応答を購読する。

- **クライアントが待つ時間**（配布ソースで確認）:
  - `nostr-tools@2.26.1` の `BunkerSigner.sendRequest` は `params.timeout ?? DEFAULT_TIMEOUT`（30,000 ms）、
    `timeout: 0` なら無期限。`authTimeout`（既定 300,000 ms）は `auth_url` 受信後の別枠。`fromURI` の初期接続待ちも
    既定 300,000 ms。Rime は `auth_url` を送らず、通常要求は 30 秒の設定が適用される。
    [npm 配布ファイル（nip46.js）](https://cdn.jsdelivr.net/npm/nostr-tools@2.26.1/lib/esm/nip46.js)
  - `nostr-connect 0.45.3` の `NostrConnect::new` は `timeout: Duration` が必須。`send_request_with_pk` は送信後に
    その値で応答を待つ。クレートの既定はなく、配布の auth-url の例と Rime の `crates/rime-e2e/src/main.rs` は
    明示的に 120 秒を渡す。
    [crates.io 配布ソース（client.rs）](https://docs.rs/nostr-connect/0.45.3/src/nostr_connect/client.rs.html)
  - 300 秒は Rime が判断を受けて処理を確定する期限。クライアントには独自の待ち時間がある。先に時間切れになっても、
    締め切りまでに確定できた応答は Relay に公開し、確定済み outbox は既存の保持期限まで再送する。同一の kind 24133
    イベントの再配送では待ちを作り直さない。同じクライアント・要求 ID・中身を新しいイベントで再送した場合は
    4.4.4.1 の束縛に従う。ライブラリの再呼び出しで新しい要求 ID が振られた場合は別の要求になる。

##### 4.4.4.1 同じ要求 ID の応答を一つにする

- shared モードの受信ジョブでは、復号・イベント検証後、判断ログ・承認待ち・A の処理・応答より先に
  `steps bind_request { lease, request_key, request_digest }` を送る。通常 claim の作業用ジョブ ID は外側イベントごと、
  応答を選べる代表ジョブは論理要求ごとに一つ。復号できない要求、有効な ID を読めない要求、`id`・`method`・`params` の
  どれかが重複する要求は応答しない。**それ以外の、有効な ID を読める要求には必ず応答する**。`method` が文字列でない、`params` が
  無い・文字列の配列でないなど、処理できない形は `invalid_request` のエラーにする。このエラーは B で署名した応答と、
  拒否の `decision`・`job_history` の記録だけを作り、A の署名、承認の依頼、権限・secret・セッションの変更は起こさない。
  最上位の未知の項目は無視する。
- 端末は B/C の NIP-44 会話鍵から別用途の鍵を HKDF-Expand(SHA-256, info = UTF-8 `rime/nip46/response-binding/v1`,
  L = 32) で導出する。この鍵で HMAC-SHA256 を使い、`request_key = HMAC(key, 0x00 ‖ JCS([account_id,B,C,requestId]))`、
  `request_digest = HMAC(key, 0x01 ‖ JCS({id,method,params}))` を得る。JCS は RFC 8785 の UTF-8 表現。method は
  解釈前の要求の文字列を使い、params は文字列の全引数を使う。`method` か `params` の型が違う要求は、
  `request_digest = HMAC(key, 0x02 ‖ 復号した平文の UTF-8)` にする。数値の丸めや入れ子の重複キーで異なる内容が同じ値に
  ならないようにするためで、同じ平文なら端末によらず同じ値になる。鍵は端末の暗号処理の
  内部（Wasm、WebCrypto 鍵に依存しない）に保持し、境目へ返すのは小文字 hex のタグだけ。B/C が同じなら、端末・権限ログ世代・外側の署名・到着 Relay に
  依存しない。サーバには要求 ID・内容・会話鍵を渡さない。タグからは同じ要求が繰り返されたことを照合できる。
- writer はアカウント・B・C・`request_key` の組を一意にし、最初に束縛したジョブと digest を固定する。
  現役端末・有効なリース・fence の照合を行い、ジョブ自身を別キーに束縛し直す操作と、同じキーに異なる digest を
  送る操作は `conflict`。SW はこの衝突を診断し、同じ ID 向けの別の NIP-46 エラーを作らない。
  代表ジョブだけが defer、正規の complete、A の処理やセッションの効果を実行できる。再 claim でも同じ束縛を確認する。
  正常な束縛と返答は耐久記録する。同じ認証端末・同じリース参照と本文の再送には、閉じた追随ジョブでもその返答を
  返せるが、宛先や状態は変更しない。追随の期限切れで代表の予定や応答は変えない。
- 返答は `request_bound { owner_job_id, replay_event_id? }`。
  - 自分が代表 → 処理を継続する。`replay_event_id` は省略。
  - 同じ digest の別ジョブ、代表が進行中 → writer は今回の有効な到着 Relay を代表の宛先に加え、追随ジョブを閉じる。
    追随ジョブの期限や push は止まり、候補を署名・公開しない。代表の通常応答または期限切れ応答がすべての宛先に届く。
  - 代表が終端 → 保持中の選択済み応答があれば `replay_event_id` を返し、追随ジョブのリースは authorize と
    同じイベントの `republish` に限って使える。writer は代表・キー・digest・選択済みイベント ID と B/C を再照合して
    outbox に載せる。再公開できない場合は追随ジョブを閉じる。応答を記録できなかった場合や本体の保持切れにも
    新しい応答を作らない。
- 代表が期限切れ応答を選んだ場合、同 ID の再送は保存してある同じ期限切れイベントの再公開に限る。正常応答の再公開は
  SW が元の判断と最新の L17 を照合し、authorize が通った場合に限る。拒否・失効・照合不能で再公開できないときも
  新しいエラーへ差し替えない。outbox の再試行や別 Relay に同じ署名済みイベントが届いても、イベント ID は変わらない。
  新しい要求 ID は別の束縛を作る。短時間許可は 4.4.5.3、現役の接続を確認する `connect` は 4.4.7 で照合する。
- 代表の選出も、先に `local.db` の intent、続けて主 DB の束縛と適用済み印を記録し、4.4.3 の復元条件を使う。
  初回の束縛 intent を耐久記録する同じ取引で、そのアカウントを shared 専用とする（4.4.5.4）。主 DB の確定や
  権限ログへの追記を待たず、未照合の intent がある間も旧モードを拒否する。
  一致しない intent や失った代表行を新しい代表で埋めない。主 DB に確定していないと証明できる束縛は、記録した代表の
  まま確定し、その代表を応答なしで閉じる（4.4.3）。応答本体の保持が終わっても、B が同じ鍵で受付を続ける間は
  代表と選択済み状態を識別する墓標を維持する。新しい外側イベントの時刻で同じ要求 ID を送れるため、外側イベントの
  古さを理由に墓標を外さない。喪失や不一致の範囲が不明なら対象 B の応答経路を閉じ、代わりの代表を作らない。
- `retry(J)` の既存の引き継ぎ鎖は legacy 動作・legacy 記録の照合だけに残す。切替時に旧ジョブを排出する。shared
  モードの代表は defer や行動の前に最新ログを引き、保持中の legacy 決定を同 ID で調べる。同内容なら旧鎖の終端までを
  照合し、選択済みの応答を代表の唯一の応答として取り込んで再公開できる（B/C、L17、authorize を照合）。内容違い、
  閉鎖、照合不能なら新応答を作らず閉じる。保存期間を過ぎた legacy の履歴に、この版の墓標は遡って作られない。

#### 4.4.5 権限の同期と一回性（権限ログ）

オーナーの要件: 署名してよいかは端末（WebApp）が判断する。権限の許可は複数の端末の間で同期し、どの端末が先着しても
同じ判断と一回性になるようにする。サーバには権限の詳細を見せない。

- **権限ログ**（`rime_api::SyncRecord`、`/v1/sync/*`）: アカウントごとの追記だけのログ。各記録は端末が書き、
  - **中身**（サーバは読めない）: クライアントごとの権限（許可・取り消し、メソッドや kind の範囲）、処理済みの要求
    （`(クライアント, 要求 ID)`、中身のハッシュ、応答のイベント ID）、`logout`・`block`、bunker secret の消費、`connect` の承認。
  - **ヘッダ**（サーバが見る）: `seq`（1 から欠番なし）、前の記録のヘッダのハッシュ、書いた端末の鍵、時刻、鍵の世代
    （epoch）、**一意タグ**（一回だけ起きてよいことの鍵付きハッシュ。鍵は端末だけが持つので、サーバには何のタグか
    分からない）、暗号文の SHA-256、書いた端末の端末鍵による署名。
- **暗号**（U1-h、`rime-core` の sync）: 世代ごとの鍵（暗号化の鍵とタグの鍵）を最初の端末が作り、現役の各端末の端末鍵に
  封をして（端末鍵同士の ECDH、`SyncKeyWrap`）サーバに置く。新しい端末にはペアリングの封筒（4.5）で渡す。端末を失効させたら
  新しい世代を作り、残る端末に封をし直す（失効した端末は以後の記録を読めない）。記録の暗号化は NIP-44 v2 と同じ形
  （ChaCha20 + HMAC-SHA256）で、**JS/WASM（rime-core）の暗号だけ**を使う。iOS はロック中に WebCrypto の暗号化データを
  復号できないので、WebCrypto の非エクスポート鍵は使わない。受け取った権限は端末内の IndexedDB に**平文で**持つ（秘密を扱う
  オリジンの中、3 章）。
- **ロック中の iPhone（実機の結果待ち）**: ロック中に Service Worker が起き、IndexedDB を読み、鍵の封を開け、最新のログを
  取り寄せて検証し、リースの期限内に完了できるかは、それぞれ別の条件で、まだ実機で確かめていない（`apps/ios-probe`、
  `docs/ios-probe.md` の別作業）。この節の「ロック中でも読める」は**その実機試験の合格条件**として扱う。どこかで失敗したら
  （起きない・読めない・最新を取れない・時間が足りない）、端末は**古い権限で署名しない**: リースを `release` するか、通知で
  利用者に確認を求める（開いたアプリで最新にしてから判断する）。
- **追記の条件**（サーバが保証する一回性）: `POST /v1/sync/records` は、`seq` = 今の head + 1 かつ `prev_hash` = head の
  ハッシュで、記録の `epoch` が今の世代で、一意タグがどれもまだログにない（**どの世代の**タグとも重ならない）ときだけ追記する
  （一つの条件付き更新）。結果は `appended`・`behind`（誰かが先に追記した。取り直して判断し直す）・`tag_taken`（その一回性は
  もう使われた。その記録を読む）・`rotation_required`（次の世代が要る。下）。サーバはヘッダの署名を書いた
  端末の鍵で検証し、書いた端末がそのアカウントの現役の端末であることを確かめる。通常の追記は `PushMessage::Sync` を送信待ちに記録し、全端末への配信は U4 が担当する（通知の抑止は 4.4.5.1）。
- **世代交代**（重要 3）: 一回性のタグは世代のタグの鍵で作るので、世代が変わると同じ要求 ID でも別のタグになる。そこで:
  - サーバはアカウントの**メンバーの版**を持つ。**メンバー**は権限ログを読める端末で、現役のブラウザ端末と、**まだ復旧に使える
    キット**（`active`、または期限前の `revocation_pending`）。追加・失効・キットの猶予の終わりのたびに +1。版が変わったら、次の
    世代が公開されるまで**今の世代での追記を止める**（`rotation_required { member_version }`、HTTP 200 の応答。ステージ・公開は版の違いで 409 `conflict`）。
  - 現役の端末のどれかが次の世代を公開する。封はその版の**メンバーちょうど全部**（キットを含む。キットは push を受けないので、
    封はサーバに置かれ、キットの鍵で `GET /v1/sync/keys/self` から読む）。
  - **チェックポイント**（新しい世代の最初の記録）の中身は、その時点の完全な状態: クライアントごとの権限、`logout`・`block`、
    **未消費の** bunker secret（版 2 は、範囲と期限つきの一つだけ。4.4.7。消費は外す記録。secret が使えるかは集合で決まるので、消費済みのタグを持ち越す
    必要はない）、重複判定の期間（24 時間）内の要求ごとの照合情報（クライアント・要求 ID・中身のハッシュ・**今の担当の
    ジョブ**）。応答の ID と A の署名は `JobOutcome` に置く。その期間内の要求のタグを新しいタグの鍵で作り直したものは、
    **断片（`EpochPart.unique_tags`）にだけ**置く（チェックポイントのヘッダの `unique_tags` は空）。
  - **大きさの上限と照合**（重要 2）: チェックポイントと封は一つの要求に収まらないことがあるので、公開する端末が乱数で選ぶ
    **候補**（`candidate`）ごとに、先に段階的に置く（サーバは見せずに保留し、1 時間で捨てる）:
    - 断片: `POST /v1/sync/epochs/{epoch}/parts`（`EpochPart`、暗号文 32 KiB まで、タグ 128 個まで、全部で 4096 個まで）。
    - 封: `POST /v1/sync/epochs/{epoch}/wraps`（`EpochWraps`、一回に 48 個まで、封の中身 256 バイトまで）。
    - 上限は JSON にした要求の大きさで決めた: 最大の断片・最大の封の束が本文の上限（64 KiB）に収まることを
      `crates/rime-api/tests/epoch.rs` と `packages/api-types/test/epoch.test.ts` が確かめる。
    - **断片の正規の符号化**: `part_digest` = `rime/sync/v1/epoch-part` のタグ付きハッシュ（世代・メンバーの版・基にした head・
      候補・番号・総数・暗号文の文字列の SHA-256・タグの数・タグの列）。**暗号文もタグも含む**ので、同じ番号・同じ暗号文で
      タグだけ違う断片は別の断片で、同じ候補の同じ番号に違う断片が来たら `conflict`（同じ断片の再送は何もしない）。
      `parts_root` = 番号順の `part_digest` の列の根、`wraps_root` = 受け手の鍵の順に並べた `wrap_digest` の列の根。どれも
      `rime_api::sync` に関数があり、試験ベクトル `packages/api-types/vectors/epoch-digests.json` を Rust と TS が独立に
      計算して照合する。
    - **公開**（`POST /v1/sync/epochs`、`PublishEpoch`）は大きさが一定: 候補・断片の数と `parts_root`・封の数と
      `wraps_root`・基にした head・チェックポイントのヘッダ（`ciphertext_hash` = `parts_root`）。**書いた端末の署名は
      `parts_root` を通じて全断片の暗号文とタグを覆う**。サーバは一つのトランザクションで、版が今のもの・head がまだ基にした
      もの・候補の断片がちょうどその数で根が一致・候補の封がちょうどその版のメンバー全部で根が一致・ヘッダの
      `ciphertext_hash` が `parts_root`・持ち越したタグ（断片のタグの和）がどれとも重ならない、を確かめて切り替え、持ち越した
      タグを重複判定の索引に登録する。
    - **全部そろって公開されるまで追記は再開しない**。途中で止まったら、`EpochStaged` の `parts_missing` を見て足りないもの
      だけを同じ候補で送り直して公開する。並行した公開は一つだけが通る。
    - **候補の扱い（実装、PR #20、`crates/rime-server/src/store/sync/staging.rs`）**: 候補はアカウント・送信元の端末鍵・
      候補 ID で分ける（別の端末の同じ候補 ID とは混ざらない）。同じ端末が同時に持てるのは **4 候補**まで（超えると
      `rate_limited`）。寿命は候補の**初回受理から 1 時間**で、定期処理と新しい候補の受理時に削除する。追記や公開で head が
      進むと旧 head 向けの候補を削除し、復元でメンバーの版が進んだ候補も公開できない。後続の端末実装（U8・U9）は再起動後も元の候補 ID・基準
      head・署名済みヘッダ・断片・封を保持し、その候補の `parts_missing` から再開する（新しい候補を連続で作ると 1 時間の
      `rate_limited` にかかる）。`behind` の後は取り直して判断をやり直し、`rotation_required` の後は検証済み head と現在の
      メンバーの版でチェックポイントを作る。
    - 追記・公開はタグ索引・head・操作結果・`PushMessage::Sync` の送信待ち（`sync_push_outbox`）を同じ主 DB 取引で
      確定する。追記の `suppress_push: true` はその送信待ちだけを省く。未指定・false は通常配送。認証、署名ヘッダ、
      op_id と本文の冪等性、読み取りは同じ。送信待ちの配信・確認・回収は U4 の担当（それまで行は増え続ける）。
  - **読み取りと検証**（公開した端末の一時データを持たない端末が、読み取りの応答だけで確かめる）:
    - `GET /v1/sync/records/after/{seq}` の各項目は `SyncEntry`: 普通の記録（`record`。`ciphertext_hash` は `ciphertext` の
      SHA-256）か、**チェックポイント**（`checkpoint`。署名済みのヘッダと `CheckpointInfo`: 世代・メンバーの版・基にした head・
      確定した候補・断片の数・封の数・`wraps_root`）。
    - 断片は `GET /v1/sync/checkpoints/{seq}/parts/{index}`（番号順、`EpochPart` を公開時のまま返す）、封は
      `GET /v1/sync/checkpoints/{seq}/wraps`（`SyncKeyWraps`、全メンバーの分）で取る。
    - **取得前の件数の検査**: 断片と封を取りに行く前に、`rime_core::sync::check_checkpoint_info` が `CheckpointInfo` の件数を
      `1 ≤ part_count ≤ MAX_EPOCH_PARTS`・`1 ≤ wrap_count ≤ MAX_MEMBERS`（144。API の `MAX_EPOCH_WRAPS` = 1024 ではない）で確かめる。
      範囲外のチェックポイントは取得せず適用しない（`crates/rime-core/src/sync.rs:1679-1689`）。
    - 手順: (1) `rime_api::verify_checkpoint`（ヘッダの `seq` = base + 1・`prev_hash` = base のハッシュ・`epoch` が一致・
      `unique_tags` が空、断片がちょうど `part_count` 個で番号が 0 から順、各断片の世代・版・base・候補・総数が一致、
      `parts_root` が署名済みの `ciphertext_hash` と一致）→ (2) ヘッダの署名を作者の端末鍵で検証（U1-h）→ (3) 断片の暗号文を
      番号順につないで復号 → (4) 復号したチェックポイントの先頭にある**作者の `wraps_root`・メンバーの版・メンバーの鍵の一覧**
      （U1-h の形式。暗号文の中なので `parts_root` を通じて署名に覆われる）を、取った封から計算した `wraps_root` と
      `CheckpointInfo` と照らし、自分の封がその中にあることを確かめる → (5) 状態を適用する。どこかで合わなければ、その
      チェックポイントもそれ以後の記録も適用しない（4.4.5 の iPhone の規則と同じく、古い権限で署名しない）。
    - 試験: 共有ベクトル `packages/api-types/vectors/epoch-digests.json` の `read`（二つの断片のチェックポイントを含む読み取りの
      応答と、取った断片・封）を、Rust（`crates/rime-api/tests/epoch.rs`）と TS（`packages/api-types/test/epoch.test.ts`）が
      それぞれ独立に検証し、断片の欠落・順序の入れ替え・タグや暗号文の変更・範囲外の番号・別の候補の断片を拒否する。
  - 以後のタグは新しい鍵で作られ、作り直したタグと衝突するので、世代をまたいでも同じ要求は二度通らない。
  - 新しい端末・復旧した端末は、最新のチェックポイントとそれ以後の記録だけで状態を作れる（それより前の世代の鍵は要らない）。
    チェックポイントも書いた端末の署名と、断片のハッシュ・ハッシュの鎖で認証される。
  - **キットからの復旧**（重要 3）: キットは期限前の `revocation_pending` でもメンバーなので、猶予に入った後の世代の封も受け取って
    いる。キットだけで復旧した新しい端末は、キットの鍵で封を開けて最新のチェックポイントとそれ以後の記録を読み、取り消しや
    消費をそのまま引き継ぐ（4.7）。キットの失効が効いたら（期限）メンバーから外れ、次の世代からは読めない。
  - 試験: 端末を失効させた直後に、同じ要求を再送されても二度処理しないこと。再起動した新しい端末が、消費済みの secret を
    拒否すること。版が変わった後の古い世代での追記が拒否されること。**チェックポイントが一つの要求の上限を超えても世代を
    交代できること**、途中で止めて再開できること、全断片がそろうまで追記が止まっていること。**K1 が猶予に入った後の世代で
    許可を取り消し、K1 だけで復旧した端末がその取り消しを守ること**。
- **ジョブでの使い方**（どの端末が先着しても同じになる手順）:
  1. claim の応答の `sync_head` より手元のログが古ければ、`GET /v1/sync/records/after/{seq}` で取り寄せて手元の権限を
     最新にする（ヘッダの署名・ハッシュの鎖・暗号文のハッシュを確かめてから適用）。
  2. 要求を復号・解釈し、shared モードではまず応答の代表を束縛する（4.4.4.1）。代表が手元の権限で処理・確認を決める。
     `defer` では判断の記録や secret の消費を行わない。ページからの判断は再 claim 後の照合・ログの最新化・L17 を通す。
  3. **行動の前に**（A の署名・ECDH・応答の前に）、判断の記録を追記する: 一意タグ = `H_tag("req" ‖ クライアント ‖ 要求 ID)`、
     bunker secret を消費するなら `H_tag("secret" ‖ secret)` も。中身は判断・クライアント・要求 ID・要求の中身のハッシュ・
     **このジョブの ID**。判断の記録は「このジョブでこの要求をこう扱う」という一つの論理操作の開始で、その結果（A の署名、
     応答、セッションの変更）は**サーバのジョブの記録**（`JobOutcome`）に確定する。ログに応答の ID を書き足す必要はない。
     - `appended` → 4.4.5.2 の head 照合に進む。
     - `behind` → 取り寄せて 2 からやり直す（その間に権限が取り消されていれば、新しい判断になる）。
     - `tag_taken` → 衝突した記録を**復号して照合する**（重要 5）:
       - `req` のタグで衝突し、記録の**クライアント・要求 ID・要求の中身のハッシュがすべて一致** → 同じ要求。記録のジョブ J1 を
         `GET /v1/jobs/{J1}/outcome` で見て（重要 4）:
         - 記録済みの許可で行動する前に最新の権限ログを畳み込み、判断より後に logout・block・取り消しがあればエラー応答にし、
           後から広げられた権限はその要求には使わない。
         - J1 = このジョブ（同じジョブのリースが移った）→ 4.4.5.2 に従う。照合済みの A の署名は `progress` にある。
         - 以下の別ジョブへの引き継ぎと別のエラーを作る扱いは legacy モードに限る。shared モードは 4.4.4.1 を優先する。
         - J1 が `completed` → `steps republish`（J1 の応答）でこのジョブを閉じる。サーバは応答の B と宛先の C がこのジョブのものと
           一致するか確かめる。
         - J1 が `awaiting_approval`、または `open` でリースが生きている → 待つ（このジョブを `release`、締め切りまでに再配信を受けたら 1 から）。
         - J1 が `closed` → 「引き継ぎ」の記録（タグ `H_tag("retry" ‖ J1)`、中身に**前任 J1 と後任 = このジョブ**）を
           追記してから続ける。J1 に A の署名があれば（`outcome.user_signature`）、4.4.3 と同じ照合（自分で計算した ID と一致、
           A で検証）を通したうえでそれを使い、A で署名し直さない。
         - **引き継ぎの鎖をたどる**（重要 4）: `retry(J1)` が `tag_taken` なら、その記録を読み後任 J2 を得て、J2 について同じ判定を
           繰り返す（J2 が `completed` → J2 の応答を `republish`、`open`・`awaiting_approval` → 待つ、`closed` → `retry(J2)` を追記して後任になる）。
           A の署名は鎖の上のどのジョブのものでも（照合を通せば）使う。最初の判断の記録からでも、引き継ぎの記録からでも、同じ
           「今の担当」にたどり着く。サーバは閉じたジョブの `JobOutcome` を、重複判定の期間（24 時間）より長く（48 時間）残す。
           チェックポイントの照合情報で世代交代の後も今の担当をたどれる。応答の ID と A の署名は `JobOutcome` から取る。
       - 中身のハッシュが違う場合は legacy のエラー応答。shared モードでは 4.4.4.1 の束縛が先に衝突を止める。
       - `secret` のタグだけが衝突（別の要求 ID）→ その secret はもう使われた。**再公開しない**。`connect` をエラー応答で拒否する。
  4. **権限を広げる変更と狭める変更**（重要 6）: 権限ログの記録とセッションの行・応答は別々のトランザクションなので、
     確定の順序を次のように決める:
     - **狭める変更**（`logout`、`block`、権限の取り消し）は**記録した時点で効く**（未確定でも、どの端末もその記録を見たら許可を
       使わない）。`logout` は先に「logout（ジョブ J）」を記録し、それから ack を応答する（`session.end = logout`）。応答の前に
       止まっても、許可は既に使われない。クライアントが `logout` を再送すれば同じように答える。
     - **広げる変更**（`connect` の承認、権限の付与）は**仮の記録**で始め、確定するまで使わない: 「connect 仮（ジョブ J）」を記録 →
       `complete`（`session.begin`）→ サーバがセッションの行の世代を照合して `known` にし、ジョブを完了する（照合に失敗したら
       `conflict` で、何も公開しない）→ 「connect 確定（J）」を記録。仮の記録しかない許可は、`GET /v1/jobs/{J}/outcome` が
       `completed` かつ `session_applied` を返したときだけ確定として扱い、見た端末が確定の記録を書き足す。
       `closed`、`expired_with_response`、または `completed` で `session_applied = false` なら「connect 取り消し（J）」を
       書き足す。引き継ぎがある場合は検証済みのログの鎖から
       現在の担当を引き、その `JobOutcome` で元の仮記録を照合する。照合に使った head で追記し、競合したら鎖を読み直す。
     - **確定は仮の記録の位置で効く**（重要 1）: 権限の状態はログを `seq` の順に畳み込んで作るが、「connect 確定（J）」は
       末尾ではなく**元の仮の記録の位置**で効く。したがって仮の記録より後にある `logout`・`block`・取り消しは、確定がいつ
       書かれても常に勝つ（遅れて書かれた確定が、後から行った logout を上書きしない）。確定の記録が仮の記録より後の狭める変更を
       見落として書かれても、畳み込みの結果は同じ。
     - 試験: 仮の記録 → サーバの完了 → 別の端末の `logout` → 遅れた確定、の順でも、次の新しい署名の要求が拒否されること。
     - `nostrconnect://`（4.4.7）で候補の Relay が全部つながらなかったら、応答を公開せず、`known` にも確定の記録にもしない
       （「connect 取り消し」を書く）。
- **規則**: `connect` の済んでいないクライアントからの `sign_event`・`nip04_*`・`nip44_*` は既定で拒否（エラー応答）。同じ
  要求 ID で中身が違えば拒否。
- サーバが知ること: 誰（どの端末）がいつ何件書いたか、一意タグの重複、記録の大きさ。権限の中身・クライアント・要求 ID は
  知らない（クライアントの公開鍵は `KnownClients` のために別に知る、4.4.7）。
- 実装の段階で直す点（**Issue #7**）: 断片の候補分け（U3・U8・U9）、チェックポイントの前後をまたぐ遅れた確定でも logout が
  勝つこと（U1-h・U8。暗号化する状態に未解決の仮記録の位置を残すか、作るときに解決する）、配信済みの応答を後から再公開できる
  保存（U3・U5）。各実装の PR の受け入れ条件に含める。U3 は断片の候補分け（上）と応答本体の保存（PR #18、署名済み応答を最後の
  確定・再公開から 48 時間、`job_response` でイベント ID から取得）まで済み。仮の記録・後続の取消・遅れて確定した記録の
  適用順は U8（端末側の畳み込み）、再起動後の再開の確認は U8・U9、停止を含む復旧のリハーサルは U10 の担当。
- **復元後の隔離と回復**（PR #20、`docs/server-storage.md`）: `restore confirm` は ratchet と同じ head のログも、署名チェーン・
  公開部品・anchor・タグ索引まで照合する。照合できなければ副 DB に**隔離**を確定してから通常運用に戻り、隔離中のログの
  読み取り・ステージ・公開と対象アカウントのジョブのリース取得・署名を閉じる（`unavailable`）。追記は `rotation_required`
  を返す。端末は、サーバの復元が終わるまで隔離中のログについて旧い状態で判断しない。ratchet の最後の確定済み head までの
  履歴を含む同じストアのバックアップを戻し、停止した状態で `restore confirm`、続いて `rime-server restore sync ACCOUNT` を実行する。
  `restore confirm` はストアのセーフモードを解く操作で、ログの**隔離の解除とは別**。版 3 の本番受付は 5.8.1 の順序で再開する。
  `restore sync` は、対象アカウントの LogHead または Account の
  範囲に**未照合 intent がなく**、local 側の head と完全一致し、署名チェーン・断片・封・anchor・タグ索引がそろったときだけ隔離を
  解く（`store/sync/recovery.rs:22-73`）。権限ログだけを対象とする未照合 intent は、主 DB に確定していないと証明できれば
  サーバが取り下げる。復元の前のものは残す（`docs/server-storage.md`）。未照合 intent が残るあいだは完全な履歴を戻しても解けず、同じバックアップを戻し直しても
  変わらない。履歴がそろうバックアップがなければ回復できない。解除後、端末は引き上げられたメンバーの版で次の世代を公開する
  （復元した head の次の連番から。公開までは追記が `rotation_required`）。
- 受け入れ試験（U5・U8、U1-h）: 二台が同じ要求を同時に処理しても、A の署名・応答・bunker secret の消費がそれぞれ一回に
  なること。**三つの停止点**: 判断を記録した直後に勝者が止まり、同じジョブを別の端末が引き継ぐ。`complete` を確定した直後に
  止まる（別のジョブは同じイベントだけを `republish`）。A の署名だけ確定して代表ジョブが期限切れになる
  （shared モードでは同 ID の別ジョブが A で署名しない。legacy の引き継ぎは旧の規則に従う）。
  初回接続で別の要求 ID の secret だけが衝突したとき再公開しないこと。現役の接続の確認は 4.4.7 に従う。
  別のクライアント宛ての応答の `republish` をサーバが拒否すること。
  `logout` の ack の前に止まっても許可が使われないこと。仮の `connect` が確定前に使われないこと。一台で権限を取り消した直後に
  別の端末が受けた要求が、取り消し後の権限で判断されること。ロック中の iPhone の Service Worker が権限を読めて、新しい記録を
  復号できること（実機の結果待ち。失敗したら古い権限で署名せず `release` か確認へ）。失効した端末が新しい世代の記録を読めないこと。ヘッダや暗号文を
  改ざんした記録を端末が拒否すること。

##### 4.4.5.1 共有の承認待ち・権限・履歴の記録

- 形式は P6 の E2EE レコードの平文 JSON を拡張する。`wire.ts` の `v: 2` は下表の新しい種類と権限形式を使う。
  新しい読み手は旧 `v: 1`（省略も v1）と v2 を読む。未知の版・種類・必要な権限の表現を検出したら
  `update_required` で止め、head を進めず署名・追記・世代交代を行わない。チェックポイントの平文 `version: 3` は
  旧 1・2 を読めるようにし、検証されていない新しい情報を既定値で補って処理しない。公開ヘッダ、暗号方式、P6 の
  条件付き追記・世代交代の外側の型は従来どおり。新規の書き手を有効にする前にサーバと SW・ページを更新する。
- クライアントポリシー切替後の平文 v3 とチェックポイント v4 の拡張は 5.8。下記の v2 は旧版として読み続ける。
- 以下は JSON のプロパティ名。鍵・ID・ダイジェストは小文字の 32 バイト hex（`requestId` は要求の文字列）、
  fence・seq・時刻は非負整数、時刻は Unix 秒。版に合わない形は拒否する。余分な暗号化の平文・暗号文本体、端末秘密、
  NIP-46 secret、nonce は新しい表示・履歴レコードに入れない。`decision.consumeSecret` は従来の検証に加え、範囲のある
  secret なら 4.4.7 の範囲の検査を通す。

| v2 の種類                                 | 必須項目と意味                                                                                                                                                                                                                 | タグと確定条件                                                                                                                                                                                                              |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `approval_pending`                        | `jobId, approvalFence, client, requestId, requestHash, display, displayHash, expiryResponseEventId, validUntilMax`。最初の SW が要求を検証してから書く。時刻は未確定時の回収用上限で、表示期限は outcome                       | `H_tag("approval-pending" ‖ jobId ‖ u64be(approvalFence))`。ログだけでは未確定で、outcome が同じ fence の待ちまたは処理中なら有効                                                                                           |
| `approval_choice`                         | job・待ち fence・要求の識別値・`displayHash`・pending の元 seq と author、`action: once\|always\|deny`。接続時だけ `template: minimal\|basic\|broad` を承認と一緒に指定。他人の暗号の always には `peerWarningAccepted: true`  | `H_tag("approval-choice" ‖ jobId ‖ u64be(approvalFence))`。同じ待ちで最初の正当な一件だけ。署名した author と位置は既存ヘッダから読む。現在の待ちと pending に一致しなければ使わない                                        |
| `job_history`                             | `jobId, executionFence, responseEventId, jobDeadline, client, display, mode, result`。mode は `automatic\|manual\|replay`、result は `ok\|denied\|error`。端末と時刻は署名済みヘッダの author・created_at                      | `H_tag("job-history" ‖ jobId ‖ u64be(executionFence) ‖ responseEventId)`。処理 SW が応答 ID を計算した時点で complete/republish の**前**に候補を追記し、outcome の応答 fence と応答 ID の両方が一致した候補だけアプリに出す |
| `issue_secret`                            | `secret, permissionsV2, expiresAt`。利用者が URI を作る前に選んだ範囲を展開して保存する（4.4.7）。`expiresAt` は記録の時刻 + 600 秒まで。`permissionsV2` と `expiresAt` は両方そろうか、両方無いか（無い形は API 版 1 の記録） | `H_tag("issue" ‖ secret)`。畳み込みは、それまでの未使用の secret をすべて外して、この一つにする                                                                                                                             |
| `cancel_secret`                           | `secret`。利用者が URI を取り消した                                                                                                                                                                                            | 消費と同じ `H_tag("secret" ‖ secret)`。取り消しと使用は、どちらか一方だけがログに入る                                                                                                                                       |
| `decision`、`approve_session`、`restrict` | 既存の識別値と効果の規則に、下記の `permissionsV2` または `revoke_scope` を追加する                                                                                                                                            | 既存の一意タグを変えない。grant と接続は仮として記録し、grant は対応する完了した履歴候補が `ok` のときだけ確定する。connect は完了と `session_applied` の条件も必要                                                         |

- `display` は `appName`（検証済み登録名、無ければクライアント鍵の表示用短縮）、`method`、署名なら `eventKind` と
  確認用の要約、暗号なら `peer` と self/other、接続なら `requestedPermissions` の表示用文字列。制御文字の除去と
  表示長の制限を行う。上限は canonical JSON UTF-8 4 KiB。確認で内容を判断できる要約を作れなければ確認を出さず
  エラー応答する。`displayHash` は RFC 8785 の canonical JSON を SHA-256 でハッシュしたもの。端末の言語や kind の
  翻訳はハッシュに入れず、表示対象の値と順序を固定する。平文 v2 の未検証名は確認で別に表示し、通知に転記しない。v3 の通知は 5.3 に従う。
- `validUntilMax` は初回 defer 前の claim の締め切り + 3600 秒、再 defer では延長済みの締め切り。回収に使う上限で、
  現在の待ちの確認や利用者の入力を受け付ける期限には outcome を使う。版 3 の接続の束縛は 5.8 に従う。
- `permissionsV2 = { signKinds: number[], legacyKindRanges?: { from, to }[], crypto: { method, peer }[], decryptAll?: true }`。
  kind と method+peer は重複なし、順序は数値／辞書順。署名 kind の単発の「今後自動」は 1 個だけ加算。暗号は
  5.1 の 4 メソッドと相手の鍵を 1 組だけ加算（自分も A の鍵を入れるので A の移管後は自動とならない）。
  `revoke_scope` は `scope: { signKind } | { method, peer } | { decryptAll: true }` で同じ 1 項目を取り消す。旧 v1 の
  `sign_event` と範囲の組み合わせは `legacyKindRanges` に保存し、毎回確認の kind を上書きしない。
  1 kind の取り消しは必要に応じて旧範囲を分割する。旧 v1 の相手を区別しない暗号許可は v2 に繰り越さず再確認する。
  最小・基本・広めは UI のプリセットで、ログは展開した権限を保存する。
- `decryptAll`（t508）は「DM の読み取り」の許可で、相手によらず `nip44_decrypt`・`nip04_decrypt` だけを自動にする（5.1）。
  `true` か、無いかの二つ。書けるのは設定からの `approve_session` の `reauthorize`（承認し直しで残す場合を含む）だけで、
  取り消しは `restrict` の `revoke_scope` の `scope: { decryptAll: true }`。`issue_secret`、`connect` の `decision`、単発の
  「今後自動」、`approval_choice` にあれば不正な記録とする。この値を持つ記録とチェックポイントは、署名済みのヘッダの
  `rules_id` が t508 の項目以後のときだけ読む。それより前の規則の下では、前と同じく不正のまま。
  付ける記録には、相手を決めた復号（`nip44_decrypt`・`nip04_decrypt`）の許可を入れない。この許可に含まれるので、まとめて
  外す。相手を決めた暗号化の許可は残す。仮の記録の上限は 4 KiB で、許可が多くて収まらない承認し直しは、何も書かずに止め、
  理由と、いらない個別の許可を取り消すことを画面に書く。黙って落とす許可は無い。
- 二端末で同時に追記したら、敗者は `behind` または `tag_taken` を受け、最新ログと一致する record を検証する。
  `approval_choice` は供給された利用者の判断で、既存の `decision` と独立。リース取得後に最新の狭める変更、
  復号結果、表示の一致を再確認してから `decision` を追記する。ジョブが閉鎖されたり新しい待ちに変わった後に届いた
  旧 fence の判断を使わない。判断を書いた端末の失効時は 4.4.5.2 に従う。判断だけで権限の付与・
  ログアウト・secret の消費を行わない。
- pending・choice・approval_once・history 候補と、権限の変更を伴わない決定は `suppress_push: true`。承認待ちの案内は 4.4.4 の
  job push 一回分に集約する。権限の設定変更・取り消し、connect の確定、世代公開の同期案内は従来どおり。
  執筆中のリースを失った SW が候補を追記しても、待ち／応答の fence の一致で投影を防ぐ。history 候補を追記できない
  ときは応答を確定せず再試行する。期限内にログの狭める変更で成功候補をエラー候補へ差し替える場合は新しい応答 ID の
  候補を追記し、選ばれなかった候補を表示しない。complete 直後に SW が停止しても、他端末は履歴候補と outcome から結果を復元できる。
- **履歴と世代交代**。期限切れ候補の応答 ID は `approval_pending.expiryResponseEventId` に含め、`expired_with_response`
  の応答 ID・fence と一致したとき「期限切れ」として表示する。通常の候補は `completed` と ID・fence が一致したものだけ。
  履歴の時間は端末の履歴候補の時刻、期限切れは outcome の `approval_deadline`。待ちを観測したことのない端末も同じ時刻を使う。未照合の候補を checkpoint v3 の公開前に
  `outcome` で再確認する。
  - 完了・期限切れ応答一致 → 応答 ID、fence、状態、`session_applied` と候補の author・元 seq を持つ照合済み要約へ。
    完了後に SW が止まっても、世代交代する端末が照合できる。有効な仮 grant は、成功の一致と L17 を確認し、
    許可の元 seq に確定する。確定した許可と元 seq は履歴表示の上限を理由に捨てない。
  - 稼働中 → pending・choice・対応候補と各元位置を追認用に持ち越す。閉鎖、または受信の候補と選ばれた ID・fence の
    不一致 → その候補を破棄し、成立しない仮 grant は取り消す。outbound の不一致は下記の照合規則に従う。
  - outcome を照会できないジョブは、仮 grant・候補・対応する待ちと選択を、元 seq・author・fence などの照合情報と
    ともに未確定のまま持ち越し、新世代を公開できる。保持期間内の `not_found`、通信障害、終端 intent の食い違い
    （`check_job_journal`）を含む `unavailable` もこの扱いとする。受信にも適用する。受信も同じ outcome で確定を
    照合し、未確定の証拠は grant や短時間許可として使えないため、照会失敗で世代の公開を止める必要はない。
    次の照合で改めて結果を読み、待ち・選択・短時間許可を使う場合も現行の outcome と各期限を検査する。実装 PR では
    `reconcileForCheckpoint`（`reconcile.ts`）が照会失敗を `rotate.ts` に伝えて世代の作成を止める挙動を改め、
    ジョブ単位で未照合を記録し、閉鎖・保持期間後の不在と区別する。ログ・checkpoint 自体の検証と公開時の head の照合は維持する。
    公開できるのは保持すべき証拠が checkpoint の容量に収まる場合。収まらなければ既存の容量エラーを返す。
  - 候補の確定可能な最終期限（`jobDeadline`、待ち候補は `validUntilMax`）+ 48 時間を過ぎて `outcome` が存在しない場合は照合不能とする。新しい端末は照合済み
    checkpoint の要約、既存端末は自ら照合した保存値までを保証する。証拠のない履歴は表示せず、証拠のない仮 grant は
    有効にしない。期限を過ぎても、通信障害などで outcome が存在しないと確認できないときは未確定のまま再照会する。
- **版 2 の outbound（L68）**。既存の `decision` と `job_history` を使う。仮承認の `decision` には暗号化平文の
  `outbound: { executionFence, jobDeadline }` を追加する。v2 では `allow` / `connect` の場合に限り、
  `requestId = jobId`、`permissionsV2`、予約応答の正の fence と締め切りを持つ。受信の承認元や secret 消費を持たない。
  既存のログの版・タグと checkpoint v3 の外側の形式を使い、持ち越す仮承認はこの平文と元 seq を保持する。この項目を
  持たない旧 decision は従来の規則で読み、要求 ID の形から outbound と推定しない。
  - 5.8 の新しい型に平文の版を割り当てる原則の例外とする。L68 の要件は I6 の shared 既定化より前に必要。
    API 3 の有効化は 5.8 の後続段階。shared の本番配備はなく、オーナーの iPhone では quick tunnel と試験用アカウントで
    shared ビルドを使っている。
    旧 v2 の SW・ページがこの項目を読むと、未知の項目を検証できず `verification` で head を進めずに停止する。対応版へ
    更新して同じログを読み直すと復帰する。実装は同じ Web PR に読み手と書き手を含め、書き手と版 2 の接続導線は
    どのビルドでも有効（t502。公開の配備がまだ無いので、読み手だけを先に配る段階は置かない）。
    休止していた旧クライアントが後から戻った場合も、更新されるまでは検証で止まる。
  - v3 の `decision` と checkpoint v4 でも同じ項目と照合規則を使い、v3 の接続の束縛も検証する（5.8）。API 3 の段階で
    `rotate.ts` の API 版 3 の経路にも `reconcileForCheckpoint` を適用し、新たな v3 の記録と持ち越した v2 の両方を照合する。
  - 世代を作る端末は履歴候補に加え、この仮承認も照会対象にする。候補を書く前に接続元が停止した場合も照会できる。
    ジョブごとに一度の outcome で両方を照合する。候補は仮承認と同じジョブ・C・fence・締め切りの `mode: manual`、
    `result: ok`、`display.method: connect`。完了時の応答 ID と fence が候補に一致し、`session_applied: true` の
    場合に接続成功の履歴へ移す。権限はさらに L17 と元 seq の規則を満たす場合にだけ確定する。接続元が完了後に失効しても、
    検証済みの記録と outcome は引き継ぐ。後発の logout・block・取り消しは効いたままとする。
  - `open` は仮承認と候補を未確定のまま持ち越し、新世代を公開できる。接続元の停止後は期限で `closed` に着地する。
    同じジョブの正当な `closed`（release または期限切れ）を確認したら仮承認を取り消す。照合済みの証拠がなく、
    `jobDeadline + 48 時間` を過ぎて認証済み API が `not_found` を返したときも、有効にせず整理する。通信障害・
    `unavailable`・保持期間内の `not_found` や、追随後も ID・fence・C・期限が一致しない、または
    `session_applied` が偽の完了応答は未照合のまま扱い、次に読み直す。既に照合した許可と元 seq は引き継ぐ。
  - **同じ世代での再照合**。ページ起動後、前面復帰（`visibilitychange` / `pageshow`）、表示中の既存の 30 秒 tick による
    同期で、ログの追随と head の検証が済んだ後に持ち越した outbound をジョブ単位で照会する。メンバー版が同じときも
    行い、次の世代の作成や同じ C の要求を待たない。一回の同期では同一ジョブにつき一度照会し、照合済みの結果を
    その head で既存の `confirm` / `cancel` として条件付きで追記する。成功は L17 に従い元 seq で権限に反映する。
    候補は同じ照合結果で履歴の要約に移すか、不成立として投影から外す。追記の競合では最新の head に追随し、次の同期で
    再照合する。世代公開前の照合も同じ判断を使う。
- **履歴の画面での照合（t518）**。照合済みの要約は世代を作るときにだけできるので、端末の追加や失効が無いあいだは、
  新しい要求は候補のまま残る。履歴の画面は、ログの候補と待ちのうち直近 24 時間のものを、上と同じ `outcome` の
  規則で照合して出す。読むだけで、ログ・端末の保存・サーバのどれにも書かない。一度に尋ねるのは、待っているかもしれない
  要求を先に、あとは新しい順に 50 件（同時に 6 件、全体で 10 秒まで）で、続きは利用者が選んだときに読む。答えを
  得られなかった要求は、件数だけを出す。承認待ちと残り時間は、サーバが待ちを確かめたものだけを出す。
- 履歴の初期値は checkpoint に収まる直近 24 時間の照合済み要約。容量が足りない場合は最古の履歴要約を外し、
  現役の承認待ち、権限、重複判定を優先する。既存端末の保存済みの全履歴は消さず、保有する世代鍵で検証できる過去ログ
  はページ単位で取り込める。新規・復旧端末には最古の日時を示し、長期履歴を全端末へ戻す機能は後続課題とする。

##### 4.4.5.2 L17 の基準位置と副作用の確定点

- `approval_pending.originSeq` はレコードが最初に確定した署名ヘッダの seq。フォームが表示された端末の時計や、
  choice の seq で置き換えない。choice は pending の元 seq・author・待ち fence に結び付け、choice 自体の元 seq と
  author も保存する。共有承認を採用した v2 の `decision` には `approvalSource: { jobId, approvalFence, pendingSeq,
  pendingAuthor, choiceSeq, choiceAuthor }` を記録する。旧 decision と自動判断は自身の元 seq が基準。短時間の許可を
  使った decision は元の pending の基準を引き継ぐ。すべての位置・author・各クライアントの最後の狭める seq は
  チェックポイント v3 と引き継ぎの鎖を通して変えない。基準位置が欠ける場合は再利用しない。
- 即時の block、logout、権限取り消し（個別 scope の取り消しを含む）をクライアント単位の狭める変更として扱う。
  基準より新しい狭める seq が一つでもあれば、後から権限が広がっていても古い許可は使わない。
  `decision` **の前**なら古いフォームを捨て、現ポリシーが拒否なら拒否、現ポリシーで確認できるなら新しい fence の
  pending を記録して再 defer する。新しい choice と競合したら最新 head を検証する。
  `decision` **の確定後**は `req` のタグを書き換えず、再確認・以前の成功の再公開を行わない。実行中のジョブには
  `permission_changed` の暗号化エラーだけを返す。元から拒否ならその拒否を維持する。同じジョブが既に完了しているなら
  結果を変更しない。同じ ID の別ジョブには 4.4.4.1 に従い再公開の抑止だけを行い、別のエラーを作らない。
  再承認が必要な操作は新要求 ID で開始する。
  共有判断を書いた端末の失効を履行前に発見した場合も、この decision 確定前／確定後の規則に従う。
- `steps authorize { lease, sync_head: { seq, hash }, member_version, valid_before? }`。署名・ECDH・仮 Relay 購読・
  complete・republish より先に、SW が検証済みの head と発行済みのログ世代のメンバー版をリースに結び付ける。
  共有判断を使う SW はその版で検証したメンバー一覧（署名済み checkpoint のメンバー、初回は認証済み初期世代の情報）で
  choice author が現役と確認する。サーバに author を追加で送らない。`valid_before` は短時間許可の排他的な上限
  （4.4.5.3）で、それ以外は省略。サーバは条件が揃えば `authorized`、不一致なら `conflict` を返す。
- 主 DB の正確な head、メンバーの現在版と発行済み同期世代の版の一致、現役の実行端末と組を、authorize と各副作用の
  条件付き更新の直前に同じ writer で再照合する。メンバーの失効墓標を `local.db` に確定する際に、主 DB との未照合の
  メンバー変更として同時に記録し、まだ主 DB のカウンタが進んでいない間も影響アカウントの効果を止める。
  版が進み世代公開が追い付くまで、head が変わらなくても古い許可で確定しない。SW は新世代・現在のメンバーと
  choice author を照合し直す。元の author が失効していれば decision の確定前は再確認、確定後は現在のログで拒否する。
- A の ECDH 部分点を出す更新、仮 Relay 購読の予約、republish の outbox、complete の応答・セッション確定が確定点。
  署名では T1 と T2 の両方で上記条件および `valid_before` を確認する。head・メンバー・時刻のどれかが変わり T2 が
  不成立なら結果は出さず、nonce を再使用しない。新しいリースと再照合で続ける。履歴候補等の追記でも head は進むので
  authorize を更新する。既に確定した応答は同じイベントを再送し、新たな再公開は改めて照合する。
  期限切れで代表が事前に預けた暗号化エラーを選ぶ処理は新しい許可を使わず、B・アカウントの有効性と 4.4.3 の条件を確認する。
- **ログが進んだときのやり直し**: 別の記録が先に入ったら、要求を手放さず、新しい head から判断し直す（配送の間隔の
  15 秒を待つと、多くのアプリが先に諦める）。上限は一つの段につき 8 回、リースの期限まで。古い head の判断は使わない。
  - decision の追記が `behind` か `tag_taken` なら、判断の全体を最新のログからやり直す。pending と `approval_once` の追記で
    やり直すのは `behind` だけ。
  - 署名・ECDH・仮 Relay 購読・complete が `conflict` で、head が進んでいたら、まず最新のログで判断する。ここではサーバに
    何も書かない。結果が同じときだけ authorize し直し、**同じバイト列**を送り直す（一つの claim で、一つの nonce に
    署名持ち分は一つ）。
  - **ログを読むのは、読まなければ分からないときだけ（t555）。** 自動の応答一つでは、SW は claim から complete までに、
    束縛の後、decision を追記した後、`job_history` を追記した後の 3 回だけログを読む。押した選択を実行するとき、承認の後の
    再開、応答の再公開、接続の確定では、これより多く読む。追記の後に読んだログは、自分の記録がその位置に入ったことの確認と、
    次の判断の両方に使い、その次の authorize と署名の直前には読み直さない。追記を送る直前の読み直しは、ジョブのログへの
    すべての追記（承認待ち・短い許可・選択・接続の確定と取り消しも）でしない。ページのログと、ジョブを持たない処理は、
    これまでどおり追記の前にも読む。読まない間に進んだログは、次の二つが止める。
    - サーバ: 追記の `behind`・`rotation_required` と、authorize・副作用の `conflict`。世代が替わっていて
      `rotation_required` になったときも、読み直してログが進んでいれば `behind` と同じに扱う。
    - 端末: 引き継いだログを使う前（追記、authorize）と、署名・ECDH・仮 Relay 購読・complete を送る直前に、その head が、
      この端末に保存した検証済みの行の head と同じで、この SW がまだ書き手で、端末の失効の印が無いことを、IndexedDB だけで
      確かめる（`holds`。通信はしない）。ページや別の SW が新しいログを検証して保存していれば、サーバが古い head を受け付けても
      送らない。確かめられないときも同じ。
    - どちらで止まっても、次の判断は必ず読み直したログでする。サーバが、この端末のどれも見たことのない記録を隠すことは、
      これでは防げない（ログを読み直しても、隠された記録は見えない）。
    - 接続中のセッションの確認（secret なしの `connect`）では、authorize の前に必ず読み直す。`activeSession` は、セッションの
      世代が変わっていると、サーバが head を照合する前にこの配達をやめるため、引き継いだログでは、もうログにある遮断や
      ログアウトの拒否を次の配達まで返せない。
    - 期限・時刻の規則・端末ごとの署名の上限は、ログを読み直さないときも、判断のたびに今の時刻で確かめる。
  - **一回の処理が一つのリースで authorize する結果は一つだけ**（同じリースに乗り合わせた別の SW の処理は、次の項が扱う）。前の結果のために送った要求は、通信の失敗や再送の後でも、遅れてサーバに
    届きうる。サーバは authorize の行が今の head を指すかだけを見るので、同じリースで拒否を authorize すると、遅れて届いた
    許可の副作用まで通る。そのため、どの段でも結果が変わったら authorize せず、先に claim の restart でリースを替え、新しい
    fence と nonce の下で判断から始める。遅れた要求は `lease_lost` になる。
  - **拒否のリース。** 同じ端末の二つの SW（iOS では保存先のプロセスが二つになり、Web Locks が互いに効かないことがある）は、
    どちらも今の head で許可と判断している間、一つのリースに乗ってよい。**拒否は、他の SW の許可が残りうるリースでは
    authorize しない。** これは IndexedDB の fence の行が見えるかどうかに依らない。
    - 許可どうしが無害な理由: 一つの要求の decision はログに一つで、許可の根拠（`approvalSource`・`onceSource`・接続の範囲）は
      その記録にある。サーバは副作用のたびに authorize の head が今の head であることを確かめ、A の署名と ECDH の相手はジョブに
      一つ、応答は一つの nonce で一つだけ確定する。
    - 許可の decision を後から拒否に変えるとき（block・logout・取り消し・許可の期限・時刻の規則・切れた接続）は、この処理が
      restart で作り、しかも**今の head で作られた**リースを使う。restart の後にログへ入った記録は、この処理自身がこの要求に
      ついて書いた `job_history` だけを除き、どれでも restart をやり直す理由になる。
    - 短時間の許可の期限（`approval_expired`）は head を動かさず、その拒否の authorize には `valid_before` が付かない（4.4.5.3）。
      そこで、期限切れと判断した**後に** restart したリースだけを使う。端末の時計が進んでいて期限より早く断ったときは、その後に
      乗り合わせた許可が、リースの残り（長くて 10 秒）の間だけ期限を過ぎて届きうる。
    - 時刻の規則と切れた接続も head を動かさないことがあるが、期限切れのような取り直しはしない。サーバの authorize は、もともと
      これらを見ない。乗り合わせた許可は、拒否がなくても同じ head で通るものである。例外は、短時間の許可で進む要求をこの二つで
      断るときで、`valid_before` が外れるため、上と同じ長くて 10 秒の間は許可が期限を過ぎて届きうる。
    - ログは今も許可していて、この処理だけの都合（端末ごとの署名の上限、復号の失敗などのエラー）で断るときは、restart で作った
      リースであればよい。乗り合わせた許可はログの上でまだ有効だからである。短時間の許可で進む要求なら、この拒否にも同じ
      `valid_before` を付ける。head が動くたびに判断し直し、ログが拒否に変わればすぐ上の規則に移る。断るために restart
      したか、拒否を authorize した処理は、その後にログが許すようになっても許可には戻らない。
    - この守りは断る側の SW にある。更新の前後で新旧の SW が重なる間、乗り合わせたリースで古い版の SW が断る場合は守られない。
    - ログの decision が最初から拒否なら restart は要らない。サーバは一つの要求のタグを一度しか受け付けず、SW は自分の許可が
      ログに入ったのを確かめるまで副作用を送らない。遅れて許可を記録しようとした SW は、拒否を読んで従う。サーバは暗号化された
      decision を読めないので、後半は端末側の順序が守る。
    - すべての要求で restart すると、自動の復号は ECDH の枠（1 分 120 回）を 1 件に 3 回使い、上限が 1 分 60 件から 40 件に下がる。
      そのため restart は拒否に限る。
  - T2 の不成立でリースが終わったときも、新しい claim で判断からやり直す。claim は一回の処理で 4 回まで（最初の claim、
    残っていたリースの取り替え、拒否のリース、もう一度の試行）。使い切ったら拒否も送らず、それ以上の副作用も最終の応答も
    出さずにリースを返す。それまでに出した署名持ち分や ECDH の部分点は、サーバに残っていることがある。
    アプリへの応答は、サーバの次の配送（前回から 15 秒以上後）での処理まで遅れる。次の配送があるのは要求の期限までで、
    承認待ちから再開したリースでは、一つの待ちにつき最大 5 回（4.4.4）。無ければ、応答は返らずに期限切れになる。
    処理待ちの要求で、失った claim がどれも、T2 の間にログへ入った新しい記録のためで、拒否を決めてもいなければ、処理は理由
    （`overtaken`）を付けて終わり、push が次の配送を待たずにもう一度だけ処理する（5.3、t567）。承認待ちから再開した処理では、
    これをしない。リースを返したときにサーバが出す案内の push（4.4.4）で、続きを処理する。
  - 同じ端末の要求は、一つの SW の中でアカウントごとに順に処理し、互いの head を動かさない。順番は再試行を減らすだけで、
    安全はログとサーバの照合が守る。応答までに 5 秒を超えた要求は、次に順番を譲る。別の SW・画面・端末との競合は上のやり直しで解く。
  - **つながっているアプリは、交代で処理する（`worker/turns.ts`、t570）。** 多くを頼むアプリが、別のアプリの自動の署名を
    待たせないため。アプリごとに一つの列があり、最も長く待っている列の、最も古い要求を次に処理する。処理が終わった列は最後に回り、
    新しく待ち始めた列も最後に付く。
    - 列の名前は push の `lane` で、サーバが付ける。名前は順番を決めるだけで、接続や権限の証拠にはしない。push ごとに違う名前が
      来ても、先に待っている列は後ろへ下がらない。名前が無い push（古いサーバ）と読めない名前の push は、一つの列で待つ。
      名前を知らない古い SW は、今までどおり届いた順に処理する。
    - つながっていない送り手は、全員で一つの列を分け合う。
    - 利用者がこの端末で始めたもの（要求を開いた、許可・拒否を押した）は、どの列よりも先に処理する。
      その要求の push がすでに列で待っていれば、それを先に出す。この扱いはこの端末だけが決める。
      例外: iOS が SW を止めると、利用者が始めた印は消える。保存した許可・拒否は、次の `tick`（別の `job`・`sync` の push の後か、
      開いている画面）が、列より先に実行する。その前にこの要求の push が届くと、要求はそのアプリの列で待つ。この push が来るのは、
      claim が上限で断られた後か、claim した処理が終わらずにリースが切れた後（4.4.4）。開いただけで、まだ claim していない要求も、
      サーバの次の push で戻り、同じ列で待つ。待ちは、同じアプリの古い要求が多く並んでいると、およそ 40 秒まで
      （計算: 古い要求が 10 件、ほかに忙しいアプリが 1 つ、1 件 2 秒）。交代を入れる前より長くなる場合もある。
      承認の期限までに何かが SW を起こせば、何も失われない。これは交代を入れる前と同じ。
      すべての署名の前に保存領域の読み取りを一回増やすことは避け、この例外を受け入れる。
    - 承認待ちの確かめ直し（`tick`）も、どの列よりも先に処理する。利用者が始めるとは限らず、`job` と `sync` の push のたびにも、
      開いている画面からも走る。アカウントごとに同時に一つで、1 件ずつ進むので、間に列の要求が 1 件ずつ入る。承認待ちが多い間は、
      列の要求の待ちが最大で約 2 倍になる。
    - 古い通知の片付け（どの push でも走る）が要求を読み直すときは、利用者が始めたものではないので、名前の無い push と同じ列で待つ。
      利用者が前に始めた要求だけは、ここでも先に処理する。
    - アプリ 1 つの待ちは、自分の列の先にある要求が無く、利用者の操作も `tick` も無ければ、待っている列の数 + 1 件まで。1 件に 2 秒かかる
      スマートフォンで、ほかに 1 つのアプリが多くを頼んでいるとき、およそ 4 秒。
    - 残る制限: 処理できる量は変わらない。忙しいアプリが 3 つあると、10 件を一度に頼んだアプリの最後の要求は 30 秒を超えることがある。
      NIP-46 に取り消しは無く、サーバはアプリが諦めたことを知らないので、アプリが待つのをやめた要求も、期限までは処理する。
      ECDH の枠はアカウントで一つのまま。
- 旧ログから持ち越した仮 grant も 4.4.5.1 の照合とこの位置の規則を通す。接続の secret タグは決定追記時の一意性を
  保つ。後から拒否に切り替えた場合、その予約で新しい接続や権限を有効にしない。

##### 4.4.5.3 今回だけの許可と新しい要求 ID による再送

- 利用者が `connect` 以外の要求を「今回だけ」で承認したとき、履行する SW は v2 の `approval_once` を元の完了より前に追記する。
  フィールドは `jobId, approvalFence, pendingSeq, pendingAuthor, choiceSeq, choiceAuthor, client, signerKey,
  userKey, method, paramsHash, expiresAt, clientGenerationAtClaim`。タグは
  `H_tag("approval-once" ‖ jobId ‖ u64be(approvalFence))`。照合の元は同じ pending/choice で、期限は元 choice の
  サーバ補正済み `created_at + 300` 秒（ログの署名付き時刻を使う）。世代交代では未期限分だけタグを作り直して持ち越す。
  元ジョブの成功履歴と一致する `completed` が確認できた時点で有効になる。期限切れ応答・拒否・失敗は有効化しない。
- `paramsHash` は NIP-46 復号後のメソッドと params 全体を RFC 8785 で正規化した SHA-256。要求 ID と外側のイベントの
  ID・時刻・暗号化 nonce は対象外。重複キーや正規化できない入力は再送許可の対象外。アカウント、クライアント鍵、
  B と A の公開鍵、メソッド、ハッシュがすべて一致し、サーバ補正時刻が期限未満で、最新のログで L17 の基準位置以来の
  狭める変更がない場合だけ適用。5.1 の毎回確認の kind でも、同じ操作を送り直すこの条件に限り使える。
- 元の成功と一致して短時間許可で進む場合、v2 の decision に `onceSource: { jobId, approvalFence, pendingSeq,
  pendingAuthor, choiceSeq, choiceAuthor, expiresAt }` を保存する。decision の追記自体で期限を固定して延長しない。
  `now < expiresAt` を新要求の照合時と毎回の正の効果の確定時に要求する。SW は `authorize.valid_before = expiresAt`
  を指定し、writer がサーバの時刻で authorize と T1/T2・A の ECDH・公開／完了を検査する。L17 とメンバー検査も行う。
  境界時刻ちょうどから無効。ただし、同じリースに
  乗り合わせた SW が先に拒否を authorize すると `valid_before` が外れ、4.4.5.2 に挙げた場合だけ、リースの残り（長くて 10 秒）の
  間は期限を過ぎて届きうる。旧許可で decision が確定する前なら現在の権限で通常判断し、確定後なら新しい許可へ差し替えず
  `approval_expired` の暗号化エラーだけを返せる。そのエラーには最新の head・メンバーを指定し `valid_before` を
  付けない。nonce が消費済みならリースを取り直す。期限内に成功が確定した場合の同一イベント再送は既存の確定結果を使う。
- 短時間許可の元行は期限後に整理できる。既存 decision の元位置・author・期限は decision の保持範囲、引き継ぎ、世代交代
  の checkpoint で残す。取り直す端末は元行がなくても期限切れを判定する。情報を欠く decision では正の効果を続行しない。
- 同じ要求 ID の再送は 4.4.4.1 に従う。新しい ID では別の代表が自分の判断タグ・authorize・complete を使って新しい
  応答を作り、以前の暗号文を流用しない。再送許可から次の 5 分は発行しない。元ジョブの成功確定を待つ間は新ジョブを
  release して通常再配送で照合し直す。候補が無効なら通常判断へ戻る。
- `connect` の新しい ID による再送は、現役のセッションなら 4.4.7 に従って自動応答する。この確認に 5 分の期限や元の
  params との一致は要らない。旧版ですでに `onceSource` を記録した処理の再開では元の許可の期限・世代も検査する。再接続の
  `session.begin` は世代の照合だけに使い、新たな権限、接続世代、secret の消費を生じさせない。

##### 4.4.5.4 段階導入と後戻り

以下の配備順を [I6 shared の設計](i6-shared-switch.md) で使う。I6 でサーバと Web・SW・キットの既定を shared に変える。
切替の前に、対象 API で相手が API 1/2 のどちらを使うかをサーバの両モードで照合し、版が合わなければ `unavailable` とする。

1. サーバの実装・マイグレーションを先に配備し、運用設定 `RIME_JOB_PROTOCOL=legacy` で API 版 1 のまま
   動かす。30 秒リース、旧 renew、旧 job とログを使う。新フィールド・新 step・suppress_push は拒否。マイグレーションは
   既存行の状態・期限を変えない。ログと SW の PR がマージされても、新しい読み手は v1 と checkpoint v1/v2 を読み、
   版 1 のサーバでは v2/v3 を書かず、旧手順で動く。
2. 新しい SW・画面・回復キットを配備してから、稼働中の全サーバを一括で切り替える。切替中は job 受付と署名・権限ログの
   書込みを止め、旧ジョブを処理し切るか期限で閉じ、未送信応答を引き継ぐ。旧リースが残っていないことを確認後、
   `RIME_JOB_PROTOCOL=shared` で `GET /v1/server` の `api_version=2` を提供する。新 SW は版を確かめ、job と権限ログ
   の API（読む・書く・世代公開、outbound とセッション更新を含む）で `X-Rime-Protocol: 2` を送る。CORS でもこの
   ヘッダを許し、通常の端末認証・本文の署名は維持する。旧クライアント（ヘッダなし・旧版）は対象 API の処理前に
   `unavailable`。現役端末でも旧 SW にリースやデータを渡さない。認証済みの失効・アカウント管理の入口は維持する。
3. 版 2 では新しい書き手、受信ジョブの 10 秒リース、defer、authorize を使う。旧端末はアプリを更新してから再開する。
   初回の `bind_request` では、束縛 intent と同じ `local.db` の取引でアカウントの後戻り不可の印を保存する。
   この時点で、束縛した端末を含むそのアカウントの全端末は shared の手順を使い続ける。主 DB の束縛が未確定・
   未照合でも後戻りできず、intent の照合後や代表ジョブが応答せずに閉じた後も印を消さない。サーバは暗号文の版を
   読めないため、shared で最初のログ追記または世代公開を受理するのと同じ主 DB の取引でも従来どおり印を保存する。
   サーバ全体を legacy に戻すには、両 DB を照合し、どのアカウントにも印、確定した shared 束縛、未照合の束縛 intent が
   なく、新ジョブと公開待ちが停止／排出済みであることを確かめる。条件を確認できない場合は legacy 起動を拒否し、
   旧手順に処理を渡さない。事故時は仕事とログ追記を一時停止し、v2/v3 を読めるバージョンで復旧する。
   既存のログ・失効・nonce の復元規則を維持する。バックアップ復元で印が巻き戻り得る場合は shared のまま復元する。

- **実装の状況（I1）**。サーバの共有承認と要求の束縛を追加。I1 時点の既定値は `legacy`。主 DB の migration
  0600 は既存のリース、応答、署名ラウンドを引き継ぐ。副 DB の migration 0600–0601 は束縛と応答選択の
  intent、共有モードの印、監査の事実とカーソルを保存する。
  4.4.4.1 の追随が再公開を確定すると、追随の outcome は `completed`、代表と同じ応答 ID、追随の再公開リースの fence、`session_applied: false` を返す。

- **実装の状況（I2a）**。端末側のログと signer/ledger に、共有判断、L17、短時間許可、履歴候補の照合を追加。
  API 版 1 では平文 v1 と checkpoint v2 を書く。明示的な API 版 2 では平文 v2 と checkpoint v3 を書く。
  API 版 3 に向けた平文 v3 と checkpoint v4 の検証・直列化は対応する。運用の切替、SW の呼び出し、種類とスコープの
  ポリシーは後続の実装で行う。版 2 のヘッダは HTTP の対象 API に付け、既存の署名ダイジェストは変えない。

#### 4.4.6 セッションの Relay と終了（重要 5）

- `connect` は Relay の一覧を引数に持たない。Relay の変更は `switch_relays`（引数なし）で、署名器が新しい一覧か `null`
  を返す。**一覧を返すのは、その Relay で購読ができてから**:
  1. 端末は応答に B で署名する**前に** `steps prepare_relays`（切り替えたい一覧）を送る。サーバ（U5）は**接続を始める前に**
     宛先を検査し（下の「接続先の制限」）、通った候補だけで**仮の watch を追加**する（`RelayHub::watch` は追加で、B の既存の
     watch を置き換えない）。各候補の `EOSE`（または失敗）を 4.4.3 のリースに応じた上限まで待ち、
     **この手順の候補についてだけ** `ready`・`failed`・`rejected` を返す。`/v1/outbound` の上限は 10 秒。
     - watch の持ち方: U5 はクライアントのセッションごとに確定済みの watch を一つ、`prepare_relays` ごとに仮の watch を一つ
       持つ。ハブは同じ B の全 watch の和で購読し、一つの watch を外しても、ほかの watch が使う Relay の購読は残す
       （`ports.rs` の試験 `a_failed_preparation_keeps_existing_subscriptions`）。
     - `complete` で新しい一覧が確定したら、仮の watch をそのセッションの確定済みの watch にし、旧い確定済みの watch を外す
       （この応答の公開が終わってから。旧 Relay は他のセッションが使っていれば残る）。`null` の応答・`complete` しない
       `release`・リース切れ・締め切り・`defer`・`restart` では、旧リースの仮の watch だけを外す。
  2. 端末は `ready` の Relay だけを応答の一覧と `SessionUpdate.relays` に入れる。`ready` が空なら `null` を返し（今の Relay を
     そのまま使う）、`SessionUpdate.relays` を付けない。サーバは `SessionUpdate.relays` に `ready` にない Relay があれば
     `bad_request` で拒否する。
  3. サーバは**この応答を要求が来た（旧）Relay に公開し**、以後の応答に新しい一覧を使う。
  - **接続先の制限**（U5 が接続の前に、U6 が接続のときにも）:
    - 正規化（`wss` だけ。スキームとホストは小文字、既定ポート 443 は書かない、ユーザー情報・フラグメントなし、末尾の `/`
      を除く）と重複排除の**後に** `MAX_PREPARE_RELAYS`（8）件を超えたら `bad_request`（接続は一つも始めない）。
    - 許可: 管理者の許可リスト（`RIME_RELAY_ALLOW`、ホスト名かホスト名のパターン）にあるもの。公開の宛先は既定で
      許し（`RIME_RELAY_PUBLIC=0` で止める）、ホスト名が解決した**すべての**アドレスが公開のユニキャスト（ループバック・プライベート・
      リンクローカル・CGNAT・ULA・マルチキャスト・未指定・メタデータのアドレスでない）であるもの。IP リテラルは許可リストに
      あるときだけ。外れたものは `rejected`（接続しない）。
    - U6 は接続のときに名前を解決し直し、同じ規則で検査した**そのアドレスに**接続する（DNS の差し替え対策）。リダイレクトは
      追わない。
    - 上限: アカウントあたりの外部 Relay の同時接続 16、`prepare_relays` の同時実行はジョブに 1・アカウントに 2、
      候補ごとの接続の試行は 10 秒の中で 2 回まで。超えたら `rate_limited`。
  - 試験（U5・U6 の結合）: 新しい Relay が全部つながらないとき、応答が `null` になり、次の要求が旧経路で処理されること
    （**旧経路が外部 Relay の場合**も、その購読が外れていないこと）。一部だけつながるとき、つながった Relay だけが告知され、
    そこで次の要求を受けられること。**同じ B の別のクライアント**が切り替えの間も自分の Relay で受信できること。許可されない
    宛先（プライベートアドレス、`ws://`、上限を超える件数）に接続が始まらないこと。
- `logout`: 端末は**先に**権限ログに logout を記録し（その時点で許可は効かなくなる、4.4.5 の 4）、それから ack を返す
  （`SessionUpdate.end = logout`）。サーバはそのクライアントの
  Relay の一覧を忘れるが、**配送は止めない**（後の `connect` が端末に届くように）。
- 恒久的な拒否は別（`SessionUpdate.end = block`）: 利用者がクライアントを拒否したとき。サーバはそのクライアントのイベントを
  ジョブにせず捨てる。解除は端末の設定から（U3 の API、型は U7 と決める）。

#### 4.4.7 既知のクライアント（`KnownClients` の更新）

サーバは `connect` を読めない（B も分割、9.2 の B の保管）ので、どのクライアント（C）を利用者が承認したかは**端末が
知らせる**。サーバが知るのは C の公開鍵だけで、要求の中身は知らないまま。既知の行は内蔵 Relay の予約枠（Issue #6）と
端末による再接続の照合に使う。権限は 4.4.5 の権限ログで端末が判断する。

- **記録**: `(B, C)` ごとに一行（`ClientSession`: 状態 `known`・`logged_out`・`blocked`、**世代**（変更のたびに +1）、最後に
  変えた時刻と端末）。`KnownClients::is_known(B, C)` は `known` の行だけを真にする。スナップショットは行の確定の後に、
  **世代が大きいときだけ**置き換える（遅れて届いた古い更新で新しい状態を戻さない）。起動時は確定済みの行から作り直す。
- **状態の順序**（block を古い更新で取り消させない）:
  - ジョブの中の `begin`（承認した `connect`）は `client_generation`（claim の時点の世代、`JobClaim`・`OutboundJob`）を持つ。
    サーバは完了のトランザクションで、行の世代がそれと同じで、かつ `blocked` でないときだけ `known` にする。違えば
    **完了を `conflict` で拒否し、何も公開しない**（承認待ちの間に別の端末が block していたら、その block が残り、古い接続に
    成功の ack は出ない）。端末は `GET /v1/sessions` で再確認してリースを解放する。完了時の署名用 nonce が既に使われた可能性があるため、
    同じリースではエラー応答を作らない。後続の端末は `JobOutcome` を照合し、閉鎖された仮の承認を取り消す（4.4.5 の 4）。
  - `blocked` から出るのは `StartSessionRequest`（設定画面での明示的な承認、`expected_generation` が今の世代と一致）だけ。
    ジョブの `begin` では出ない。
  - `logout`（応答の `session.end` か `EndSessionRequest`）は、`blocked` の行を変えない（`logged_out` に戻さない）。
    `EndSessionRequest` の `logout` は `expected_generation` が違えば `conflict`。`block` は世代によらず適用する（止める方向は
    いつでも安全）。
- **ジョブの中で**: `begin` は承認した `connect` と現役の接続を確認する `connect` の応答に付ける。C はジョブの要求イベントの `pubkey`、B はジョブの B から
  決める。拒否・エラー応答・ほかのメソッドの応答には付けないので、応答が完了しただけでは既知にならない。`begin` と `end` の
  同時指定は `bad_request`。
- **`connect` は、確認か、新しい接続か（shared。t540）**: block 中なら、どちらでもなく `blocked` で拒否する。それ以外は、
  届いた secret と、最新の権限ログにある**今の URI の secret**（最後に発行し、まだ使われも取り消されもせず、
  期限以後の時刻の記録もまだログに無い一つ。期限切れそのものの記録は無い。`snapshot.bunker`）だけで分ける。

  | `connect` の secret                                                  | つながっているアプリ                           | それ以外のアプリ                    |
  | -------------------------------------------------------------------- | ---------------------------------------------- | ----------------------------------- |
  | 今の URI のもので、使える                                            | **新しい接続**。知らないアプリと同じ手順と範囲 | 新しい接続                          |
  | 今の URI のものだが、期限を過ぎた、または発行した端末がもういない    | `secret_invalid`。今の接続と許可は変えない     | `secret_invalid`                    |
  | 無い、または今の URI のものではない（使った URI を再読込で送るなど） | **確認**（次の項）。何も変えない               | `secret_required`・`secret_invalid` |
  - つながっているアプリでも、今の URI の secret なら先に「確認」にしない。確認にすると、利用者がその URI に選んだ範囲が
    使われず、前の広い許可のまま `"ack"` を返し、URI も期限まで他のアプリが使えるまま残る。
  - 期限切れを確認にしないのは、利用者が、選んだ範囲でつながったと受け取るため。**限界:** 期限の後に、ログに何か一つでも
    記録が増えると（この拒否の記録も含む）、secret はログの状態から外れ、「今の URI のものではない」と同じになる。同じ URI を
    もう一度送ったアプリには、前の接続の確認として応答する。許可は前のままで、広がらない。取り消した URI と、新しい URI に
    置き換えた前の URI も同じ。画面は、期限が切れた URI と取り消した URI のところで、このことを伝える。
  - 新しい接続の `decision` の後に、同じ URI を新しい要求 ID で送り直したアプリには、確認として応答する。その接続が後で
    失敗と分かれば、下の項のとおり前の許可に戻る。
  - 版 1（legacy）は、つながっているアプリの `connect` を、secret によらず確認にする（前と同じ）。版 1 の secret には期限も
    範囲も無く、確定を待つ間に前の許可を止める規則も無いため、ここだけ替えない。版 1 と一緒に無くなる（t506）。

- **現役の接続の確認**（shared・legacy）: 上の表で確認になる `connect` のこと。署名を検証した要求の送信元 C と宛先 B が同じで、最新の権限ログで C が接続済みかつ未切断・未 block であり、`GET /v1/sessions` の同じ `(B,C)` の行が
  `known` で claim と同じ世代なら、再読込などの後の `connect` に自動で応答する。行と claim の世代が異なる場合は
  リースを解放する。現役の接続がなければ新しい接続として扱い、有効な未消費の secret を要する（版 1 はさらに利用者の
  承認を要する。版 2 は URI を作る前に範囲を選んであるので、承認を求めない。下の「bunker URI での接続」）。
  同じ要求 ID の再送の重複排除は 4.4.4.1 と 4.4.5 に従う。
  - 以前は secret を省いた初回の `connect` も承認に進んだが、今は `secret_required` で拒否する。Rime が発行する
    bunker URI には secret が含まれるため通常の接続手順に影響はなく、手で作った secret なしの bunker URI では初回接続できない。
  - 成功時の `result` は、初回の接続と同じく常に `"ack"`。
  - 要求の `permissions` は無視し、権限は設定画面から変更する。権限ログには重複排除用の効果なしの `decision` と、
    shared では通常の `job_history` だけを書く。secret の消費・権限の変更・利用時刻の追記は行わない。
    確認フォームや再接続の個別通知は出さない（受信 push の一般通知は既存の規則に従う）。
  - 同じ世代を `session.begin` に載せ、サーバが署名の開始・完了時に照合する。同世代の `known` 行の更新はなく、接続世代・
    最終変更時刻は変わらない。サーバは `begin` を受け付けたので `session_applied` は真を返す。切断などで行の世代が先に変われば成功は確定しない。
    shared は権限ログの head も確定時に検査する。legacy では最後のログ確認後に `logout` が追記され、サーバ行の更新前に
    完了が競合すると、再接続の成功応答だけは確定しうる。この場合も権限は復活せず、後続の署名要求は切断として拒否する。
- **新しい接続は、前の許可を置き換える（shared。t508）**: 範囲を選んだ新しい接続（`nostrconnect://` の承認、bunker URI）を、
  すでに知っているアプリがしたら、その範囲が前の許可に替わる。選んでいない許可は残らない。
  - **確定が遅れても同じ。** 接続の `decision` の後に、単発の「今後自動」が先に確定していても、接続の確定は前の許可を
    すべて外す。先に確定したその単発の許可も一緒に外れ、もう一度確認になる（安全な側に倒す）。接続の確定の
    後に確定した、接続より後の単発の許可は、新しい範囲に足す。
  - **承認の後に狭めた分は、狭めたまま。** 接続の `decision` より後に `restrict` があれば、選んだ範囲と今の許可の
    両方にあるものだけを残す。ログアウト・block の後なら、つながらないまま。
  - **確定を待つ間は、毎回確認する。** 接続の `decision` があり、まだ確定も取り消しも無い間は、前の許可では自動で応答しない。
    そのアプリの次の依頼と、設定での変更が、接続の結果をサーバに先に確かめる。成功していれば新しい範囲で、失敗・中断なら
    前の許可で判断する。設定の画面の書き込みはアプリごとの区間に限るが、この接続の片付けだけは区間の外のログに書く。
    中断した試行は、ジョブの締め切りの後に「閉鎖」と分かるので、ふつうは数分で終わる。この間は、設定からの承認し直し
    （許可を足す、一部だけ残す）も書かない。2 段の縮小は、1 段目の取り消しを書く前に止める。残す許可の無い取り消しは、
    いつでも書ける。
  - **設定での変更は、先に接続の結果を確かめる（t530）。** 前の許可を土台にする変更（許可を足す、一部だけ残す）は、確定も
    取り消しも無い接続があれば、依頼がログから消えた後や 48 時間の後でも、書く前にその結果をサーバに確かめる。
    接続が片付いたか、まだ確定を待つ間なら、その回は止まり、片付いていればやり直すと通る。サーバが答えたのに片付かないとき
    （最初の応答か追記を失った、答えがログの証拠と合わない）は、もう一度だけ片付けを試し、結果によらずその回は書かない。
    待つのをやめた後で、サーバが結果を知らなければ、そのまま書く。サーバは、終わったジョブの結果を 48 時間（同じ応答を
    送り直したら、そこから 48 時間）で忘れるので、ずっと止まったままにはならない。サーバに聞けなければ書かず、その理由を
    出す（つながらなければ「サーバーに接続できません。」）。
    一つの許可の取り消し・すべての取り消し・ログアウト・block は、確かめずにすぐ書く。版 2 の接続が後で確定しても、残るのは
    選んだ範囲と今の許可の両方にあるものだけで、広がらない。block の解除も、前の許可を土台にしないので確かめない。
    次の依頼と同じく、確かめるときに、ほかのアプリの `nostrconnect://` の接続も、そのアプリ自身の証拠で片付くことがある。
    **限界:** 版 1 の接続の依頼がログから落ちていると、やり直しで job が替わったか分からず、聞く job を決められない。
    この接続は確かめずに、変更を書く。版 1 の経路と一緒に無くなる（t506）。
  - **待つ間には、どの経路でも終わりがある。** 結果を確かめられないまま残った接続（サーバに記録が無い、など）は、次のどれかで
    待つのをやめる。確定したことにはしないので、アプリは前の許可に戻る。**実は接続できていて、その結果だけが失われたときも
    同じで、前の許可は、最後に選んだ範囲より広いことがある。** 確認の判断と設定は、同じ条件
    （`sync/state.ts` の `connecting`）を使う。bunker URI・`nostrconnect://`・版 1 の記録のどれも同じ。
    - その後に、同じアプリの新しい接続・承認し直し・ログアウトが確定した（接続の位置が `connectionSeq` より後でない）。
    - 24 時間より前の依頼として、チェックポイントがその依頼をログから落とした。版 2 の接続の結果をサーバがまだ答えるなら、
      待つのをやめる前に、次の依頼か設定での変更が、記録の job ID で確かめ、成功していれば選んだ範囲にする。
    - 承認の記録から 48 時間がたった。サーバが結果を持つ期間と同じ。
  - **待つ間の時計。** 承認の時刻は、記録の署名済みのヘッダにある（書いた端末が、サーバの時刻に合わせた時計）。「今」は、判断する
    端末が、サーバの時刻に合わせた時計。サーバはヘッダの時刻を検査しない。時計がずれていれば、待つ時間はその分だけ延びるか
    縮む。二つの時刻の差が、前後どちらでも 48 時間以上なら待たないので、合わせて 96 時間より長くは待たない。縮んだときに戻る
    のは、利用者が前に与えた許可で、最後に選んだ範囲より広いことがある。依頼の判断では、サーバの時刻を一度も得ていなければ、待っている
    ものとして確認する。
  - **版 1 の記録には使わない。** 置き換えるのは、平文の版 2 の接続だけ。版 1 の接続の確定は、後の取り消しと順序を
    照合しないので、この畳み込みを使うと、取り消した許可を戻してしまう。版 1 は前と同じに畳み込む。
  - **規則の境目。** この畳み込みは、確定の記録（または、確定を畳み込んだチェックポイント）のヘッダの `rules_id` が、t508 の
    項目以後のときだけ使う。それより前の規則の確定は、前と同じに畳み込む。前の版はこの項目の記録を読めずに更新を求める
    ので、一つのログを二つの版が違う結果に読むことはない。
  - **「今回だけ」の 5 分の再送許可（4.4.5.3）も、新しい接続を越えない（t540）。** 許可の元の確認待ちより後に、同じアプリの
    新しい接続の `decision` か、確定した接続・承認し直しがあれば使わず、もう一度確認する。`decision` の後の照合も同じ。
  - **確認待ちと、そこで押した選択（「今回だけ」・「今後自動」）も、同じ条件で新しい接続を越えず（t540）、**
    採用の前ならもう一度確認し、採用した後なら署名などの直前の照合が `permission_changed` で止めて、許可も足さない。
  - **サーバの行は変わらないことがある（t540）。** すでに `known` のアプリが bunker URI でつなぎ直すと、サーバの行の状態も世代も
    変わらない。それでもサーバは、`begin` を受け付けて完了したジョブの `session_applied` を真にする（世代の違い・`blocked` なら
    完了を拒否する）。端末は、これで接続の成功と失敗を分けて、選んだ範囲を確定する。
  - 現役の接続の確認（上の項）は、接続の効果を持たないので、許可を変えない。
- **`connect` の第 1 引数と応答**: 第 1 引数（署名者の公開鍵）は照合しない。要求は B 宛てに署名・暗号化されており、
  NDK は空の文字列や A の公開鍵を送る。secret・承認・block・現役の接続の規則は第 1 引数によらず同じ。bunker URI からの
  `connect` の成功は `"ack"` だけを返す（NDK は `"ack"` しか受け付けない。nostr-tools と rust-nostr は実サーバで試験する）。
  secret を返すのは `nostrconnect://` の初回応答だけ。
- **bunker URI での接続（版 2。t507、オーナーの決定 2026-12-22）**: 利用者は URI を作る前に範囲（5.1 のテンプレート）を
  選ぶ。URI を貼り付けたアプリは、確認なしでその範囲でつながる。多くのクライアントは応答を 30 秒ほどしか待たず、電話で
  二回目の承認をする間に諦めるため。`nostrconnect://` の承認は変えない。
  - **発行**。`issue_secret`（4.4.5.1）に、secret・展開した範囲・期限を書く。範囲は端末の署名と暗号で守られた権限ログに
    あるので、どの端末も同じ範囲を読み、サーバにもクライアントにも広げられない。範囲は URI に入れない。
    有効な secret はアカウントに一つで、新しく作ると前のものは使えなくなる。発行した端末が失効していれば使えない。
    書く前に、Relay のアドレスに付ける券をサーバから受け取る。受け取れなければ発行しない。券は secret から導かず、
    まだ記録のないアプリの要求を Relay が受け付けるためだけに使う（`docs/relay.md`）。
    範囲と期限のある `issue_secret`・`cancel_secret`・チェックポイントの `bunker` は、署名済みのヘッダの `rules_id` が、
    これらを足した項目以後のときだけ読む。それより前の規則の下では前と同じ扱いで、公開済みの復旧（F9）の再読は変わらない。
  - **使用**。SW は、範囲とアプリの申告（`connect` の第 3 引数）の積集合を権限にする。申告が無ければ範囲のまま。申告で
    広がることはない。DM の読み取り（5.1）は範囲に入らず、つながった後にアプリごとに許可する。
    `consumeSecret` を持つ `decision` を、判断に使ったログの先頭への条件付きの追記で書く。畳み込みは、
    範囲を超える権限・二度目の使用・期限を過ぎた使用を不正な記録として拒否する。
  - **一つのクライアントだけ**。使用と取り消しは同じ一意タグを使うので、サーバは一件だけを受け付ける。二台・二つの
    クライアント・同時の要求でも、つながるのは一つ。負けた側は新しいログで判断し直し、エラーを受ける。勝った
    クライアントが同じ要求を送り直したら、同じ応答を受ける（4.4.4.1）。
  - **拒否**。使用済み・期限切れ・取り消し・知らない secret は、どれも `secret_invalid` のエラー応答にする。理由は分けない
    （URI を持つだけの相手に、使われたかを教えない）。確認には回さない。block 中のクライアントは `blocked` のまま。
    範囲の無い版 1 の secret も、版 2 では使えない。
  - **期限と時計**。長さは 600 秒で、作る前の画面に書く。期限は「サーバの時刻」と「端末の時計」の**早い方** + 600 秒、
    使用の時の「今」は**遅い方**で、1 時間限りの許可や SAS の期限と同じく、早く終わる側に倒す。サーバの時刻は、URI を
    作るたび、secret 付きの `connect` を判断するたびに聞き直し、応答が無ければ判断しない。前の応答で補正した時刻は、
    その後に動かした端末の時計と一緒にずれ、切れた URI を生き返らせうるため。畳み込みは、記録の署名済みの時刻から
    600 秒を超える期限を拒否し、期限以後の時刻を持つ記録を一つでも見たら secret を外す。外した secret は、
    チェックポイントの後も、どの時計を戻しても生き返らない。サーバの時刻と端末の時計の**片方だけ**が狂っても、寿命は
    延びず、早く終わるだけ。残るのは、両方が同時に同じ向きに狂うとき（作るときに両方が進むか、使うときに両方が
    遅れる）と、期限の直前に判断した使用を記録し終えるまでの数秒。時計が大きくずれて残りが 60 秒を切る端末では、
    URI を渡さずに時計のずれとして失敗させる。
  - **知らせ**。つながったら、使った端末は通知を出す（アプリの名乗り、範囲、接続アプリの詳細へのリンク。5.3）。URI を
    作ったシートも、権限ログから同じ結果を出す（`ui-sheets.md` 4.5）。
  - **脅威: 期限までに URI を見た人は、その範囲でつながれる。** secret は持参人払いで、画面の覗き見・クリップボード・
    貼り付け先のページやチャットの履歴から漏れれば、利用者のアプリより先に使える。確認の画面はもう止めない。抑えるのは、
    範囲（はじめに選ばれているのは「基本」なので、**その人は確認なしで、利用者の名前で投稿・リポスト・リアクション・
    コメントができる**。t508、オーナーの決定 2026-12-22。「最小」を選べば、自動署名の許可は追加しない。どのテンプレートでも、
    プロフィール・フォロー・Relay 一覧・削除・DM などは確認が残り、DM は読めない。ただし Blossom の短期の取得・
    一覧・アップロード（24242）は、範囲によらず確認なしで署名する。5.1。シートは
    これを範囲を選ぶ所と、つながった結果に書く）、
    10 分の期限、一回だけの使用、取り消し、つながった後の知らせと切断。先に使われたときは、利用者のアプリがエラーを
    受けるので気づける。サーバは secret も範囲も読めないので、自分ではつなげられない。できるのは、要求を届けない・遅らせる・
    期限を早めることだけ。
- **端末から始める接続（`nostrconnect://`、ジョブの外の初回応答）**: まだ要求がないので、端末は `POST /v1/outbound`
  （`StartOutboundRequest`: C の公開鍵）で**自分だけにリースされたジョブ**（`OutboundJob`: B の ECDH 部分点、B の nonce
  commitment、世代、ログの head）を受け取る。QR と貼り付けは 5.5 の同じ利用者確認を通す。サーバは応答を
  `session.relays` に公開し（要求の来た Relay がないので）、未送信記録・再送は 4.4.4 と同じ。push はしない。
  期限までに完了しなければ応答は公開されず、C はタイムアウトする。
  - **版 1**。同じジョブで `steps prepare_relays`（URI の Relay）→ 権限ログに従来の承認を記録 → 応答を作って B で署名
    → `complete`（`session.begin` と `session.relays` = `ready` の Relay）。`ready` が空なら応答を作らず
    `release` し、接続の失敗を知らせる。
  - **版 2（L68）**。利用者が選んだテンプレートを展開し、申告があれば積集合を付与する（5.1、5.5）。予約に使う
    `op_id` は承認操作ごとに一つ。送信前に下記の保存と排他を通す。予約で返す B の部分点と commitment は既存の
    所有者・リース・固定された C に束縛し、仮購読や署名の認可は次の順に行う。
    1. ログを追随し、block と対象の接続を検査して、展開した `permissionsV2` と 4.4.5.1 の `outbound` を持つ
       仮承認を条件付きで追記する。元 seq を L17 の基準とする。
    2. 検証済みの head・発行済みのメンバー版で `authorize` し、`prepare_relays` で仮購読を準備する。
       `ready` が空なら応答や履歴候補を作らず、ジョブを `release` する。
    3. `ready` を使う暗号化応答とイベント ID を一度作り、`complete` の前に `job_history` 候補を条件付きで追記する。
       仮承認と候補の追記を再試行するときは元の識別値とタグを使う。`behind` は最新ログを検証してから再試行し、
       `tag_taken` は内容が同一と照合できた場合だけ既存の一件を用いる。別の応答の候補に差し替えない。
    4. 候補の追記で head が進むため、L17・対象の接続・現役の実行端末を再確認して新しい head で認可を更新する。
       再 authorize の後に署名の T1 を始め、同じ応答の `complete`（`session.begin` と `session.relays` = `ready`）を送る。
       通常は二つの head で一回ずつ認可する。版 2 の outbound では同じリース・fence・head・メンバー版・
       `valid_before`（outbound では省略）の authorize の再送も現行条件を検査し、一致する
       認可行とその ID を再利用する。異なる head への更新は同じ行を置き換える。狭める変更や競合で続行できない場合は
       確定に進まず解放する。完了の再送は署名の寄与を含む同じ本文に限り、同じ nonce で別の応答を作らない。
    5. サーバは既存の完了取引でセッション更新、応答・公開待ち、outcome を確定する。権限ログの確定は 4.4.5.1 の照合に
       従う。`confirm` / `cancel` は条件付きで一度だけ追記し、再試行は既存の終端を照合する。`complete` 前の失敗では
       `release` を送り、閉鎖を確認して仮承認を取り消す。release が届かない場合や停止した場合は期限後に照合する。
       閉鎖まで仮の記録が残っても許可として使わず、仮購読も解放・期限で片付ける。
  - **版 2 の照会権限**。既存の `GET /v1/jobs/{job_id}/outcome` は、保存済みの shared かつ outbound の行に限り、
    認証鍵から解決した同一アカウントの現役端末に `JobOutcome` を返す。現役の復旧キットを含め、失効待ちや失効済みの端末
    への照会は拒否する。照会は writer 内でアカウント所属・現役資格・`Account` の隔離を従来どおり検査する。新設する
    非所有端末向けの分岐は `LogHead` だけの隔離でも `unavailable` になり、終端 intent の検査にも通った場合だけ返す。
    発行済み同期世代のメンバー版との一致、接続元の生存・現役資格やリースはこの照会の条件にしない。
    非所有端末への応答は `job_id`・`state`・`session_applied` と、稼働中のリース期限または完了時の応答 ID・fence に限る。
    承認待ち・承認期限・A の署名の項目は省く。所有者の照会、実行・再送の所有端末とリースの条件、版 1 の操作は維持する。
    HTTP の境目の型とサーバの DB スキーマを共用し、shared outbound の outcome は締め切りと閉鎖時刻の遅い方から少なくとも 48 時間保持する。
  - **版 2 の予約と結果の記録（R6）**。同じブラウザのアカウント・B・C ごとの Web Lock の下で未解決行を読み直す。
    最初の `POST /v1/outbound` を送る前に、`op_id` と送信する公開の本文（`op_id`・`account_id`・`client_key`）を
    IndexedDB v5 の既存 `ops` に `outbound-result` の「予約送信待ち」として保存する。予約応答を失って再表示したときは、
    同じ認証鍵で同じ本文と `op_id` を再送し、別の予約を作らない。応答を受け取ったら同じ行をジョブ ID・fence・締め切り
    つきの「予約済み」にし、最初の `complete` より前に応答 ID を加えて「complete の照合待ち」に進める。
    I4d-1 の型付き `outbound-result` 操作で現行端末鍵・版・アカウント・墓標、対象行の `op_id`・旧状態・保存済みの
    ジョブ ID・fence を同じ取引で比較し、行を更新する。新しいストアは不要。URI、secret、nonce、署名の寄与は保存しない。
    予約の再送から元の URI を復元できないときは利用者の再入力を求める。既に候補や署名を作り、その試行を安全に再開できない
    場合は解放または期限切れを待ち、同じ fence で別の応答を作らない。照会の合間はロックを返す。
  - **版 2 の完了応答が不明な場合（R6）**。元のジョブを照会し、`completed` で応答 ID・fence が一致し
    `session_applied: true` なら接続成功と表示する。confirm の追記が遅れても、権限ログは 4.4.5.1 の再照合で追い付く。
    正当な `closed` を確認したら失敗を表示し、新しい確認からやり直せる。`open`・照会不能・矛盾した結果は release を
    保留して「結果を確認中」とする。画面の再表示や前面復帰で元のジョブを読み、表示と自動照会はサーバが返した締め切り
    （予約から最長 120 秒、`JOB_LIFETIME`）までとする。
    締め切りで「結果を確認できません」に切り替えて接続一覧へ案内し、行は未解決のまま手動照会に使う。同じブラウザの別タブも
    時間切れだけでは新規予約できない。新規予約は、正当な `closed` を確認した後の承認か、締め切り後に利用者が認証済みの
    接続一覧で現行状態を見て、明示的に新しい接続を承認した場合に限る。後者はロック下で新しい `op_id` を発行し、旧行は
    未解決の結果の確認用に残す。旧行の遅着した結果で新しい行を変更しない。照会不能や一覧の `known` だけで元の結果を判定しない。
  - 端末を失効させても、その端末が失効前に完了させた接続と、それに伴う権限は従来の許可と同じく残る。端末の盗難時は別の現役端末から
    盗まれた端末を失効させ、接続一覧の「最後に変えた端末」で該当する接続を確認し、不要な接続を切断する（5.6）。
  - **実装の状況（I3b-2s）**。読み手は版 2 ビルドで有効。端末が検証した head の下でジョブごとに照会し、照会不能の証拠は
    checkpoint v3 に元の位置・author とともに持ち越す。起動、前面復帰、表示中の定期同期で同じ世代のまま再照合する。
    既存の `confirm` はジョブ ID だけを持つため、同じジョブ・C・fence・期限に対応する候補が一件に絞れ、認証済みの
    outcome の応答 ID・fence・`session_applied` が一致した場合にだけ確定する（L74）。候補が複数なら矛盾として記録し、
    照合期限後は証拠のない仮承認を有効にせず整理する。照会ができない間は証拠を保持する。
    書き手と QR・貼り付けは、版 2 のビルドでいつも使える。URI の Relay が一つも使えなかった試行は、応答を公開せずに
    ジョブを release し、その理由を画面に出す。`ops` の比較更新は操作 ID と予約・完了の照合情報を保存する。表示期限後の新しい承認は、
    `/connect` で対象のアプリの現在の接続状態を取得して表示し、利用者が改めて承認したときに進む。閉鎖を確認できた場合は、
    新しい入力の承認でやり直せる。期限 + 48 時間を過ぎた未解決の行は保持する。最新の未解決行は利用者が選んだときに照会し、
    それより前の行は一括照会から外す。再承認では同じ端末・アカウント・署名器・接続先で、閉鎖を確認した試行か、期限後に
    接続一覧を確認して置き換えた試行のジョブ ID・fence・期限を保存して引き継ぐ。
    同じ接続先で新しい行があり、期限 + 48 時間を過ぎた確定済みの行は、保存した内容を比較して削除する。
- **ジョブの外の設定**: `POST /v1/sessions`（承認のし直し・block の解除）、`POST /v1/sessions/end`（`logout`・`block`）、
  `GET /v1/sessions`（`ClientSessionList`: アカウントの全行。ほかの端末や失効した端末が変えた行も、最後に変えた端末つきで
  見直して整理できる）。どれも端末鍵で署名した要求（4.1）で、作成・変更は `op_id` の規則に従う。同じ状態への変更は何も
  変えず今の行を返す。API 版 3 の known→known の再承認（5.6）は世代を進める。
  - API 版 1・2 の設定画面は、対象の行・権限ログの接続位置・`op_id` を同じブラウザに保存し、権限ログの切断を先に
    確定してから終了 API を送る。送信に失敗したときは操作を残し、画面を開き直したとき、前面復帰、同期通知、利用者の
    再試行で元の世代と同じ本文を使う。終了 API の応答が失われても、認証済みの一覧で対象の次の世代が `logged_out`
    と確認できれば完了する。元の接続が変わっていたら再送を止める。ログだけで切断済みの `known` 行も画面から終了できる。
    終了 API が `conflict` を返したら一覧で着地を照合する。認可拒否など確定的な失敗では自動再送を止め、理由と
    利用者が試せる切断操作を表示する。
    同じブラウザのタブはアカウント・署名器・クライアントごとの Web Locks を使う。ロックを取ってから保留を読み直し、
    他のタブが確定済みなら一覧で着地を照合する。複数の確定拒否は該当する行ごとに表示する。
    API 版 3 の接続を対象にしたログと別端末からの引き継ぎは 5.6 に従う。
- **認可**: 送れるのはそのアカウントの**現役の端末だけ**（登録中・失効猶予中のキット・失効した端末は `forbidden`）。
  `account_id` は認証した端末のアカウントと一致しなければ `forbidden`。行は `(B, C)` ごとで、ある端末の通知はほかの
  アカウントの行に触れない（同じ公開鍵の C がほかのアカウントで既知になることはない）。失効した端末が前に変えた行は残り、
  `GET /v1/sessions` で見直せる。
- **予約枠のアカウント間の公平さ**（U6）: 既知の行の件数はアカウントごとの登録の上限で、受付量の上限ではない。内蔵 Relay の
  既知クライアント用の予約枠は、**B（アカウント）ごとに公平に配分**する（予約枠をさらに B ごとのトークンバケットに分け、
  需要のある B の間で均等に配る。一つの B が予約枠を使い切れない）。B の中では、既知のクライアントごとにも公平に配る。
- **上限**: アカウントあたりの行は合計 1024、そのうち `known` は 256。上限に達したら新しい行（`begin`・`StartSessionRequest`・
  `block`）は `rate_limited`。期限で消すのは 30 日以上前の `logged_out` の行だけで、`blocked` の行は上限に達しても**暗黙に
  消さない・解除しない**（利用者が `GET /v1/sessions` で見て、`StartSessionRequest` で解除するか、`logged_out` にしてから
  消す）。行を消すと世代は 0 から数え直しになる。端末が保存した `StartSessionRequest` の期限（5.1.1 の R3）の安全上限は、
  この 30 日と署名の時刻の許容（60 秒）から決める。この期間を短くする、または許容を長くするときは、その上限も同時に変える。
  世代を照合する書き込みの時点の保証は、この上限では得られない（5.1.1 の L1 の限界）。
- 受け入れ試験（U5・U6）: 承認した `connect` の C だけが既知になり、拒否・エラー応答・ほかのメソッドの完了では既知に
  ならないこと。承認待ちの間に別の端末が block したとき、元のジョブの `begin` で `known` に戻らないこと。遅れた `logout`
  で `blocked` が `logged_out` にならないこと。スナップショットが古い世代の更新で戻らないこと。`logout`・`block` の後は
  予約枠を使えないこと。再起動の後も既知の集合が同じこと。**異なる B の既知クライアント同士が競合しても、各 B が予約枠の
  取り分を得ること**。`nostrconnect://` で C が最初の応答を受け取れること。登録中・失効した端末の通知が拒否されること。
  同じ `op_id` の再送で状態が変わらないこと。上限に達しても block が解除されないこと。

### 4.5 端末の追加（ペアリング、端末間の E2E 経路）

```mermaid
sequenceDiagram
  autonumber
  participant D2 as 新しい端末 D2
  participant D1 as 既存の端末 D1
  participant S as rime-server
  Note over D2: 端末鍵 k2 と pairing_secret p（32 バイト）を生成
  D2-->>D1: QR: rime-pair: + PairingInvite（server、device_key K2、pairing_secret p）。サーバを通らない
  Note over D1: server が自分と同じか確認、利用者が追加を承認
  loop A と B
    D1->>S: POST /v1/enrollments（op_id、spec: reshare、source_pair、new_device_key K2、known_shares_digest）
    Note over S: 一覧をダイジェストと照合、一覧の版を登録に記録、reshare_commit（ε を先に拘束）
    S-->>D1: EnrollmentTicket（start: reshare、group_key、server_commitment、known_device_shares）
    Note over D1: 一覧を自分の控えと照合（欠けていれば中止）、ctx を組み立て reshare_device_start
    D1->>S: messages reshare_contribution（for_server = δ、秘密。sealed_for_new_device）
    Note over D1: SealedBox = seal_bundle(k1 → K2, p, ForNewDevice ＋ 権限ログの起点 TrustAnchor)
    Note over S: reshare_respond → pending、ServerToNewDevice
    S-->>D1: accepted（pair_id）
  end
  D2->>S: GET /v1/devices/self/enrollments（k2 で署名）
  S-->>D2: PendingEnrollments
  loop A と B
    D2->>S: GET /v1/enrollments/{id}/new-device
    S-->>D2: NewDeviceBundle（sealed_from_source、from_server = ε と S'、秘密）
    Note over D2: PairingSession.openBundle（封を開く → D1 由来の文脈を取り出す → 照合 → finish）→ 保存確認
  end
  Note over D2: 両方 active で端末が active。画面に「npub… のアカウントに追加されました」、push 購読
```

- QR 方式では `pairing_secret` は QR だけで渡るので、それで封をした箱を作れるのは QR を読んだ端末（D1）だけ。サーバは箱を読めず、
  すり替えられない。D2 の鍵は D1 に QR で、`δ` はサーバに、`ε` は D2 にだけ渡る（`crypto-spike.md` 4 章の前提 (a)(b)）。
- **D2 の照合（重要 12）**: D2 は文脈の中身を JS で解釈しない。`rime-wasm` の `PairingSession`（2.3）が、封筒を認証して
  開き、`ForNewDevice` から D1 由来の `EnrollmentContext` を取り出し（U1-a のアクセサ）、次を確かめてから
  `reshare_new_device_finish` を呼ぶ: `new_device_key` = 自分の K2、`enrollment_id` = 一覧 API で知った ID、用途 = その
  登録の用途、**A と B の二つの封筒の送り主（`sender_key`）とアカウントが同じ**（同じペアリングの同じ相手）、
  `group_key` が用途ごとに一つ。照合の結果（アカウント・A の公開鍵・送り主）を画面に出す。
- **一覧の版（重要 10）**: サーバは鍵ごとに一覧の版（端末の組を追加・失効するたびに +1）を持ち、登録の開始時の版を登録に
  記録する。有効化の確定（`mark_stored` のトランザクション）は「版が変わっていない」を条件にし、変わっていたら登録を
  取り消す（同じ古い一覧に基づく並行登録の二つ目が通らない）。これは同じサーバの中の食い違いを止めるだけで、悪意ある
  サーバに対する一覧の完全性には認証付きの履歴（端末が署名する追記型の台帳）が要る。**本番の前提で未達**（10 章）。
- 一覧（既知の端末検証点）: D1 は `DeviceList` から作り、自分がこれまでに見た検証点の控え（IndexedDB の
  `known_shares`、追記だけ）を欠かさず含むことを確かめる。新しく入った D1 は控えが空なので、過去の失効組を知らない
  （これも台帳が要る理由）。
- QR の有効期限は 10 分（D2 が `pairing_secret` を捨てる）。登録の期限は 15 分（`EnrollmentTicket.expires_at`）。
  A だけ確定して B が期限切れになったら、サーバは登録を取り消し、確定した A の組も失効させる（端末は `enrolling` のまま
  通常の端末にならない）。期限内なら D2 は残りを再開できる。
- **復旧キットの作成**（重要 7）も同じ流れで、D2 の役を**別オリジンの専用ページ**（`kit.` のオリジン）で行う
  （`crypto-spike.md` 8 章）。
  1. D1 が `new_device_kind: recovery_kit` で A と B の登録を始めると、サーバはキットの端末鍵ごとに**世代を一つ予約**する
     （アカウントの世代の数を一つ進めて、その鍵に結び付ける。同じ鍵の A と B の登録は同じ世代。並行して作った二つのキットは
     別の世代。応答を失って読み直しても同じ値）。
  2. キットのページ（D2）は `GET /v1/devices/self/enrollments` で、自分の鍵で認証した応答から `kit_generation` を受け取る
     （`enrolling` の鍵でも読める）。
  3. ページは A と B の `reshare_new_device_finish` を済ませ（組 ID はここで分かる）、A と B の `store_and_respond_async` を
     **並行に**始める。キット用の `AsyncShareStore` は、`write` で持ち分を下書きに置き、両方がそろったら最終ファイル
     （アカウント、キットの端末鍵と秘密、A と B の組 ID と持ち分、予約した世代）を一度に書き出して利用者に保存させ、
     利用者が**読み込み直したファイル**から `read` に答える。最終ファイルが保存確認の対象そのものになり、確認の後に
     ファイルを書き換えることはない。
  4. A と B の両方が active になったとき、その世代が `current_kit_generation` になり、古い世代のキットは次の規則で外れる。
- **キットの世代交代**（重要 2）: 新しいキットが active になったとき、一つのトランザクションで次を決める。
  - **交代を署名したキット自身**（復旧の後始末で、キットのページが新しいキットを作る場合）だけが**すぐに**失効する。
  - それ以外の `active` なキットは `revocation_pending`（72 時間、4.6）になる。ブラウザから作った交代では、これが旧キットの
    すべて。
  - **すでに `revocation_pending` のキットは、その `revocation_at` を変えない**（どの交代も猶予を縮めない）。
  - `current_kit_generation` = `active` なキットのうち最も新しい世代。復旧に使えるのは `active` なキットと、期限前の
    `revocation_pending` のキット（世代の新旧によらない）。
  - アカウントの `devices_changed` を送信待ちに記録する（全端末への配信は U4）。
  - **件数の上限**: 復旧に使えるキット（`active` と期限前の `revocation_pending`）はアカウントあたり 16 個まで
    （`rime_core::sync::MAX_RECOVERERS`。権限ログのチェックポイントが復旧に使えるキットを全部 recoverers に載せるため）。
    16 個あるときの新しいキットの登録は `rate_limited`（猶予中のキットがあれば最も早い `revocation_at` までの `retry_after_ms` 付き。猶予中のキットがなければ `retry_after_ms` は付かない。`kits.rs:40-81`。未完了の登録の枠も数える）。既存のキットはどれも復旧に使える。
  - **現役のブラウザの上限**: 現役のブラウザ端末はアカウントあたり 128 台まで（`rime_core::sync::MAX_BROWSERS` =
    `MAX_PUBLISHERS`。チェックポイントが現役のブラウザを全部 publishers に載せるため。キットの 16 個と合わせてメンバーは
    最大 144 = `MAX_MEMBERS`。API の封の総数の上限 `MAX_EPOCH_WRAPS`（1024）には十分収まる）。U3 は新しいブラウザ（端末の追加、キットからの復旧の新しい端末）の登録を
    開始時と有効化（T2）の両方で `rime_core::sync::admit(SlotKind::Browser, 占有, 端末鍵)` で照合する。枠は**端末鍵ごとに
    一つ**: 占有 = 現役の端末鍵と、受け付け済みで未完了の登録の端末鍵（重複なし）。同じ端末の A と B の登録、その再送、
    T2 は同じ一枠を使う（自分の枠があれば通り、なければ空きが要る）。最後の空きを予約した端末はそのまま有効化でき、その間に
    別の端末鍵が求めれば `conflict` で拒否する（メンバーの版を変える前に止める）。失敗・期限切れ・取り消しで枠を返す。
    キットも同じく `SlotKind::Kit`。上限で復旧するときは、先に失った端末を失効させる（`active` のキットは現役の端末として失効させられる。期限前の `revocation_pending` のキットは、先に自分の失効を取り消して `active` に戻してから）。並行登録は
    数える対象に未完了の登録を含め、有効化で原子的に再確認することで上限を越えない。
- **登録の数と期限**（PR #17、`crates/rime-server/src/store/enrollments/mod.rs:36-38`、`activation.rs:10`）: 登録の期限は発行
  から 15 分（移管待ちの取り込みは 4.2 のとおり `effective_at` + 24 時間まで延びる）。未完了の登録はアカウントあたり 16 件、サーバ全体で 256 件まで（超えると `rate_limited`）。メモリに持つ DKG・
  再共有のラウンドも全体で 256 件。保存確認の検証に失敗した回答が 5 回になると登録を閉じる（`enrollment_closed`）。
  再共有の開始時、既知の端末検証点の一覧が `MAX_KNOWN_SHARES`（1024）に達していると警告を出して `conflict` にする。
  追加端末の一方の組だけが確定した状態で再起動した場合は、反対用途の期限を確定済みの行に残し、期限が来ると通常の掃除で
  確定済みの組の墓標を作る。期限前に反対用途の登録を始め直したときは、その新しい登録の期限に従う。
- **取り消し**: 猶予中のキット K1 の失効を（K1 自身か現役の端末が）取り消すと、K1 は `active` に戻る。ほかのキットの状態は
  変えず、`current_kit_generation` は同じトランザクションで上の規則で決め直す（K1 より新しい `active` なキットがあれば、
  そちらのまま）。K1 は以後も復旧に使える。
- 受け入れ試験（U3）: 初めてのキット、ブラウザからの交代（猶予・取り消し・猶予中の旧キットでの復旧）、キット自身による交代、
  **K1 が猶予中に K2 が自身で K3 への交代を署名する場合**（K2 だけがすぐ失効、K1 の `revocation_at` は変わらない）、
  **その後 K1 から取り消して実際に復旧する場合**（K1 が `active`、current は K3 のまま、K1 で復旧できる）。

キット作成の供与・受取は各 origin の登録ロックを使う（3.1）。
登録済みのブラウザから最初のキットを作るには、別オリジンのキットのページで「最初のキットを作る・作り直す」を選び、
発行された招待コードを WebApp の「端末を追加する」に貼り付け、種類を「復旧キット」にして追加する。キットのページが
D2 として再共有を受け、ファイルを保存して読み戻す。登録済みのブラウザがキットを含む権限ログの世代を公開し、
キットのページがキット自身の鍵で検証できた時点で完了する。キットの持ち分と端末の秘密鍵はキットのページで扱い、
WebApp へは渡さない。ブラウザからの世代交代も同じ手順で行い、旧キットには上記の 72 時間の猶予がある。
登録済みのブラウザで「端末」を開くと、閉じる前に完了しなかった公開も再開する。一覧は確認済みの世代に含まれない
キットを「権限ログの公開待ち」と表示する。キットのページで確認が済むまでは保存したファイルを使わない。
キットのページを失くしたときは、WebApp の「このキットをやめる」で、待っている試みの A と B の登録をそれぞれ `cancel`
で閉じる（登録の ID で指すので、有効なキット・別の試み・追加中のブラウザには効かない。有効になった登録は `conflict`）。
閉じた登録の ID は、二度と有効にならない。片方でも閉じた試みは有効にならず、16 個の枠に空きがあれば、すぐに新しいコードを
追加できる（片方の組だけが確定したキットは、期限まで枠を一つ使う）。同じキットの鍵のための新しい登録までは止めない:
登録がすべて閉じた後なら、同じコードを別の画面で追加してキットを有効にできる。片方の組だけが確定しているキットには、
同じブラウザの端末鍵が、期限の前に閉じた側の登録だけを新しく始めることをサーバは許すが、WebApp の追加は A と B の両方を
始めるので `conflict` で止まる。このため WebApp は、待っている試みをアカウントと A・B の組の ID で見分け、別の試みの成否を
自分の結果として言わない。A と B の両方が先に有効になっていたら何も取り消さず、有効になったことを伝える。
やめた試みのファイルにも、キットの端末の秘密鍵と持ち分が入っている。同じ鍵のキットが後で有効になると、その秘密鍵は端末の
権限を持つので、秘密として扱い、一覧で確かめたうえで最後には削除する。新しいコードの鍵は別のものになる。
`GET /v1/devices` は、有効にならないまま登録がすべて閉じたキット（組が一つも無いもの）を載せない。片方の組だけが確定した
キットは、期限でその組が失効した後も、既知の検証点の一覧のために残る。WebApp は、失効の前は「片方だけ登録（使えません）」、
後は「未完了（使えません）」と表示する。

#### 4.5.1 ブラウザで QR を読む

D2 は上図の招待を表示し、D1 は WebApp の「QR を読む」を押したときだけカメラを起動する。
HTTPS のトップレベル画面で背面カメラを優先し、音声を要求しない。映像は端末内で処理する。
読み取り成功、取消、画面離脱、権限要求中の離脱のいずれでも、取得した全 track と worker を終了する。
読み取った文字列は既存の `pairingInvite(uri, api.origin)` で検査し、遷移・ログ記録・外部送信しない。
検査に成功しても、D1 の承認まで登録を始めない。拒否・カメラなし・使用中のときは理由を表示し、
同じ画面から「絵文字で照合する」を選べる。切替には次節の排他・取消手順を使う。

| 候補（比較した版）    | 配布物と保守                                                                                                                                                         | 本番 CSP とカメラ                                                                                                                                                                                       |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **jsQR 1.4.0 を選定** | Apache-2.0。dist/jsQR.js は約 257 kB（非圧縮）。上流は画素の復号を担当し、動画の取得・解放は WebApp が保守する。[上流 README・配布物](https://github.com/cozmo/jsQR) | 自オリジンの静的 worker に復号器をバンドルできる。BarcodeDetector を必要としない。                                                                                                                      |
| qr-scanner 1.4.2      | MIT。上流公称で本体と worker 合計約 59.3 kB（gzip 約 16.3 kB）。カメラ制御を含む。[上流 README](https://github.com/nimiq/qr-scanner)                                 | 同梱 worker は Blob URL から起動する。配布 JS を自オリジンに置いても、本番の `worker-src 'self'` ではこの経路を使えない。[1.4.2 の配布物](https://registry.npmjs.org/qr-scanner/-/qr-scanner-1.4.2.tgz) |

jsQR を import する worker をビルド時に独立した JS ファイルに出力し、
`new Worker(new URL("./qr.worker.ts", import.meta.url), { type: "module" })` の本番出力が同一 origin の
HTTPS ファイル URL を指すことを検査する。[Vite の worker バンドル](https://vite.dev/guide/features.html#web-workers)
インライン化、Blob、CDN は使わない。利用者の操作で
getUserMedia を呼び、video.srcObject のフレームから得た ImageData を worker に渡す。
版を固定し、ロックファイルの integrity、上流のリリース履歴、配布物と同梱コードの由来・ライセンス表示を確認する。
上表のサイズは配布条件が異なるため、採用 PR では同一の本番ビルド条件で worker を含む gzip 転送量を記録する。
iOS Safari 実機に本番ビルドと本番 CSP（apps/web/vite.config.ts）を適用し、ネイティブ検出器なしでの読取、
拒否後の明示的な SAS 切替、離脱後に許可応答が届いた場合を含む全 track の停止と worker 終了を確認する。

**実装の状況（I5）。** `apps/web/src/lib/camera/` に共通のカメラ部品（`scanner.ts`: 押した後にだけ
`getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false })`、全 track と worker の終了、
権限要求中に止められたときに後から届いた stream の即時停止、最初の検出だけを採る）と、jsQR 1.4.0 だけを
import する `qr.worker.ts` を置いた。worker は本番ビルドで `_app/immutable/workers/qr.worker-*.js`（約 131 kB、
gzip 約 47 kB、押すまで読み込まない）になり、`apps/web/scripts/check-qr-worker.mjs`（`pnpm build` の末尾）が
同一 origin の `{ type: "module" }` 指定であること、worker にインライン・Blob・data URL・外部 URL がないこと、
本番 CSP の `worker-src 'self'` を検査する。jsQR のライセンスは `static/THIRD_PARTY_LICENSES.txt` に置き、
読み取り画面から開ける。端末の追加（`/devices`）は読み取った文字列を `pairingInvite(text, api.origin)` で
検査して招待欄に入れるだけで、「追加する」まで登録を始めない。「絵文字で照合する」への切替は I4b まで出さない。
D2（`/join`）は招待を QR でも表示する（I5b）。`apps/web/src/lib/qr/render.ts` が qrcode-generator 2.0.4（MIT、
`createSvgTag` などの文字列出力は使わない）の module 表から SVG を `createElementNS` で組み立てる（`innerHTML` 等なし、CSP は不変）。
誤り訂正は M、余白は規格の 4 モジュールを SVG の内側に白で描き、色は常に白地に黒（ダークモードでも反転しない）。
招待の文字列とコピーは残し、期限（10 分）が切れると QR と文字列を画面から消す。実機（iOS Safari）の確認は上の項目のとおり C6 で行う。

#### 4.5.2 カメラなしの端末追加（SAS v1、HIGH_RISK 設計案）

D2 が SAS を選ぶと、Web は乱数で 8 桁の数字の照合コードを作り、そこから試行 ID（sid、16 バイト）を計算する
（[SAS-C 6 章](sas-code.md#6-sid-との関係)）。D1 は D2 に表示された 8 桁を入力し、同じ計算で同じ中継先を選ぶ。
**形は 8 桁だけ**（32 桁の sid は表示も入力もしない）。8 桁はその試行のメモリの中だけに置き、台帳・URL・診断・中継の API には
渡さない。sid は公開の宛先で、秘密ではない。8 桁なので**当てられることがある**。平常の稼働の前提（中継の処理と入口が一つ、
受け渡し場所の寿命が実時間でも 600 秒、入場から判定までの滞留が約 130 秒以下、試行の間に再起動が無い。
[SAS-C 4.3](sas-code.md#43-桁数ごとの到達の見積もり条件つき) の P1〜P4）の下の**見積もり**で、中継の上限を使い切る攻撃が
特定の試行に届く確率は約 0.027%（約 3,720 回に 1 回）。前提を外れたら、この数は保証しない。届いた相手は、試行への
割り込みと、照合の前に公開される情報（SAS-C 4.1 の表）を得られる。鍵が守られるのは、利用者が全 7 個を同じ順で、両方の画面で
見比べてから一致を押したときだけで、これはコードの長さによらない。
両者は自分のアプリで指定した origin を使い、次の規則で利用者が選んだ 1 試行だけを扱う。
前提は信頼できる両端末・アプリと、利用者が両画面を直接見比べられること（1 章）。
敵対的な中継でも、両端末の鍵・役割・試行をこの比較に結び付ける。中継の停止は防げない。

**両モード共通の試行管理（ブラウザの端末追加）。** D1/D2 はモードを選んだら、鍵の取得・生成と登録通信より前に
3.1 の `rime:device-write` を取得する。別タブの所有中は進行中と表示し、対応しない環境では開始しない。
所有者は一つの取引で世代、モード、役割、端末鍵、開始時刻、SAS の sid と枠を記録してから
QR セッションまたは SAS ハンドルを一つ作る。初期表示や再描画では新しい秘密を作らない。
応答・ボタン押下・暗号処理・署名と実送信（時刻補正後を含む）の直前に権限、世代、当該段階の期限を照合する。
チェックに DB 照会を使った場合は戻った後にも締切を判定する。すでに送信した HTTP の結果はサーバの認可と
4.5.3 の開始記録・再照会で扱う。WASM 保存の callback と durable op の操作は 3.2 の取引で照合する。
切替・取消・離脱は 3.3 の順序で旧世代を閉じる。QR の旧封筒や SAS の旧 sid の応答を新しい世代に渡さない。
新方式と再試行は両端末で利用者が選び、4.5.3 の条件を満たしてから登録に進む。

**試行の上限。** 同じプロファイル・origin で D1・D2 が共有する枠は、直近 24 時間に 3 回まで。秘密生成・コミット・通信より先に
sid の行と枠 1 回を同じ取引で記録する。D1 は最初の取得（時計合わせと中継の GET）へ進む。有効な `commit2` を受け取って
所有と照合の期限の検査を通り、`acceptSource` に入れば、例外でも消費は確定する。
[SAS-C 8.2](sas-code.md#82-d1-の枠の返し方c2設計の約束の変更) の三つの起点（読み取れた pairing GET の 404、
読み取れた 429 が最後の失敗で次の送信が照合の期限に入らない、要求自身の時間切れまたは接続の失敗）では、D1 は先に
最初の取得の終端を固定し、同じ有効なリースの取引で一致する sid の行と枠 1 回を一度だけ返してから、リースを解放する。
照合の期限は送信と照合への進行を止める。返却の確定はリースの期限・所有と利用者の中止に従う。確定できなければ枠を使ったままとする。
D2 と、返却の条件に当たらない D1 の枠は開始から 24 時間で戻る。再起動、別タブ、モード・sid・端末鍵の変更で枠を戻さない。
記録できない場合や時刻が記録より戻った場合は開始を止める。消費した sid は当該プロファイル・origin の
ペアリング履歴に保存し再使用を拒否する。D2 は再試行ごとに新しい乱数から照合コードと秘密材料を生成し、D1 も新規に参加する。
D2 の新しいコードの sid がその履歴と重なるときは、記録の取引の中で別のコードに作り直す。
固定された独立の候補対を q 組比べる場合の偶然一致の上界は q/2⁴²。3 組を順に照合するなら約 6.8×10⁻¹³、
同じ 24 時間内の両側 3 候補すべての組合せを数えても 9/2⁴²。これは信頼できる時計・端末と全 7 個の目視比較、
ローカル履歴を保持した 2 プロファイルについての値。別プロファイル、サイトデータ削除や日をまたぐ試行にはそのまま適用しない。

参照版は [Matrix Client-Server API v1.13 の m.sas.v1](https://spec.matrix.org/v1.13/client-server-api/#short-authentication-string-sas-verification)。
同仕様の accept が start と応答側の一時鍵を hash commitment で拘束し、その後で鍵を開示する順序、
HKDF、確認後の鍵 MAC、64 個の絵文字表を参考にする。rime は両者が先にコミットし、
既存の secp256k1 端末鍵と封筒に接続する独自プロトコル。Matrix の端末とのワイヤ互換性はない。

**固定するバイト列。** H は SHA-256。F(fields...) は各フィールドの「バイト長 u32 big-endian、値」
を順番に連結する。文字は UTF-8、鍵・nonce・sid・hash はデコード後の生バイト。
B = F("rime/sas/v1", "add-browser", URL.origin の HTTPS ASCII 表記, sid)。

**受理する origin。** 各端末は、アプリで選んだ URL に対しブラウザが返す `URL.origin` を渡す。SAS
は下記の形式に完全に一致する ASCII 1024 バイト以下の入力を受理し、そのバイト列を B に使う。
入力の正規化や、異なる綴りの同値扱いは行わない。
I4d-3 の Web では、SAS と現行 HTTP 認証の両方が受理する HTTPS origin でのみ照合を開始する。
IPv6 リテラルは SAS の暗号入力では受理される。現行の HTTP 認証（`rime-api/src/auth.rs`）と
サーバの公開 origin 設定が IPv6 リテラルを受理しないため、Web の端末追加の対象外とする。

- 形式は `https://` にホストと省略可能な `:port` を続ける。ポートは先頭に 0 のない
  10 進数の 1〜65535 で、既定の 443 は省略する。userinfo、末尾のスラッシュやパス、
  クエリ、フラグメント、大文字、空白は拒否する。
- ドメインは小文字 ASCII の LDH ラベルをドットでつなぐ。各ラベルは 1〜63 バイトで、
  ハイフンを先頭・末尾に置けない。ASCII の `xn--` ラベルを含めて受理する。
  最後のラベルが数字で始まるホスト（`0x` で始まる数値表記を含む）は IPv4 として検査する。
  IPv4 はドット区切りの 10 進 4 組で、各組は 0〜255 を余分な先頭の 0 なしで表す。
- IPv6 は角括弧で囲み、8 個の 16 bit の片を WHATWG のホストシリアライズ規則で表す。
  各片は小文字 hex の最短表記とし、長さ 2 以上で最長のゼロの連続を一つだけ `::` に圧縮する。
  同じ長さの連続が複数あれば最初を圧縮する。IPv4 埋め込みアドレスも hex の片で表す。
  [WHATWG URL の Host serializing](https://url.spec.whatwg.org/#host-serializing)
- ブラウザの `URL.origin` が返す場合でも、末尾ドット付きのドメイン、アンダースコア付きのホスト、
  ポート 0、および数字で始まる末尾ラベルを持つ非 IPv4 のホストは製品の契約から除外する。

i は役割の固定 ASCII 文字列 "D1" または "D2"。Ki は各自の端末公開鍵、Ei は試行ごとに
独立に生成する一時 secp256k1 公開鍵（ともに既存 DeviceKey と同じ even-y の x 座標 32 バイト）。
ri は独立した秘密乱数 32 バイト。P1 = F("D1", K1, E1, r1, account_id の wire 文字列)、
P2 = F("D2", K2, E2, r2)。Ci = H(F("commit", B, Pi))。受け手は型、長さ、点の妥当性、
鍵の重複（端末・一時の 4 鍵すべて）、自分の役割と sid を検査する。未知版・余剰フィールドは拒否する。

1. D2 → D1 **commit2(C2)**。D1 は C2 を一度だけ固定して **commit1(C1)** を返す。
   D2 は C1 を固定してから **open2(P2)** を送る。D1 は C2 を再計算・照合して初めて
   **open1(P1)** を送る。D2 も C1 を照合する。開示後に選べる入力を残さず、
   同じ試行で別の相手・コミット・nonce を受け直さない。
2. T = H(F("transcript", B, C2, C1, P2, P1))。各端末は自分の一時秘密鍵と相手の E から
   ECDH の x 座標（32 バイト）を求める。HKDF-SHA256 の Extract(salt=T, IKM=x) から
   Expand(info=F("rime/sas/v1", label), length=n) で独立に出力を得る。
   label は "emoji"（6 バイト）、"mac/D1"、"mac/D2"、"pairing-secret"（各 32 バイト）。
   すべて固定値でネゴシエーションしない。
3. emoji の先頭から MSB 順に 6 bit ずつ 7 個（42 bit、末尾 6 bit は捨てる）を取り、
   それぞれを Matrix v1.13 の SAS emoji 表の 0〜63 に直接対応させる。重複も順序も保持する。
   画面には番号、絵文字、同表の意味に対応する短い名前を併記し、読み上げも同順。
   端末名や中継から届いた表示文字列を比較に使わない。「両方の画面で 7 個すべてが同じ順」
   と「違う・中止」を両方に出し、一致は既定選択にしない。
4. 各端末は**自身で一致を押した後だけ** confirmi = HMAC-SHA256(mac/i, F("confirm", T, i))
   を送る。相手役割の鍵で全 32 バイトを定数時間照合する。先着の相手 MAC は保留できるが、
   押下の代用にしない。自分の一致と相手の有効 MAC がそろった端末だけが pairing-secret 出力を
   p として使用できる。D1 は固定した K2、account_id について、下記 4.5.3 で選んだ用途だけを登録して seal する。
   D2 は同条件がそろうまで箱を開かず、両方とも sender_key = K1、account_id = P1 の値を
   既存の openBundle の検査に加える。封筒・登録 ID・保存確認・有効化は上図のまま。
   絵文字や sid から p は作らない。
5. 各端末の開始から 10 分を照合のローカル上限とする。中継も D2 の作成から 10 分で閉じる。
   ローカル期限到来または中継の終了が分かった時点で、新しい確認の受理・発行を止める。
   ローカル期限は単調経過時間と壁時計の早い方で判定し、スリープや再送で延長しない。
   不一致、異なる再送、順序違反、不正 MAC はその世代を中止する。同じ段階の同一バイト列は状態を進め直さない。

**消去の範囲。** core は開示前の nonce と開示バッファ、ECDH の出力、導出した MAC 鍵と index、
p などを `Zeroizing` で保持し、対応する値の破棄時に消去する。一時鍵は k256 の鍵型の破棄に従う。
HKDF/HMAC のライブラリ内部の一時状態には明示的な消去がなく、残課題とする。

| 各端末の状態                    | 許す操作・引き渡すもの                                                                                                                                                                                                                                                                 | 締切・中断時の扱い                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 照合中                          | 開示の検証後に同じ 7 個を表示する。先着した有効な相手 MAC は一つだけ保留する。                                                                                                                                                                                                         | ローカル照合期限内だけ。自身が一致を押さずに中止したら、自分の MAC を発行せず試行ハンドルを破棄する。                                                                                                                                                                                                                                                      |
| 自分は一致、相手 MAC 待ち       | confirm_local は送信用の公開値（sid・役割・kind・MAC）を一度だけ作る。最初の POST の応答を失っても同じメッセージを新しい HTTP 認証 nonce で再送する。相手の確認も再取得できる。                                                                                                        | 上記の 10 分以内。中継の受領応答は相手の確認にならない。取消通知は best effort とし「この端末で中止」と表示する。すでに送った MAC は撤回できない。                                                                                                                                                                                                         |
| 自分の一致と相手 MAC 検証が成立 | 双方の条件を満たした**各端末**で一回だけ finish。確認の公開値だけを再送用にメモリに残し、A/B 専用ハンドルに p、役割、K1/K2、account_id、世代を移す。残りの試行状態を破棄する。再送で finish し直さない。                                                                               | 公開値の再送は中継・ローカル照合期限まで。片方だけ成立しても相手の期限を延長できない。以後の登録処理はこの端末の finish 時点から最長 15 分。                                                                                                                                                                                                               |
| A/B 引き渡し                    | D1 は同じ世代・用途ごとに開始・寄与それぞれの op_id と一つの登録 ID を固定し、同じ登録だけを再送する。D2 は自鍵で一覧を取得し、用途ごとに一意な登録の封筒を認証し、認証後に ID を固定する。期待する K1・アカウントを core の finish 前に照合する。同一用途に複数候補があれば中止する。 | 自端末の finish + 15 分と各登録の expires_at の早い方まで seal/open・保存確認を許す（D1 はチケット、D2 は一覧で期限を取得）。初回の箱にもこの締切を使い、SAS 成立後には QR の inviteUntil を適用しない。照合時と同じ単調経過時間・壁時計の早い方で判定し、追加・再取得で期限を延ばさない。                                                                 |
| 取消・期限切れ・再読込          | 世代の暗号ハンドルと再送用 MAC の保持を終了する。D1 は開始した未完の登録を取り消し、D2 は restartPairingState で自鍵の状態を照会し、放棄した pending 登録を取り消す。開始応答を一度も得ていない場合を含め、4.5.3 の片付けが終わるまで次の登録を開始しない。                            | 通信不能時はサーバの登録期限での取消後に再照会。保存済み A は pin の ID で active を確認し、保存した share の用途・groupKey・pairId を検証した場合だけ保持する。A が未確定なら残りを取り消して新規登録へ。状態不明・保存内容の不整合では停止する。保持した場合でも B は新たに明示した試行で同じ K1・アカウント・B の groupKey に拘束し、B だけを登録する。 |
| A/B 完了                        | D2 が両用途の持ち分を保存・読み戻して保存確認を通し、通常端末の active を照会して完了を表示する。                                                                                                                                                                                      | ハンドルと試行を閉じる。片方向の MAC 配信や A 単独の保存で端末追加完了を表示しない。                                                                                                                                                                                                                                                                       |

**中継 API の追加案。** 現在の enrollment は K2 が決まった後に始まるため、登録前の短命な
メールボックスを別に用意する。D2 が署名して PUT /v1/pairings/{sid}（commit2）、
active の D1 が署名して同じ sid の messages に commit1 を POST（最初の D1 に固定）。
以後は参加した端末鍵だけが署名して messages に POST、または GET で確定順に読み直せる。
commit1 書込み前の D1 は sid の指定で commit2 のみ取得可。D2 の初回署名は未登録鍵で検証し、
登録権限を付与しない。各メッセージは kind と unpadded base64url の値一つ（上記の C、P、MAC、
cancel は空）、各 role/kind は一回。署名鍵と開示された同役割の K は一致必須。同一再送は
冪等、異なる再送は拒否。1 件 1 KiB、作成と参照にレート制限、作成後 10 分で削除。
無い sid への GET・POST は 404 で、当てずっぽうの照会が生きた試行に届く見込みは SAS-C 4.3 の見積もり（列挙できないとは言わない）。
サーバが見るのは sid、参加鍵、公開後の P、コミット、確認 MAC、時刻と通信元。
絵文字、一時秘密鍵、p、映像、封筒の平文は送らない。悪意ある中継に対する順序・期限・鍵の検証は端末自身が行う。

| 脅威                                   | 拒否または回復の条件                                                                                                                                                        |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 中継がそれぞれ別の鍵を差し込む         | 両側の全入力を開示前に固定する。1 回の独立した試行で偶然一致は 2⁻⁴²。サーバが選んだ再試行や並列の比較候補を端末に受け入れさせない。                                         |
| 絵文字の取り違え・一部だけの比較       | 7 個を同時に番号・名前付きで表示し、違いが一つでも中止。自動一致、途中省略、サーバ経由の見本を認めない。                                                                    |
| 反射・再送・別 origin/登録への貼り替え | sid、origin、役割、K と E を T に拘束し方向別 MAC を検証。封筒は既存どおり enrollment_id にも拘束する。                                                                     |
| 一方だけが一致・確認が片方向で消失     | 相手 MAC がなければ登録開始・開封を禁止。有効な両 MAC が一方にだけそろった場合は同一メッセージの再送を許す。D1 の登録が残っても D2 の保存確認を代行できず、期限で取り消す。 |

**実装境界とレビューゲート。** core に `SasAttempt::start_recipient`、
`accept_source`（自分の端末鍵・origin・sid、D1 は account_id と C2）、`receive(SasMessage)`、
`emoji_indices() -> [u8; 7]`（開示確認後のみ）、`confirm_local()`、`finish(self)` を設ける案。
状態違反はエラー。送信用メッセージだけを外へ返す。finish は役割ごとの認証済みハンドルを返す。
wasm は同じ遷移を公開し、D1 ハンドルには `sealBundle`、D2 には相手とアカウントを固定した
`PairingSession.openBundle` 相当の開封専用 API を提供する。SAS ハンドルは QR の invite() を公開せず、JS に p の取り出し口を設けない。Web は recipient.ts、
reshare.ts の A/B 処理を再利用し、QR 文字列への再符号化を経由しない。

実装開始前に Codex の HIGH_RISK 暗号計画レビューで、鍵の後選び、別試行の並行実行、
片側だけの開示・確認、MAC の反射を両役割から検討し、リーダーが判定を記録する。
実装 PR は (1) core/wasm と独立実装で突き合わせる固定ベクトル（C、T、7 index、方向別 MAC、
p、既存封筒の往復）、(2) 中継と rime-api/api-types の型・認可・期限、
(3) Web のカメラ・SAS と 4.2 の案内に分ける。各段で改変・順序違反・中止後の再利用・
別タブでの同時開始、既使用 sid、上限後の再読込、切替後の旧確認・封筒を負の試験にする。
確認 POST の応答消失・片方向切断・10 分直前の成立（照合期限後・登録期限内に初回開封）・登録期限超過・A 保存後の中断も検証する。ベクトルには
account_id の 64 桁小文字 hex、F の長さ、ポートを含む origin 正規化、even-y x-only の境界、役割差し替え、
同一再送と値が異なる再送を含める。最後に QR と SAS の両経路で A/B の保存確認まで検証する。

**実装の状況（I4a）。** `rime-core::sas` と `rime-wasm` に一試行の暗号状態機械と、
照合済みの端末鍵・アカウントに束縛した通常 A/B の封筒を実装。D2 は検証済み P1 の K1 と
account_id を finish の引き渡しに固定し、箱の送信元と認証済みの平文を再共有の確定前に検査する。

**実装の状況（I4b 中継）。** sid は 16 バイトを表す 32 桁の小文字 hex。
`PUT /v1/pairings/{sid}` は `commit2`、`POST /v1/pairings/{sid}/messages` は残りのメッセージを
`{"kind":"…","value":"…"}` で受け付け、成功時は 204 を返す。同じバイト列の再送は新しい HTTP nonce で署名する。
`GET /v1/pairings/{sid}/messages` は 200 で `{"expires_at":…,"messages":[{"role":"d2","message":{…}},…]}`
を返す。role は `d1` または `d2` で、送信側は署名鍵で決まる。GET も署名し、本文は空。
中継の応答はキャッシュ不可。GET/POST は、期限切れ、未知の sid、アクセス権のない署名鍵に 404 を返す。
中継は `commit2` → `commit1` → `open2` → `open1` を順に確定し、以降はどちらの確認も受理する。
取消後に新規に受け付けるメッセージはもう一方の取消だけ。同じメッセージの再送は引き続き冪等。
各要求の本文上限は 1 KiB。writer が初回作成から 600 秒で受け渡し場所を閉じ、行とメッセージを副 DB から削除する。
期限直前に送った PUT が受け渡し場所を作り直さないよう、削除後は sid のハッシュとその削除期限を
HTTP 署名の鮮度窓の 2 倍（現在は 120 秒）だけ保持する。この間の PUT/POST/GET は 404。
墓標には鍵なしの SHA-256 を使う。8 桁を総当たりすれば墓標から sid は分かるが、sid は公開の宛先で、墓標に鍵や
アカウントは無く、保持は最長 120 秒。その後の sid の再利用は、Web の既使用 sid の履歴で防ぐ（別のプロファイルが偶然同じ
コードを選ぶことは防がない。生きた試行か墓標と重なれば、作成は 404 か 409 で終わる）。
Web は期限後の再送・再署名を止める。
最新の署名時刻は中継の writer でも確認する。期限の掃除・送信元の上限はサーバーの保管運用に記載する。

**実装の状況（I4c core・WASM）。** core の `AttemptId` はすべての SAS 入力境界で全ゼロを拒否する。
`start_recipient_recorded` / `startRecipientRecorded` は新しい sid を生成し、呼び出し元の記録処理の
成功を待ってから秘密材料を生成し、ハンドルと commit2 を返す。Web はこの入口を使わない（下の SAS-C C3）。

**実装の状況（SAS-C C3）。** D2 の Web は 8 桁のコードを作って sid の記録と枠の消費を一つの取引で確定し、その後の処理と検査を
通ってから、`startRecipient(key, origin, sid)` で秘密材料を作る（順は [SAS-C 8.1](sas-code.md#81-d2-の手順c3)）。core が origin を
検査するのは記録の後なので、Web は記録の前に `checkSasOrigin` で検査する。`checkSasOrigin` が受ける origin は core も受ける。
作成が 404・409・429 なら、その理由の文で終わる。新しいコードを自動では作らない。

**Web で実装する項目（I4d）。** 記録処理は新しい sid の既使用検査・記録と試行枠の消費を同じ
トランザクションで行う。Web は試行の上限・世代・期限を管理し、再送用メッセージを期限まで保持する。
Matrix 絵文字・名前の表示、中継の呼び出し、B 専用の封筒と pin の入力を接続する。
変更は (1) 3 章の書き込み口・版移行・既存の書き手と境界試験、(2) QR の共通試行管理・旧登録の片付けと
B の再試行、(3) 同じ試行管理に SAS の画面・中継・締切を接続する順に分ける。(1) で旧入口を残さず、
(1) と (2) を揃えた版を最初の v5 配備とし、実 WASM・実サーバーの QR を通してから SAS を有効にする。

**実装の状況（I4d-3）。** Web の SAS は QR と同じ登録ロックを取り、sid とその開始枠を
同じ v5 の取引で記録してから照合を始める。各端末が手元で一致を押し相手の MAC を検証した後、
WASM の封筒専用ハンドルで通常の登録に進む。照合は 10 分、登録はその端末の照合成立から
15 分と各登録の期限まで。絵文字は端末で計算し、順序と短い名前を表示する。
同じ D2 鍵の受け渡し場所の上限は中継側で 2 件。取消済みの場所も期限までは数える。
Web は作成 PUT の実送信前に、sid の記録に最新の公開開始時刻を記録する。PUT の結果が不明な場合もこの記録を保持する。
Web は枠を記録する取引で、同じ origin・D2 鍵の直近 12 分（寿命 600 秒と署名鮮度窓の 2 倍 120 秒）の
公開開始の印を確認し、2 件以上なら通信や枠の消費の前に止める。枠の記録の後に照会が失敗し、
PUT の準備まで進まなかった試行は、24 時間の枠で扱う。作成の PUT が 429 を受けた時点で
照合を終了する。画面は端末内の記録による待機と中継からの作成制限を区別し、QR の招待コードで追加する経路も案内する。
照合の失敗の表示は検証できたことだけを言う（5 章の L73）。公開開始の印の前の失敗（署名・記録・検査）は端末の中で
準備を終えられなかったと言い、印の後に時間切れや読めない応答で終わった作成は、中継が受け付けたかを確認できていないと言って
新しい照合コードと QR の経路を案内する。同じ試行の先行する作成がこの状態のまま、後の署名・記録の失敗や時計合わせの失敗で
終わるときも同じ案内にする。401 の後の時計合わせ（`GET /v1/server`）の応答は受け渡し枠の状態として表示しない。
時計合わせの失敗と言うのはその要求の通信の失敗だけで、原因を区別できない例外は作成を完了できなかったとだけ言う。
中継の拒否は読めたエラー応答だけで、値の不一致は端末での相手の値の検証の失敗だけで表示し、この端末の確認・完了の処理の
例外は照合を完了できなかったとだけ言う。

#### 4.5.3 QR・SAS 共通の旧登録の片付けと B のやり直し

片付けは 3.3 の権限と締切の下で行う。開始前の記録には最大 ts と対象を残すので、片付け中に
通信が途切れたり永続解放が失敗したりしても、再取得した所有者が旧世代の記録を引き継げる。
既知 ID だけを取り消し、照会後の一覧に新しい ID が含まれても旧世代の対象に追加しない。
D2 は認証できた封筒の登録 ID を保存確認前に旧世代の候補として記録する。D2 で旧世代への所属が不明な pending は
一括取消せず、新鮮な一覧で閉鎖または期限経過を確認するまで新規登録を止める。
遅着チケットは同じ所有期間内の片付け権限と締切が残る場合だけ旧 op_id の記録に反映できる。
解放後の応答は捨て、次の所有者は保存済みの最大 ts と状態照会に従う。
D2 は A の保存確認を送る前に、認証済みの K1・K2・アカウント・A/B の組と登録 ID・anchor を保持候補として確定する。
A のサーバ確定後に応答が消失した場合も、この候補と読み戻した A の持ち分を使って pin を再構成する。
D1 は固定された K2 と期待する A/B の組 ID がすべて active になったことを確認して完了とする。
無関係な端末の active や、対象 K2 の pending が消えたことだけでは完了としない。

**開始要求の結果が不明なとき。** D1 は A/B の各開始 POST を送る前に、origin、K1、K2、account_id、
試行世代、用途、開始 op_id と署名の ts を IndexedDB に確定する。非秘密の片付け用記録はハンドルとは別に残す。
同一 op_id の再署名（時刻補正後の HTTP 再試行も含む）ごとに世代が開いていることを確かめ、送信前に
最大の ts を更新する。チケットを得たら対象 op_id に登録 ID と expires_at を記録し、寄与の受理後は pair_id も保存する。
世代を閉じたら旧要求のキューを止め、旧開始 POST を再送・再署名しない。遅れて届いたチケットはその op_id の
片付けにだけ使う。照合時の公開 MAC の冪等再送とは扱いが違う。未達だった開始 POST は、再送すると新規登録になるためである。

- **登録 ID が判明**したら D1 は自分が開始した未完登録に既存の cancel を送る。D2 は自鍵の pending 一覧で旧世代に関連づけて保存した ID を確認し、
  その登録を取り消して一覧を再取得する。cancelled または閉鎖済みを確認する。active との競合は下の
  A/B 状態を確認するまで保留する。取消の応答を失ったら同じ ID の取消を再試行できる。
- **ID が不明**なら、新しい照会 API は設けず、最後に署名した `ts + 60 秒 + 900 秒` を過ぎるまで
  D1 は同じ K2 の次の開始を保留する。60 秒は HTTP 認証の MAX_SKEW_SECS、900 秒は登録の最大寿命。
  全用途の未解決要求の上限の最大を使う。
  この上限には**登録を書き込む writer 内でも署名の鮮度を再確認してから期限を決める**ことが必要。
- 期限判定は新鮮な GET /v1/server の server_time（キャッシュ不可）で行い、時計逆行・通信不能・状態不明は待機。
  D1 は期限経過後に同じアカウントの DeviceList を再取得する（登録の期限掃除を通る）。D2 は自鍵の pending 一覧を
  再取得し、旧登録の残存を許さない。未登録 K2 で一覧が unauthorized のときは、それだけを閉鎖の証拠にせず、
  D1 の全開始が上記の取消または期限で解決し、DeviceList に K2 がない場合に新規候補とする。D1 は D2 の一覧を代理照会しない。
  開始前の記録が一件でも未解決であれば、別タブやモードを変えた同じ K2 の登録にも進まない。
  期限待ちは旧登録を取り消せない場合の経路であり、保持中の A の期限もその間に切れ得る。

- **未登録の受取鍵の明示的な取消。** D2 に関連する登録の記録が一件もなく、未紐付けの予約鍵で pending 一覧が
  401 を返す場合は、その鍵と予約を取り消せる。予約と関連する操作の状態を照合してから解除する。
  遅れてサーバに届いた開始は D1 が最大署名時刻とサーバの状態から解決する。D2 に登録の記録がある場合は照合を続ける。

**実装の状況（I4b 中継）。** 開始に HTTP 署名の ts を渡し、登録 writer の同じ now で
`|now − ts| ≤ 60` の判定と新規チケットの `expires_at = now + 900` の計算を行う。
認証後に行列で鮮度を失った開始は 401。範囲内の冪等再送は既存チケットの期限を返す。HTTP の形・認可は既存どおり。

**通常の「端末を追加する」から再開する条件。** 旧世代を閉じ、新しい QR の承認または新しい SAS の相互確認を
済ませてから、D1 は固定した account_id の DeviceList で K2 を照会し、次の用途を決める。
D2 は自分の pin と保存済み share を用いて独立に判断する。

**保持 A の照会。** D1 は DeviceList で K2 と既知の A の組を検査する。A だけ active の D2 はまだ
`enrolling` なので DeviceList を使えない。D2 は検証済みの保持候補または pin の A 登録 ID に対し、
K2 で署名した `POST /v1/enrollments/{id}/messages` の `storage_challenge` を送る。
再読込の候補採用時、B が未到着の待機中、B の保存確認直前に照会する。
A 自身の保存確認が進行中ならその判定が終わってから照会し、同じ A に同時に challenge を発行しない。

| D2 の対象 ID 付き照会結果                                   | 扱い                                                                                                                                                                                                 |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `active(pair_id)` が候補と一致                              | 認証済みの K1・アカウント・ID が対応し、同じ PairId の保存スロットを読み戻して用途 A・groupKey・pairId が一致したときだけ pin に採用または保持し、B を続ける。                                       |
| `enrollment_closed` または `not_found`                      | 同じ origin・K2・保存済み A 登録 ID への正規の応答で対象 A の閉鎖・消失を確定。B 専用世代を閉じ、比較して pin を解除し、既知の未完 B を片付ける。                                                    |
| `storage_challenge`（pending）                              | A は未確定。B 専用に進めず、候補・pin と保存内容を失効扱いにしない。当該 A の現行世代で保存確認するか、旧世代なら既知 ID の片付けと再照会を待つ。照会で得ただけの challenge への保存回答は送らない。 |
| 通信不明、認可失敗、一般の `conflict`、応答や保存値の不一致 | A の閉鎖の証拠には使わず、B を止めて候補・pin と持ち分を保つ。端末全体の失効は 3.3 の専用照会に委ねる。                                                                                              |

pending ではこの照会もサーバ上で challenge を発行し得る。登録ロックを持つ D2 の現行世代（再開時は照合用の新しい世代）
だけが、対象 A ID と世代に束縛した公開 body の durable op を用いる。一回の照会に一つの op_id を割り当て、同じ照会の
再送・再署名は同世代・期限内だけに限る。新しい状態の照会では新しい op_id を使い、完了時はその行だけを消す。
照会を終了し、旧要求を再送しない場合は、結果が不明でもその行を比較削除できる。照会で発行された challenge は
保存確認に使わず、候補・pin・持ち分は新しい照会で状態を確かめるまで保持する。
閉鎖後は旧 op を送らず、片付け権限で対象行を比較削除できる。

| D1 が確認した状態                                                                                | 今回開始する用途                                                                                                                      | D2 が受け入れる条件                                                                                                                              |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 新規 K2、または enrolling のブラウザで active の組がない                                         | 新規 A/B。各用途を送信前に記録する。                                                                                                  | 保持すべき A がなく、同じ新世代で認証された A/B がそろうこと。                                                                                   |
| enrolling の K2 に active A が一つ、active B はなく、A の pair_id が同じ D1 の旧世代の記録と一致 | 旧 B の閉鎖を確認してから B だけを開始する。通常入口でも offerDevice の A/B 並列呼出しをせず、signer の offerReshare を一回だけ使う。 | pin の A の登録が今も active、保存した A の用途・pairId・groupKey が一致し、新しい B の送り主・account_id・B の groupKey が pin と一致すること。 |
| すでに A/B とも active、失効済み、相反する状態、旧記録欠落                                       | active なら D2 で保存を確認して終了。それ以外は停止して状態を再照会する。                                                             | 保存または認証の不整合をその場で別用途の登録に切り替えない。                                                                                     |

B だけの封筒は既存の SealedBox の**認証される平文**に専用の型タグと固定長 32 バイトの保持 A の pair_id を持たせる
（通常の平文に含まれる ForNewDevice と TrustAnchor も保持）。D2 の core は pin の有無で期待する平文型を決め、
B 専用のときだけタグ・A の pair_id・上表の条件を照合してから B を finish する。通常の A/B 用の箱との相互流用、
未対応の型タグ、余剰バイトを拒否する。サーバの一覧の食い違いがあっても、どちらか片方の用途判断だけで
新しい B と古い A を組み合わせない。外側の API 型、QR 招待、SAS のコミット対象は共通のまま。

**実装の状況（I4c core・WASM）。** 通常の箱の認証済み平文は `"rime" ‖ 17 ‖ 1`、
B 専用は `"rime" ‖ 18 ‖ 1 ‖ 保持した A の pair_id (32 バイト)` で始まる。
両方に続く本体は `u16 big-endian の長さ ‖ ForNewDevice ‖ TrustAnchor`。
D2 は `PairingPin::verify` で、認証済みの照会で active を確認した A の登録 ID・pair_id と、
読み戻した端末 share の用途・pair_id・groupKey を照合してから pin を渡す。
QR の `createWithPin` と SAS の `finishWithPin` はこの pin をセッションに固定し、以後は
B 専用の型タグ、保持 A の pair_id、K1、account_id、B の groupKey を確認してから再共有を確定する。
SAS では相互確認済みの K1・account_id と pin の一致も引き渡し時に確認する。
一覧からの用途選択、A の有効性の再照会、失効した試行の終了と片付けは I4d の Web が担う。

保持中の A は旧 B の期限（4.5 の「登録の数と期限」）に従う。D1 は新しい B の開始直前、D2 は上記の照会で B の待機中と保存確認の直前に再確認する。
A の閉鎖・失効が確定した場合は B 専用の試行を閉じて未完 B を片付け、失効した pin を外す。利用者が新しく選んだ
試行で、失効した端末鍵なら D2 に新しい鍵を作り、新規 A/B から始める。照会不能や pin 不一致だけで A を捨てない。

**受入試験。** QR・SAS の通常入口で、開始が未達／サーバで成立して応答だけ消失の両方について、
送信直後の取消と再読込、認証後に writer へ遅れて到達、期限直前・直後、旧チケットの遅着を試す。
閉じた世代の開始再送がゼロで、既知 ID の取消または期限と状態の確認前に新しい登録を送らないことを検証する。
保存済み A が有効なら A の新規 POST はゼロで B のみが完了すること、保持期限切れなら新規試行が必要なこと、
pin・用途タグ・保持 A の ID が食い違えば B を保存確認しないことを確認する。時計の巻戻し・タブ停止復帰で期限が延びず、
GET で以前の照合メッセージを再取得しても登録を二重に始めないことも試す。
A の保存確認の応答を失い D2 の DeviceList が拒否されても、認証済み ID の照会と保存値から B だけ再開できることを確認する。
B が一度も届かず A が閉じた場合、pending 応答、通信不能、不一致を独立に試し、後三者で pin を解除しない。
照会の再署名や durable op を保留したまま世代を閉じ、遅着が新しい pin と op に影響しないことも確認する。

**実装の状況（I4d-2a）。** QR の通常入口では、登録ロック内で供与側が開始 op_id・署名時刻の最大値・
チケット・受理された組を記録する。受取側は封筒を認証した登録だけを旧世代の対象として記録する。
終了時は試行の Writer を先に失効させ、同じロックで最大 20 秒の片付け専用 Writer に切り替える。
再開・取消時の一覧は状態の証拠に使い、一覧に現れただけの登録は取り消さない。
確定した閉鎖の対象を照合して片付け、組の有効化を確認できた供与側の再送用の行も比較して削除する。
片付けの通信や保存に失敗した場合は記録を残してロックを解放する。復旧キットの供与では画面を離れても有効化待ちの登録を維持する。
ID 不明の開始は、新鮮なサーバ時刻が署名の上限を過ぎてから
同じアカウントの一覧を読み直す。新しい開始はそれまで保留する。
保持 A の再試行は下記 I4d-2b を参照。

**寄与応答の消失からの復帰（I4d-2a+）。** 供与側は組 ID が未記録で取消が `conflict` の場合、
元の供与鍵で署名した `GET /v1/enrollments/{id}/status` で、記録済みのチケットを照会する。
照会は読み取り専用で、供与元が有効なブラウザ向け再配布の登録が active の場合に既存の `Active` 応答を返す。
登録が見つからない場合と、照会できる登録に該当しない場合は同じ `not_found` を返す。
供与側は取得した組 ID を新鮮な `DeviceList` の同じアカウント・受取先・用途の active の組と照合し、
一致した登録の再送用の行だけを比較して削除する。照合の根拠が揃わない場合は供与側の記録を保持する。

**実装の状況（I4d-2b）。** QR の通常入口では、D2 は A/B の認証済み候補を世代に束縛してから
保存確認を送る。再読込時は A の登録 ID を指定して照会し、同じ組の持ち分を読み戻して検証できた場合に
保持 pin へ昇格する。旧 B の片付け後、D2 はその pin を固定した新しい招待を出す。D1 は旧 B の閉鎖と
同じ受取鍵の active A を確認し、自分の試行歴の A と一致した場合だけ B を開始する。
B の封筒は保持 A の組 ID を含む。D2 は待機中と B の保存確認前に A を再照会する。
照会は対象と世代を持つ durable op を使う。応答を確認できない場合も、終了した照会の行だけを比較削除する。
次の照会は新しい op_id で行い、画面は状態を確認できていないことと照会を続けていることを示す。
不明な応答では A の候補・pin・持ち分を保持する。対象 A の閉鎖を確定した場合は B 専用世代を終了し、
対応する候補と A の持ち分を比較して片付ける。既知の旧 B を片付けた後で、利用者は新規 A/B を選べる。
完了の identity は A/B の保存値を同じ端末の有効な組と照合して確定する。
起動時、保存済み identity を持つ端末の一覧照会が 401 または 403 になった場合は、
自端末の失効を通知の照会で確認できた場合だけ失効と表示する。確認できなければ、予約がある端末は追加の再開に戻し
（旧版で保存した A だけの候補を含む）、予約のない端末は一覧照会のエラーを表示する。
試行歴のうち結果が確定して期限を過ぎた行は、新鮮なサーバ時刻と照合し、保持 A の根拠を残して
削除する。試行歴が空になった対象の時刻行も同じ取引で削除する。

**実装の状況（I4d-3）。** SAS も同じ開始・寄与の記録、保存確認、保持 A の照会、
試行歴の整理を使う。片付けの対象は登録の記録から決まり、sid の履歴は再使用を防止するため保持する。

3.5 の旧 v4 停止・転送排出の確認記録と切替ゲートは未実装で、整うまで v5 の本番配備を保留する。

### 4.6 失効（重要 8）

ブラウザへの自己失効の適用は 3.2・3.3 の失効取引で行う。ほかの端末への失効要求は引き続き利用できる。

```mermaid
sequenceDiagram
  autonumber
  participant D as 端末（操作する側）
  participant S as rime-server
  participant X as 失効させる端末
  D->>S: POST /v1/devices/{X の鍵}/revoke
  Note over S: 一つのトランザクションで: X の組を revoked（Registry）、ServerEnrollment::revoke、<br/>サーバ持ち分・その組の登録の δ・ε・pending を削除、X をソースとする未完了の登録を取り消し、<br/>X のリースを閉じる（再配信の契機）、一覧の版 +1、X の鍵を revoked に、<br/>X の購読と版を送信待ちの行に控えてから（PushTarget::Snapshot）購読を無効に
  S-->>D: RevokeDeviceResponse（state、effective_at、revoked_pairs）
  S-->>X: PushMessage revoked（account_id、device_key = X）
  X->>S: GET /v1/devices/self/revocation（X の鍵で署名。失効した鍵に許す唯一の要求）
  S-->>X: RevocationNotice（revoked_pairs）
  Note over X: revoked_pairs に挙がった PairId のスロットだけを compare-and-delete
```

- **書く順序（実装、PR #17）**: 通常の端末・組の失効では、上のトランザクションは主 DB のもので、その前に `local.db` に**墓標を先に確定**する。端末・組の
  判定は墓標を照会するので、主 DB への適用が終わる前でも失効は効き、署名・ECDH・登録の確定も writer 上で墓標を再確認する。
  主 DB への適用に失敗したときは、同じプロセスの後続の失効要求・ジョブの保守処理・起動時に再試行し、適用済みの墓標は
  再計上しない。A の移管やキット自身の世代交代の複合処理は別の順序で、先に intent を書き、主 DB と墓標の適用記録を確定してから
  `local.db` の ratchet を進める（4.2、`docs/server-storage.md`）。失効の通知の送信は U4 の担当。
- push の通知は**削除の指示ではない**。`device_key` が自分の現在の鍵と違えば無視し、同じなら認証付きの照会で失効を
  確かめ、`RevocationNotice` に挙がった組のスロットだけを消す。同じブラウザで再登録した後に古い通知が届いても、新しい
  端末鍵・新しい組（別の `PairId`）は消えない。
- 子の組には連鎖しない（`crypto-spike.md` 5 章）。まとめて止めるときは端末ごとに失効させる。
- ブラウザ端末の失効は現役の端末ならどれからでもすぐにできる（自分自身も）。
- **復旧キットの失効は遅らせる**: ブラウザ端末からのキットの失効と、ブラウザから作った新しいキットによる世代交代（4.5）は
  `revocation_pending` になり、72 時間後に効く（`revocation_at`、`RevokeDeviceResponse.effective_at`）。
  - 通知: 猶予の開始と取り消しで、サーバはアカウントの `devices_changed` を送信待ちに記録し（`enrollments/kits.rs:230-250`）、アカウントの現役の全端末への `PushMessage::DevicesChanged` の配信は U4 が担当する（今はキューに積むまで）。端末は
    `GET /v1/devices` を取り直し、猶予中のキットを利用者に示す（「キットの失効が 3 日後に効きます。心当たりがなければ
    取り消してください」）。
  - 猶予中の権限（4.1 の認可の表）: キット自身は `revocation_at` より前なら、復旧（4.7）、自分の失効の取り消し、
    自分の即時の失効ができる。ほかのブラウザを全部失った所有者もキットだけで取り消せる。現役の端末も取り消せる。
  - 期限の端: サーバの時刻が `revocation_at` 以上になったら失効として扱い（遅延した要求も拒否）、失効の手順（下）を走らせる。
  - **版の動き**（PR #19）: 猶予の開始・取り消しが進めるのは `DeviceList` の版（端末一覧の版）だけで、権限ログの**メンバーの版**は
    動かない（開始時に次の世代を作る必要はない）。メンバーの版が +1 になるのは、期限到来の失効（または即時の失効）を主 DB に
    適用するとき。期限直後は版が変わるので、旧世代での新規の**追記**は HTTP 200 の `rotation_required { member_version }`（4.4.5）を返し、古い版の候補の**ステージ・公開**は候補の版の照合で 409 `conflict` になる（`store/sync/mod.rs:128-156,208-235`、`staging.rs:42-50,265-271`）。端末は 409 を受けたら版を取り直して新しい候補を作る。成功済みの同じ `op_id` の再送は保存した応答を返す
    （`devices.rs:463-476`、`store/sync/mod.rs:128-155`）。
  - **ジョブのリース**（PR #18、`docs/server-storage.md` のジョブの節）: キットが猶予に入ると、その時点で対象のリースを閉じる。猶予の
    終了・キット自身の即時の失効・キット自身が起こした世代交代でも、失効の確定と同じトランザクションでリースを閉じる。A の移管では
    旧 A に結び付いたリースを閉じ、B だけに結び付いたリースは続ける（`kits.rs:101-126`、`jobs/mod.rs`）。
  - キット自身の鍵による失効（復旧の後始末）と、世代交代を署名したキット自身の失効はすぐに効く（ほかのキットの猶予は
    縮めない、4.5）。
    これで「盗まれた端末がキットまで失効させて復旧を塞ぐ」には 72 時間かかり、気付ける。**「キットで戻せる」は、キットが
    `active` か、`revocation_pending` で期限前のときに限る**。
- ログ・再試行キュー・バックアップに残る値の期限は `docs/server-storage.md` が定める（バックアップは 30 日、旧ラップ鍵は回転後 30 日の重なり、移管用の封筒は 4.2。10 章）。

### 4.7 復旧（全端末を失ったとき、重要 9）

```mermaid
sequenceDiagram
  autonumber
  participant K as キットのページ（別オリジン）
  participant N as 新しい WebApp ウィンドウ（D2）
  participant S as rime-server
  Note over K: 利用者がキットのファイルを読み込む
  K->>S: GET /v1/devices（キットの鍵で署名）
  Note over K: アカウント・キットの鍵・A と B の組 ID・世代がファイルと一致し、キットが active か期限前の revocation_pending か確認
  K->>N: WebApp の /recover をトップレベルで開く
  N->>K: PairingInvite（オリジン・相手ウィンドウ・nonce を相互確認）
  K->>S: reshare（A と B）
  N->>S: 保存確認 → 両方 active
  K->>N: 検証済みの権限状態と先頭に結び付いた委任
  N->>S: 公開ログ鎖を検証して最新の先頭まで追いつく
  N->>K: 同じ先頭の状態と委任を WebApp の IndexedDB に保存済み
  K->>S: 先頭を再確認してからキット自身の鍵で即時失効
  N->>S: 新しい世代を公開
  Note over K,N: 置き換えキットの作成では N が D1、別オリジンの K が D2
```

- キットの記録（サーバ）: アカウント、キットの端末鍵、A と B の組 ID、世代、状態。キットのファイルにも同じものを入れ、
  読み込み時に `DeviceList` と照合する。A だけ・B だけ・別アカウント・失効済み・期限を過ぎた猶予中のキットは拒否。古い
  世代のキットでも、`active`（取り消された後など）か期限前の `revocation_pending` なら使える。
- **ウィンドウと秘密の境界**: N の鍵、持ち分、権限ログは WebApp オリジンの IndexedDB に保存する。ウィンドウ間では固定オリジン、
  相手ウィンドウ、一回限りの nonce を照合して `postMessage` で招待と検証済みの権限状態・委任を渡す。K の端末鍵と持ち分は
  キットオリジンに留まり、再共有はサーバ経由の封筒を使う。N は接続の確認後に `window.opener` を切る。
  K と WebApp の `/recover` はどちらもトップレベルでのみ動作する。N はフレーム内では IndexedDB を開かない。
- 途中で止まった復旧（A だけ確定）はキットのページから再開する。期限内なら A を保持し、B をやり直す。期限切れでは
  4.5 と同じく取り消す。キットの失効後に止まった場合は WebApp の復旧ページで利用者が再開を選ぶ。
  WebApp とキットは各 origin の 3.1 の登録ロックを取得してから新規開始や再開を行う。別のウィンドウが保持中なら
  進行中と表示し、登録に触れない。復旧の予約と引継ぎは 3.2・3.3 に従って別のウィンドウでも再開できる。
- **ブラウザの登録枠が満杯の場合**: K は登録が競合で拒否されたとき、同じアカウントの端末一覧で枠の使用状況を照合する。
  上限に達した可能性があれば、照合した現役のブラウザから失った端末を利用者が選び、明示的に確認してから失効させる。
  K が期限前の猶予中なら先に自分の失効を取り消し、`active` に戻ったことを確認する（4.5）。枠が空いたら、K から
  WebApp を開き直して再共有を続ける。
- **権限ログの引き継ぎ**: キットはメンバーなので（4.4.5）、キットのページはキットの鍵で `GET /v1/sync/keys/self` と
  `/v1/sync/records/after/{seq}` と、チェックポイントの断片・封を読み、4.4.5 の「読み取りと検証」の手順で最新の
  チェックポイントとそれ以後の記録を検証して新しい端末に渡す（同じ端末の中、JS/WASM）。K は最初の照会と引継ぎの生成で
  開封・照合済みの署名持ち分から得た B を使う。N は最新の先頭が K の先頭と一致すること、委任の署名・発行権、引継ぎの
  仮記録と確定済み状態の B が再共有で確かめた B と一致することを検証してから、確定前の状態を保存して応答する（5.8.1）。
  K は応答した先頭と最新の先頭を再確認してから自己失効する。先頭が変わったら、K が有効なうちに引き継ぎを作り直し、
  保存済みの引き継ぎを差し替える。N の有効化後はメンバーの版が変わるので、他端末が追記を進めるには N の封を含む
  チェックポイントの公開が先に必要になる。その場合 N は自分の封から最新状態を読み、権限・取り消し・消費を引き継いで
  K の失効に対応する世代を公開する。ログや引き継ぎの検証が止まった場合は 5.8.1 に従う。
- **置き換えキットの完了**: 4.5 のファイルの保存・読み戻しと A・B の確定に続けて、N が新しいキットをメンバーに含む世代を
  公開する。K が新しいキット自身の鍵で最新の封を開いて検証できた時点で、ファイルを利用できると表示する。公開や
  検証に失敗した場合は未確認のファイルとして扱い、同じキットの手順を再試行できる。
- **始められなかった復旧**（`apps/web/src/lib/ui/recovery-start.ts`）: 復旧は、キットに何かを求める前に端末の鍵を保存する。
  失敗したときにこの保存を読み、鍵が無いと確かめられたら、再開のボタンは出さず、何も保存していないことと、キットのページから
  やり直すことを言う。読めないときと、別のウィンドウで復旧が進んでいるときは、再開のボタンを残す。
- **失効をまだ知らないブラウザの復旧**（`own-revocation.ts`）: 復旧のページは、断られたとき（`forbidden`・`unauthorized`・
  `conflict`）だけ、保存した鍵で自分の失効をサーバに尋ねる（`GET /v1/devices/self/revocation`）。サーバの答えで失効を確かめたら、
  その記録を残し、同じ復旧を新しい鍵で続ける。失効していないとき、答えが無いとき、ほかの失敗のときは、保存を変えない。
  再開だけのときは新しい鍵にせず、端末が失効したことと、キットのページから始めることを言う。
- **復旧の続き**（`apps/web/src/lib/ui/components/RecoverySteps.svelte`）: 復旧したブラウザの `/recover` は、失くした端末の
  失効 → 新しいキット → 残りの準備（Safari のタブではホーム画面の Rime の追加とタブの失効、ほかでは通知とつないだアプリの確認）を、
  この順に一つずつ開く。失効が先なのは、失効させるまで、失くした端末が署名・承認も、このブラウザの失効もできるため。
  この端末のほかに有効な端末とキットを一覧に出し、どれも選んでおかない。失効は「端末」と同じ確かめと送信
  （`device-revocation.svelte.ts`）を使う。「すべて手元にある」の答えは、一覧を読み直して、見ていたものと同じ端末・同じ状態の
  ときだけ保存する。一覧を読めない・古いときは、そう言い、この答えを受け付けない。答えるまでホームと「端末」に知らせを出す。
  読めたとみなすのは、このページを開いた後に読めた一覧だけで、前のページから残っている一覧では答えも保存もしない。
  この答えを押した後の読み直しは、通信の上限（12 秒）より少し長い 15 秒まで待ち、読み直していることを言う。その間も失効はでき、
  失くした端末を選んだら、待っていた答えは取り下げる。
  一覧と失効は、保存した答えの読み取りを待たない（読めるまでは、まだ答えていないとみなす）。答えの保存が約 6 秒応答しなければ、
  保存できたかは分からないと言ってボタンを戻し、この画面だけで次の段へ進む（保存できていなければ、知らせは残る）。
  ほかに有効な端末もキットも無くなれば、たずねずに次の段を開く。確かめの窓は、名前・種類・追加の日時・鍵の先頭で端末を
  名指しする。このブラウザ自身のシートは開かない。失効した端末は、だれが失効させたかが一覧から分からないので、時刻だけを言う。
  どの段かは一覧と答えから決め、段そのものは保存しない。答えの後に加わった端末は、ふだんの端末の管理で扱う。
  タブの端末の失効は、このタブが権限ログを読み、有効な端末とキットのすべてが今の世代のメンバーだと確かめてから勧める。
  新しい端末は、ほかの端末が公開する世代で初めて許可を受け取るので、渡せるのがこのタブだけのうちに失効させると、許可を
  読める端末が無くなる。確かめられない間とログを読めないときは勧めず、タブを開いたままにするよう言い、5 秒ごとに確かめ直す。
  先に失効させてしまった場合も、保存した新しいキットで、そのタブのブラウザにもう一度復旧すれば、加えた端末は追加し直さずに
  許可を受け取る（`early-tab-revocation.integration.spec.ts`）。失効を勧めるのは、タブの端末より後に加わった
  ブラウザがあるときだけ。前からあるブラウザは、失くしたものや壊れたものでありうる。権限ログが示すのは、その鍵に許可を
  渡したことだけで、今も署名できることではない。確かめた結果は、その時の有効な端末とキットの組についてだけ使い、一覧の組が
  変わったら、確かめ直すまで勧めを引っ込める。時刻は秒までなので、同じ秒に加わったものは後とみなさない。前からあるブラウザ
  だけのときは、ホーム画面の Rime の加え方を出したまま、もう一覧にあって署名できるなら、その Rime からタブの端末を失効させ
  られると言う（もう一度復旧した後は、ホーム画面の Rime のほうが古い）。ホーム画面の Rime がどれかは一覧から分からないので、
  失効を勧めるときは加わったブラウザの名前を出し、その中に
  無ければ先に加えるよう言う。
  既知の限界:
  - **失効までの間**: 復旧の開始から失効が確定するまで、失くした端末は今までどおり署名・承認ができ、新しいブラウザを先に
    失効させることもできる。失効しても、それまでの署名・許可・つないだアプリ・その端末が追加した端末は残り、その端末に
    保存済みの内容は見られうる（4.6 のとおり、子の組にも連鎖しない）。
  - **ほかの画面からの失効**: 許可が渡る前でも、加えた端末の「端末」のページからタブの端末を失効させることはできる。
  - **答えはこのブラウザだけ**: 答えは復旧した端末鍵に結び付けて、このブラウザの `meta`（`recovery-answered:<origin>`）にだけ
    置く。ほかの端末（後から追加したホーム画面の Rime を含む）は、答えたかどうかを知らず、知らせも出さない。
  - **他人の手にあるキット**: 一覧にあるキットの失効は 72 時間後に効き、その間はキットを持つ人が何度でも取り消せ、復旧にも
    ブラウザの失効にも使える（4.6）。画面は、すぐ止まるとは言わず、効く時刻はサーバの返答（`effective_at`）で言う。猶予の間に
    もう一度頼んでも期限は変わらないので、「失効する」は出さない。
  - **保存がまったく応答しないとき**: 一覧の読み直しも端末の保存を読むので、終わらない。前に読んだ一覧からの失効はできるが、
    一覧を確かめられないので、次の段へは進めない。`/recover` を直接開いたときは、復旧したブラウザかどうかを読めず、続きの段を
    出せない（アプリを終了して開き直す）。
    「端末」のページも、一覧が古い・読めないときの決まりを同じにする（`list-reading.svelte.ts`）。読めない間は、状態を
    「最後に読めたとき」のものとして出し（キットの猶予の知らせも、そう断って残す）、キットの失効の取り消しとキットの数を出さない。
    失効（どの状態でも頼める）は出す。
- **配備**: キットの静的 HTML にはハッシュベースの CSP を含める。キットの配信元と WebApp の `/recover` を配信する
  HTTP レスポンスに `Content-Security-Policy: frame-ancestors 'none'` を追加する。この指示は HTTP ヘッダーで設定する。
  WebApp オリジンは Web Locks を利用できるセキュアコンテキストで配信する。
  最初のオリジン照合にはウィンドウ間の接続が必要なので、接続前に両ウィンドウを分離する COOP や `noopener` の設定は避ける。
- キットも失っていれば復旧できない（サーバは半分しか持たない）。
- 結合試験（U3・U9・U10）: 部分成功の再開と期限切れ、B の通信往復を含む復旧（復旧後に NIP-46 の要求を一件処理する）、
  一覧と異なる世代・失効済み・期限に達した猶予中・別アカウント・用途違いのキットの拒否。有効な旧世代のキットの成功、
  復旧中に他端末が追記したときの再確認と引き継ぎの差し替え、二つのウィンドウでの排他、登録枠が満杯のときの
  端末の失効と再開、復旧後の旧組の拒否も確認する（`crypto-spike.md` 8 章）。

## 5. 端末側の NIP-46 処理（U5 と U8 の境目）

**画面の共通の決まり（L73）。** 画面は、検証していないことを言い切らない。自分の操作について検証できた事実だけを
言い切り、検証できないときは「確認できていない」と言って、続ける操作（再開・再試行）を残す。ほかの操作の結果や、
記録・保存が無いことで穴埋めしない。許可の今の効力（有効・止まっているなど）は、操作の通知では言わず、検証済みの
一覧（スナップショット）の値で示す。
シート・中央の窓で操作するときの閉じたときの文（シートを閉じる≠ページを閉じる）と URL の規則は
[`ui-sheets.md`](ui-sheets.md)（UI-S0）。

### 5.1 権限と確認

SW は claim 後に要求イベント（ID・署名・宛先 B・送信者 C）と claim を検証し、B の ECDH 部分点を検証して復号する。
4.4.4.1 の `bind_request` で代表を確認し、権限ログを最新にして 4.4.5 の論理要求の重複を照合する。追随は既存の
再公開の規則に従う。新規要求は block・logout・未接続、明示的な拒否、
構文と必須条件の検査、下表の毎回確認と条件付き許可、連続署名の制限（5.7）の順に評価する。L17 の再照合と追記、
`authorize` を通してから A の署名・ECDH を開始する。既存の A の署名は 4.4.3 の照合を通して使う。

| 依頼                                                | 最小           | 基本（既定）   | 広め           | 確認と自動処理の条件                                                                                                              |
| --------------------------------------------------- | -------------- | -------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `sign_event` 1・6・7・16・1111                      | 確認           | 自動           | 自動           | 投稿・リポスト・リアクション・コメント。一種類ずつ追加・取消可                                                                    |
| `sign_event` 20・21・22・1063・30023                | 確認           | 確認           | 自動           | 画像・動画・ファイル情報・長文。一種類ずつ追加・取消可                                                                            |
| 0・3・5・62・10000・10002                           | 毎回確認       | 毎回確認       | 毎回確認       | プロフィール・フォロー・削除・アカウント消去の依頼・ミュート・Relay 一覧。62 は対象 Relay または全 Relay への依頼であることを明示 |
| 17375・7375・7376                                   | 毎回確認       | 毎回確認       | 毎回確認       | ウォレット情報・トークン・使用履歴                                                                                                |
| 22242 (NIP-42 AUTH)                                 | Relay 別       | Relay 別       | Relay 別       | アプリ×Relay URL ごとに初回確認。「今後自動」はその Relay に限定                                                                  |
| 27235 (NIP-98 HTTP Auth)                            | ホスト別       | ホスト別       | ホスト別       | 安全側の HTTP メソッドはアプリ×ホストごとに初回確認。破壊的なメソッド・NIP-86 の Relay 管理は毎回確認                             |
| 24242 (Blossom)                                     | 条件付き自動   | 条件付き自動   | 条件付き自動   | 短期の get・upload・list は自動。delete、長期、認識できない操作は毎回確認                                                         |
| 9734 (Zap 依頼)                                     | 確認           | 確認           | 確認           | このアプリは今後自動を選択できる。金額と相手を表示し、金額が省略されているときは毎回確認                                          |
| 30078 (NIP-78 アプリデータ)                         | d 別           | d 別           | d 別           | 最初に使う d を確認し、記録済みのアプリ×d は自動。他アプリに結び付いた d は毎回確認                                               |
| 13・10050・他人宛ての `nip44_encrypt`               | DM 承認        | DM 承認        | DM 承認        | 13・10050 は毎回確認。暗号化は下記の相手別の承認。10050 は受信先を変えることを表示                                                |
| 1059 (gift wrap)                                    | 毎回確認       | 毎回確認       | 毎回確認       | ユーザー鍵で署名すると送信元を隠せないと警告                                                                                      |
| A による 24133、未対応メソッド                      | 拒否           | 拒否           | 拒否           | アプリの許可や確認でも通さない                                                                                                    |
| 上記以外の署名                                      | 確認           | 確認           | 確認           | 未許可は確認。通常の署名として一種類ずつ追加・取消可                                                                              |
| 自分宛ての `nip04_*`・`nip44_*`                     | メソッド別     | メソッド別     | メソッド別     | 相手公開鍵が A と完全一致。初回確認の後、同じアプリ・メソッド・A だけ今後自動にできる                                             |
| 他人宛ての残りの暗号メソッド                        | 相手別         | 相手別         | 相手別         | 初回確認。明示したアプリ・メソッド・相手鍵に限り、警告の再確認を経て今後自動にできる                                              |
| `connect`                                           | 範囲を選ぶ     | 範囲を選ぶ     | 範囲を選ぶ     | テンプレートを利用者が選ぶ。`nostrconnect://` は接続を確認するとき、bunker URI は URI を作る前（4.4.7。貼り付けた後の確認はない） |
| `get_public_key`・`ping`・`switch_relays`・`logout` | セッション制御 | セッション制御 | セッション制御 | 接続後の制御。logout は狭める操作なので既存の終了手順へ                                                                           |

- 表の「自動」は接続時に展開する署名 kind、「条件付き自動」は要求の条件を毎回検査する共通ルール。「確認」は
  「今回だけ／このアプリは今後自動／拒否」、「毎回確認」は「今回だけ／拒否」。期限を延ばすことで自動許可は得られない。
  通常 kind と Zap の追加は個別 kind の許可として保存する。未知の kind のラベルは「未登録の種類 (kind N)」。
  一括許可・数字入力・範囲編集の UI は設けない。従来の明示的な範囲は通常 kind に限り有効とし、上表の特別ルールに
  優先させない。旧版で 9734 の範囲や単独許可があっても、Zap として改めて確認する。
- `perms` と `connect` の第 3 引数は同じパーサで扱う。ASCII の `method[:argument]` をカンマで区切り、
  外側の空白を除去する。先頭の 64 項目、入力 2 KiB まで。署名は既知の kind の単独指定だけを自動付与候補へ
  写像する。未知・不正・範囲は候補から落とす。種類の無い `sign_event` は「種類の指定なし」と読み、既知の kind を名指しした項目が
  ほかに無ければ、選んだテンプレートの署名 kind をそのまま残す（t508。前は空になっていた）。未知の kind の項目は書かれて
  いないものとして扱うので、種類の無い `sign_event` と並んでいても「種類の指定なし」のまま。テンプレートより広がることは
  ない。対応暗号メソッドは初回確認として説明し、DM の読み取りの許可は `perms` では付かない。
  確認画面に「アプリが求めた操作」と「選んだテンプレートで許可する操作」を表示。申告があれば表の自動署名 kind との
  積集合を付与し、申告なしなら表のテンプレートを展開する。空文字は申告なしで、空でない入力から有効な項目が
  得られなければ積集合は空。共通ルールと接続の制御には影響しない。展開後の権限を保存し、テンプレートを更新しても
  既存許可を増やさない。
- **62**。少なくとも一つの有効な `relay` タグを要求する。複数の Relay を指定したときは対象を表示し、
  `ALL_RELAYS` があれば全 Relay の対象として表示する。欠落・不正な対象は拒否する。
  [NIP-62](https://github.com/nostr-protocol/nips/blob/master/62.md)
- **22242**。空 content、単一の有効な `relay` と空でない単一の `challenge` を要求する。不正・重複・欠落は拒否。
  Relay URL の正規化は 4.4.6 の宛先と共通（wss のみ、ユーザー情報とフラグメントを拒否、既定ポートを除き、
  ホストと URL 全体を正規化しパス・クエリを保持）。「接続先の照合」はこの形の検査と、アプリ別に承認した URL との
  完全一致を指す（L25）。Rime はクライアント自身の WebSocket 接続先と challenge の発行元を観測できない。
  NIP-46 の受信 Relay とクライアントが AUTH する Relay は別に選べる。Rime からタグの URL に接続する必要はない。
  [NIP-42](https://github.com/nostr-protocol/nips/blob/master/42.md)
- **27235**。空 content、単一の絶対 HTTP(S) URL `u` と大文字の HTTP トークン `method`、現在時刻から 60 秒以内の
  `created_at` を要求する。ユーザー情報、フラグメント、重複・不正タグは拒否。`payload` があれば単一の SHA-256 hex を
  要求する。自動許可は HTTPS の GET・HEAD・OPTIONS、かつ `payload` なしに限る。その他のメソッド、平文 HTTP、
  `payload` あり、既知の Relay エンドポイント（承認済み AUTH の URL または NIP-46 の Relay URL と HTTP(S) に
  対応付けて一致）は毎回確認。NIP-86 は `payload` を必須とするので、この条件で管理要求を捕捉する。
  Rime から URL にアクセスせず、HTTP の実行内容や管理メソッド名を推測しない。許可キーのホストは正規化した ASCII の
  hostname と実効ポート。URL と method を確認画面・詳細通知に出す（5.3）。
  [NIP-98](https://github.com/nostr-protocol/nips/blob/master/98.md)、
  [NIP-86](https://github.com/nostr-protocol/nips/blob/master/86.md)
- **24242**。単一の `t` と `expiration` を必須とし、期限は Unix 秒の整数で補正済み API 時刻より未来。
  期限切れ・不正・重複は拒否。get・upload・list は残り時間と `expiration - created_at` がともに 300 秒以下なら自動。
  それ以外は毎回確認し、操作・期限・server タグの対象（未指定なら「すべてのサーバー」）を表示する。
  [BUD-11](https://github.com/hzrd149/blossom/blob/master/buds/11.md)
- **9734**。単一の相手 `p` を照合する。金額は `amount` の正の整数 millisats を桁落ちなく表示し、重複・不正値を拒否。
  省略時は「金額の申告なし」を表示して毎回確認。金額と相手は詳細通知にも出す。この許可は Zap 依頼への署名に適用する。
  [NIP-57](https://github.com/nostr-protocol/nips/blob/master/57.md)
- **30078**。UTF-8 で 1〜256 バイトの単一の `d` を照合する（イベントの値を一字も変更しない）。キーはアカウント内の
  `(A, d の正確な UTF-8 バイト列)`。未登録を「今回だけ」または「今後自動」で承認すると `decision` で最初の紐付けを仮予約し、成功時に同じ位置で
  C へ確定する。「今後自動」を選んだときだけアプリ×d の自動許可も確定する。未解決の予約とぶつかった後続は、最新ログと outcome を再照合してから判断する。先着の失敗・閉鎖
  で予約を捨て、先着が成功したら他アプリの依頼は競合と表示し毎回確認。競合の単発承認で所有先を変えない。
  空の `d` は毎回確認、欠落・重複・長さ超過は拒否。logout・block で自動処理を無効にするが、他アプリが後から
  同じ d を自動で書き始めないよう所有先の記録は残す。再接続後は同じアプリでも自動処理を再承認する。
  30078 の復号は自分宛ての初回確認の規則。NIP-46 の復号要求には kind や d がないため、Rime は復号権限を
  d 別には制限できない。自分宛ての復号を今後自動にするときは、そのアプリに他の自分宛てデータも渡り得ることを表示する。
  [NIP-78](https://github.com/nostr-protocol/nips/blob/master/78.md)
- **テンプレートの既定（t508、オーナーの決定 2026-12-22）**。URI を作るときも `nostrconnect://` を承認するときも、「基本」を
  はじめに選んでおく。何を確認なしで署名するかを、進む前に画面に書く。「最小」も選べる。すでにある接続の許可は変えない。
  ブロックを解除するときの範囲は、一度止めたアプリなので「最小」から始める。
- **DM の読み取り（t508、オーナーの決定 2026-12-22）**。アプリごとに一つの許可 `decryptAll`（4.4.5.1）。NIP-17 の gift wrap は
  一通ごとに相手の鍵が変わるので、相手ごとの許可では確認が終わらない。ON の間は、上の表の相手別・メソッド別によらず、
  そのアプリの `nip44_decrypt`・`nip04_decrypt` を確認なしで通す。古い DM と、自分宛てに暗号化したデータも読める。
  自分宛てのデータにウォレットの鍵・トークン・接続の文字列があれば、読んだアプリは Rime の署名なしで残高を使える場合が
  ある。ON にする前の警告に、このことも書く。
  暗号化と署名は変わらない。はじめは OFF で、接続アプリの詳細で警告を読んだ後にだけ ON にできる。テンプレート・`perms`・
  bunker URI では ON にならず、新しくつなぎ直すと OFF から始まる。取り消しは狭める記録なので L17 に従い、どの端末でも
  次の要求から効く。取り消しても、アプリがすでに読んだ内容は取り戻せない。
  ON にすると、相手を決めた復号の許可はこの許可にまとまる。だから OFF にすると、どの相手の分も確認に戻る。まとめることは、
  ON にする前の警告に書く。二つの端末の操作が重なって両方が残ったときは、片方の取り消しで「もう片方でまだ読める」と書く。
  自動の復号・暗号化の応答も、署名と同じく、送る直前に最新の許可でもう一度判断する。もう自動で許されないなら、結果を渡さず
  `permission_changed` を返す（4.4.5.2）。
- **暗号**。4 メソッドを独立させ、他人宛てはアプリ・メソッド・相手鍵の組だけ許可する。今後自動にはその相手との
  内容がアプリに渡り得る旨を表示して明示的に再確認する。NIP-44 の他人宛て暗号化は DM として表示する。
- 「今回だけ」と「拒否」は承認対象の論理要求にだけ効く。恒久許可は `decision.effect.grant` を仮記録して
  4.4.5 の完了条件で有効化する。アプリ別設定で許可を一件ずつ取り消せる。確認を出した後の狭める変更は L17 に従う。
  既存の同一操作に対する短時間の再送規則は 4.4.5.3 に従い、新規操作や別スコープへ拡張しない。
- **実装の状況（I3b-2a・I3b-2t）**。アプリ別設定（`routes/clients`、`lib/ui/client-permissions.ts`）の操作:
  版 2 の kind ごとの OFF、DM の読み取りの OFF、相手ごとの暗号の取り消しは `restrict` の `revoke_scope`（狭める記録なので L17 の位置が進む）、
  広げる変更（kind ごとの ON、DM の読み取りの ON、版 1 の編集で減らないもの）は `approve_session` の `reauthorize`（表示時の権限・接続の位置と、
  仮記録より後の狭める記録が無いことを仮記録と確定の両方で照合）。旧版から持ち越した範囲は、範囲の中の通常の kind を
  一覧に出して一つずつ OFF にでき、大きな範囲は要約とまとめての取り消しを出す。
  そのほかの合計の許可が減る変更（版 2 の範囲のまとめての取り消し、版 1 の「詳しく設定する」で減らす編集）は 2 段の縮小
  （I3b-2t）: 表示時の権限・接続のままなら `restrict` の `revoke` を書いて L17 の位置を進め、残す許可があれば
  `reauthorize` で承認し直す。承認し直しの基準は自分の `revoke` の確定位置で、仮記録・確定のどちらの条件付き追記でも
  それより新しい狭める記録が同じアプリにあれば止める（後から来た取り消しが勝つ。許可は取り消したまま）。この操作に
  よる残す許可の付与は、承認し直しの確定で行われる（別のタブ・端末が独立に付与したものは、この操作とは別。効力は一覧で示す）。画面の様子（縮小中・保留・承認し直し済み・止まった・確かめられない）は自分の操作と
  再開が書いた記録から決め、一覧の取得の失敗では変えずに「確かめられない」と出す。画面は自分の操作について検証できた
  事実だけを言い切り（L73）、「この操作の結果」と「この許可の今の効力」を分ける: 縮小の通知はこの操作の結果だけを言い、
  承認し直しが確定と確かめられない（仮記録が未解決、確定の応答や照合を失った）ときは「残す許可の承認し直しは、まだ確定
  していません」と出して続ける操作を残す（5.1.1 の表）。許可の今の効力（止まっている・有効）は通知では言わず、検証済みの一覧の値で示す。
  記録や保存が無いことを未適用・停止の根拠にせず、あいまいな失敗は手元の operationId と `provisionalSeq` で照合する（停止を言い切る根拠は 5.1.1 の R1 で、サーバの拒否は根拠にしない）。仮記録がもう解決していたときの成功は、接続の位置が
  この操作の仮記録の位置（その位置の接続は、この操作の確定でだけ書かれる）で、`narrowedAt` より新しい狭める記録が
  無いときだけ。それより前なら効いていない（conflict）、後なら確かめられない（未確認）とし、いまの権限の集合との一致では
  成功にしない。保存した承認し直しは、開き直したページでも保存の client と `narrowedAt` から対象を復元する。記録の形と境目は変えていない
  （残す集合や範囲を指定する 1 段の狭める記録は今の形に無く、kind ごとの `revoke_scope` は範囲が数千の kind になり得る）。
  I3b-2a の時点の既存の制限（版 1 の狭める編集が L17 の位置を進めない）は、この 2 段の縮小で直した。

#### 5.1.1 設定からの承認し直しで「止まった」と言える根拠（I3b-2t の見直し）

PR #98（I3b-2t+）の差し戻しで、画面が「止まった（この操作で許可は付与されない）」と出したあとに、許可が付与され得る経路が
2 つ見つかった。

- **別のタブの再送**: サーバの拒否を受けた。そのあと、取り消しの追記も、取り消しの段階の保存も書けなかった。保存には
  古い http の段階が残り、別のタブがそれを読んで、開始の要求（`StartSessionRequest`）を送り直す。
- **30 日後の世代の再利用**: サーバの `logged_out` の行は 30 日で消え、世代は 0 から数え直しになる。古い
  `expected_generation` がもう一度一致すると、前に受けた世代の不一致（conflict）は、同じ要求をもう拒否しない。

この節は、その根拠を決め直す（t206、計画レビュー t207 の修正 1）。

- **対象**: API 版 1・2 の、設定からの承認。流れは、`approve_session` の仮記録 → `StartSessionRequest` →
  `confirm_session` または `cancel_session`。
  - 2 段の縮小の承認し直し、kind の ON、版 1 の広げる編集、block の解除が、どれもこの流れを使う。
  - 版 3 の再承認（5.6）は、別に照合し直す（下の R1(b) は、版 3 の接続の巻き戻し `sync/state.ts:168-181` を考えていない）。

用語:

- **操作 X**: `operationId` で決まる一つの承認の操作。
- **P**: X の仮記録が確定した位置（`provisionalSeq`）。
- **写し**: X を続けるために持つ値。localStorage の保存（同じブラウザのタブが共有する）と、各タブのメモリが持つ操作の両方を
  指す。
- **古い写し**: 別のタブ、再読み込み前のページ、別の版のコードが持つ写し。

**保証の範囲（オーナーの判断 (A)・(1)、Luca の決定 (C)）**

- 「止まった」が保証するのは、**権限ログの結果**のうち、次の 2 つだけ。画面の文も、この範囲だけを言う。
  - 取り消した操作 X によって、権限ログに付与（block の解除を含む）が起きないこと。
  - block（や取り消し）がログで確定したあとに**新しく判断する**ジョブが、そのログで判断し、署名に至らないこと。
- 次の 2 つは保証の外とする。
  - 古い版のページや旧コードが送る開始の要求。
  - それによるサーバの行の変化（`blocked` から `known` への解除を含む）。
- 古い版のページを止めることは、配備の前提とする（3.5 の旧版停止の確認に入れた）。
- 開始の要求とサーバの行に期限と取り消しを強制する案（B）は、I6 の候補として残す（下のサーバと境目）。
- **既知の制限（版 1 の実行の途中の署名、オーナーの答え (1)）**:
  - 成立の条件: 版 1 で、block（や取り消し）がログで確定する前に許可を決めた署名のジョブが、そのリースの有効なあいだに
    実行を続けている。
  - そのとき、ログの block の確定のあとでも、そのジョブは A の署名を完了しうる。
    - 新しく決めた許可は、`inherited: false` で返り、`checkInherited` はログを読み直さない（`apps/web/src/lib/signer/ledger.ts:46-72,141-164`、
      `signer/index.ts:145-167,181-215`）。
    - 版 1 の署名には、署名の直前の照合（`beforeSign`）が無い（`signer/methods.ts:44,64,86-114`）。
    - サーバの署名の段階は、版 1（shared でない）では認可を照合せず、今のログの head とも照合しない
      （`crates/rime-server/src/store/jobs/signing.rs:131-145,558-590,707-727`、`jobs/mod.rs:580-588,638-675`）。
  - これは今の main からの性質で、X やサーバの block の解除とは関係なく起きる。
  - I6 で shared（版 3）に切り替えると、版 1 の経路は使わなくなる。
  - 版 2 は、head に結び付いた認可でこの条件を満たす。署名の T1 で認可が要り、T2 でも head と認可を照合し直すので、古い認可で
    署名の結果は返せない（`signer/shared-job.ts:548-592,647-676`、`crates/rime-server/src/store/jobs/shared.rs:424-494`、
    `signing.rs:131-145,571-590,707-727`）。
- **block のあとの新しい判断は、サーバの block が外れても署名に至らない。** 権限ログで block のまま（解除の X が取り消された）
  か、接続していないなら、新しく判断するジョブは次のようになる。
  - サーバは、`blocked` でない行の要求をジョブとして端末へ渡す（`crates/rime-server/src/store/jobs/mod.rs:744-751`）。
  - 端末は、追随した権限ログのスナップショットで判断する。
    - 版 1: `decide` は、block なら拒否。接続していなければ、`connect` は確認（尋ねる）、それ以外は拒否
      （`apps/web/src/lib/policy/index.ts:44-53`、呼び出しは `signer/request.ts:139` と `signer/ledger.ts:160`）。
    - 版 2: `sharedProposal` は、block なら拒否。`connect` は範囲を選んで作った未使用の secret が要り、それ以外は、
      接続していなければ拒否（`signer/shared-proposal.ts`、呼び出しは `signer/shared-job.ts`）。
  - 再接続の自動応答は、権限ログで接続済みかつ block でないことと、サーバの行が `known` であることの**両方**を要る
    （`signer/reconnect.ts:21-28`）。サーバの行だけでは足りない。
  - 版 2 の署名は、さらに `authorize` で、サーバの今のログの head と同じ head に結び付く（`crates/rime-server/src/store/jobs/shared.rs:473-494`
    の `sync::head(..) != *head` は conflict）。だから、取り消しがログにあれば、それを読んでいない判断では署名できない。
  - 版 1 は、追随したスナップショットで判断する、今の性質のまま（サーバの head には結び付かない）。
  - どれも、サーバの行の `known` を権限として使わない。権限は、ログの `permissions`・`permissionsV2` だけから決まる。

**根拠にする事実**（行は `origin/main` の `54d7e9d`）

- **F1（付与の起き方）**:
  - 付与（block の解除を含む）がログで起きるのは、未解決の仮記録 X に `confirm_session(X)` が当たったときだけ。適用する位置は
    P。
  - X が未解決でなければ、`confirm_session(X)` も `cancel_session(X)` も何もしない（`apps/web/src/lib/sync/state.ts:118-129,187-207`）。
  - P より新しい block・接続・権限の記録は、P での適用に勝つ（`permission-state.ts:70,76,82`）。
- **F2（解決は一つ）**:
  - `confirm_session(X)` と `cancel_session(X)` は、同じ一意のタグを使う（`record-tags.ts:22-24`）。一つの世代で、X の解決は
    一つだけ。
  - 世代の交代では、未解決の仮記録だけを持ち越す（`sync/rotate.ts:145-153`、`sync/checkpoint.ts:161-181`）。
  - そのため、前の世代で解決した X に新しい世代で `cancel_session(X)` を書いても、何もしない。過去にそういう取り消しがあった
    ことだけでは、X を取り消しで解決した証拠にならない。
- **F3（仮記録を書き直す条件）**:
  - X の仮記録を書くのは、次の 2 つのときだけ（PR #98 の規則を引き継ぐ）。
    - 操作を作るときの一回。
    - 仮記録の追記の結果が分からなかった写しで、最新の head が、送った時点の検証済みの head（`sentHead`、位置と hash）と同じ
      とき。同じ条件つきの追記をもう一度送る。
  - 取り消し・確定・世代のチェックポイントは、どれも head を進める。だから、X が解決したあとに、X の仮記録がもう一度できる
    ことはない。
  - 同じ世代では、仮記録のタグも一意（`record-tags.ts:20-21`、`state.ts:255-256`）。
  - 今の main の読み手は、仮記録を書き直さない。
- **F4（サーバの行と op_id）**:
  - 同じ端末の鍵・`op_id`・method・target・本文のハッシュの要求には、世代を照合する前に、保存した結果を返す
    （`crates/rime-server/src/store/sessions.rs:202-205`、`accounts.rs:303-323`、`store/migrations/0001-main.sql:31-38`）。
    端末の鍵が違えば、結果を共有しない。
  - 結果を保存するのは受理したときだけで、拒否は覚えない（`sessions.rs:232-239`）。
  - 行の世代は変更のたびに 1 増え、そのとき `updated_at` を今の時刻にする（`sessions.rs:225-229`、`jobs/completion.rs:859-868`）。
  - 行が無ければ、世代 0 として扱う（`sessions.rs:207-216`）。
  - 行を消すのは、`logged_out` で `changed_at <= 今 − 30 日` のものだけ（`sessions.rs:14,256-268`）。つまり、ちょうど 30 日で
    消せるようになる。整理は保守の定期処理から呼ばれ、遅れることがある（`jobs/completion.rs:626-631,682-687`、
    `nip46/mod.rs:208-229,316-320`）。`blocked` と `known` の行は消さない。
- **F5（時刻の照合は認証のときだけ）**:
  - 署名した要求を受け付けるのは、署名の時刻 ts とサーバの時刻の差が 60 秒以内のときだけ（両端を含む。
    `crates/rime-api/src/auth.rs:50,276-279`、`crates/rime-server/src/auth/mod.rs:52-62`）。
  - ただし、世代を照合して書き込むときの時刻は、別に読む（`api/sessions.rs:67-79`、`store/sessions.rs:136-144,190-228`）。
    認証から書き込みまでの待ちの上限と、サーバの時計が戻らないことは、コードでは保証していない。
  - Web は補正した時刻で ts を作る（`apps/web/src/lib/api/client.ts:81,218`）。送るたびに（時刻を補正して送り直すときも）、
    その ts を送る前に呼び出し元へ渡し、呼び出し元はそこで送るのを止められる（`client.ts:115-120,218-228`）。

**補題 L1（期限の意味。停止の根拠にはしない）**

- 主張: 世代を照合する**書き込みのとき**のサーバの時刻が B + 30 日より前で、サーバの時計が戻らないなら、その行は、利用者に
  見せたときから消されていない。したがって、世代が見せた値 g と同じなら、行は見せたときから変わっていない。
- B は、見せた一覧の応答から決める（R3）。
- 理由: 消すには、`logged_out` で、最後の変更が 30 日以上前である必要がある（F4）。見せた行ごとに次のとおり。
  - `known`・`blocked`: 消すには、一覧のあとで `logged_out` へ変わる必要があり、その変更の時刻は B 以後（B は一覧の署名の
    時刻 − 60 秒）。
  - `logged_out`: 最後の変更は B（`updated_at`）。
  - 行なし: 一覧のあとにできた行の最後の変更は B 以後。
  - どれも、削除に要る最後の変更が B 以後なので、B + 30 日より前には消されない。
- 限界: クライアントが抑えられるのは、署名の ts だけ（F5）。認証から書き込みまでの待ちと時計の巻き戻しの上限が無いので、
  「期限内の conflict は、そのあとも必ず conflict」とは言えない。L1 は R3 の期限の安全上限の根拠で、R1 の代わりにはしない。

**規則**

- **R1（「止まった」の根拠はログだけ。唯一の停止の根拠）**
  - 画面が「この操作は止まりました（この操作で許可は付与されません）」と言うのは、次の (a) か (b) を確かめたときだけ。
    - **(a)** この写しが `cancel_session(X)` を、ある head H に条件つきで追記した。そして、H の検証済みのスナップショットで
      X が未解決だったと照合したうえで、その追記が確定したことを確かめた。
      - 確かめ方は 2 つ。`appended` を受けて H + 1 の記録を読み直し、同じ内容と照合した。または、結果が分からなかったので
        同じ記録を H に送り直し、位置 H + 1 にある同じ内容の `tag_taken` を受けた。
      - H + 1 以外の位置の `tag_taken` や、ほかの写しが書いた取り消しは、(a) にしない（(b) で確かめる）。
    - **(b)** P が分かっていて（P の由来は下の「P の由来」）、次の 3 つを、同じ検証済みのスナップショット S で照合した。S は、P の記録（X の仮記録）を含む同じ
      検証済みのログ（チェックポイントの引き継ぎを含む）。
      - S の head が P 以上。
      - S で X が未解決でない。
      - S で、接続の位置が P より前。
      - 付与したなら、接続の位置は P 以上になる（F1）。だから、これは「解決していて、付与していない」ことを示す。
  - **P の由来**: 写しに入れる P は、この写しが仮記録の追記のときに検証した位置（`appended` の読み直し、または同じ内容の
    `tag_taken`）か、checkpoint の持ち越しを検証したときに読んだ X の仮記録の位置に限り、どちらから得たかを写しに持つ。由来が
    取れない P（旧い写しの `provisionalSeq` など）は、検証し直すまで使わず、未確認に倒す。
  - 次のことは、「止まった」の根拠にしない。
    - サーバの拒否（conflict を含む）。
    - 取り消しの追記の失敗。
    - 記録や保存が無いこと。
    - 欠けた値、読み取りの失敗、別のログ、P より前の head。
  - 確定の前の取り消しは、保存の状態に依らず、まだ確認できていない。そのあいだは「まだ確認できていません」と出し、続ける操作
    （取り消しを続ける・再開）を残す。
  - **P が分からない段階**（仮記録の追記の結果が分からない）には、R1 を使わない。代わりに、`sentHead`（位置と hash）に繋がる
    同じ検証済みのログで、`sentHead.seq + 1` の記録を読む。条件つきの追記は、そこにしか着かない。
    - それが X の仮記録なら、P が決まる。
    - それ以外なら、別の様子「承認し直しの記録は書かれていません」にする。X は書かれておらず、F3 により、もう書かれない。
    - 読めなければ、未確認のままにする。
    - 今の `PermissionSnapshot` には、任意の位置の検証済みの記録を返す口が無い（`apps/web/src/lib/sync/types.ts:96-117,172-179`、
      `read.ts:112-174`）。PR-2 で、LogStore の中に、検証した位置・親の head・内容を返す内部の照合を足す（境目・ワイヤは変えない）。
      PR-2 では、`PermissionSnapshot.successorOf(head)`（Web の中の任意の口）にした。下の「実装の状況（PR-2）」。
  - **確定**と言えるのは、R1(b) と同じ条件の S で、X が未解決でなく、接続の位置が P のときだけ。2 段の縮小なら、加えて
    `narrowedAt` より新しい狭める記録が無いとき（今の `resolvedOutcome`、`apps/web/src/lib/ui/client-reapproval.ts:43`）。
  - 初めての照合、再開、追記が衝突したあとの照合のどれにも、同じ条件を使う。
  - **過去に確かめた結果**（「止まった」「確定」）は、そのタブで、確かめた S の head とともに持ち続けてよい（版 1・2 では、
    どちらも一度成り立てば変わらない）。
    - ただし、確定の判定の条件（接続の位置が P）は、そのあとの操作で成り立たなくなる。だから、別のタブがあとで初めて照合
      して「確かめられません」になることがある。
    - 画面では、「前に確かめた結果」と「確かめられません」を分けて出す。
  - (b) は、どのタブ・古いコピーも、同じログから確かめられる（L73）。(a) は、追記した写しだけが確かめられる。後続の操作の
    あとで初めて照合するタブでは、(b) も成り立たないことがあり、そのときは初見では未確認になりうる。
- **R2（どの写しも、送る・書く前にログで X を確かめる）**
  - http の段階: 検証済みのログで X が未解決のときだけ、`StartSessionRequest` を送る。解決していれば送らず、R1 で判定する。
    ログを読めなければ、送らない。
  - confirm の段階: X が未解決のときだけ、`confirm_session(X)` を条件つきで書く。
    - 画面に出した権限（`shown`）が無い block の解除でも、この照合はする。今は、`shown` が無いと照合せずに書いている
      （`apps/web/src/lib/ui/clients.ts:178-180`）。
  - cancel の段階: X が未解決なら、R1(a) のとおり条件つきで書く。解決していれば書かず、R1(b) と確定の判定で決める。
    - 別のタブが確定していたら、「止まった」と言わない。PR #98 の `cancelRejected` は、解決していれば「止まった」と言っていた。
  - provisional の段階: F3 のとおり。
  - 写しは、アカウント・signer・端末の鍵に結び付ける。
    - 今のアカウント・signer と違う写しは、進めない。
    - 端末の鍵だけが違う写し（同じアカウントに登録し直した）は、`StartSessionRequest` を送らず、ログの照合と取り消しだけを
      行う。F4 の保存した結果と `op_id` の照合を、ほかの端末の鍵とは共有しないため。
- **R3（開始の要求の期限）**
  - 操作を作るときに、`startBy = min(作った時刻 + 24 時間, B + 30 日 − 余裕)` を決め、すべての写しに入れる。
  - B は、利用者に見せた一覧の応答（世代と行の状態を読んだのと同じ応答）から決め、フォームを開いているあいだは勝手に更新
    しない。
    - `known`・`blocked`・行なし: その一覧の要求の署名の時刻 − 60 秒。これらの行が消えるには、一覧のあとで `logged_out` へ
      変わる必要があり、そのとき最後の変更は B 以後になる。
    - `logged_out`: その行の `updated_at`。
  - 安全上限（B + 30 日 − 余裕）までの残りが短い（`logged_out` の行が整理の境界に近い）ときは、仮記録を書かずに一覧を取り直し、
    利用者に決め直してもらう。消されたあとは行なしになり、B は新しい一覧の時刻になる。
    - 29 日前から変わっていない `known`・`blocked` の行では、B は一覧の時刻なので、通常の操作は止まらない。
  - `StartSessionRequest` を送るのは、署名の ts について ts + 60 秒 < `startBy` のときだけ。送るたびに、F5 で渡される ts で
    照合する。
  - `startBy` を過ぎた http の段階の写しは送らず、cancel の段階へ進む。`startBy` を持たない写しは、期限切れとして扱う。
  - **24 時間**: 古い同意で自動的に再開することを抑えつつ、一晩の中断は許す長さ（leader の決定）。
  - PR-1 で計算する具体的な値（安全上限の B + 29 日、作るときの残りの下限など）は**暫定**。余裕の内訳を運用で決めるまでの
    値で、決めたら置き換える。
  - **安全上限の候補**: B + 29 日（余裕を 1 日とする。暫定）。余裕の内訳は次の 3 つ。
    - 署名の時刻の許容（60 秒）。
    - 認証から書き込みまでの待ちの上限。
    - サーバの時計の巻き戻しの上限。
    - 後の 2 つは、コードでは保証していない（F5）。運用で保証できるまでは、L1 は書き込みの時点では成り立たない。期限が抑える
      のは、新しい写しが送る時期だけ。
  - confirm の段階（サーバは受理済み）には、期限を付けない。条件つきの確定の追記と、L17・N1 の照合で守る。
  - **2 段の縮小**: 期限の見通しは、1 段目の `revoke` の前に確かめる。1 段目のあとで承認し直しが期限で止まったときは、画面を
    分ける。
    - 1 段目: 取り消しは確定しました。
    - 2 段目: 残す許可の承認し直しは、期限を過ぎたので続けません。取り消しが確定したか、まだ確認できていません。R1 のあとは
      「止まりました」。
- **R4（サーバの拒否の扱い）**
  - conflict（世代の不一致・同じ `op_id` の別の本文・世代のあふれ）:
    - conflict は世代の不一致以外も含み、理由を一つに決められないので、画面も設計も「行が変わった」とは言わない。その写しは
      送るのをやめて、cancel の段階へ進む。これは、このタブの判断で、同じ要求がこのあと必ず拒否されるという主張ではない
      （L1 の限界）。
    - 画面は「この開始の要求は受け付けられませんでした。取り消しが確定したか、まだ確認できていません」と出し、取り消しを
      続ける手段を残す。
    - 「この操作で許可は付与されません」は、R1 の証拠があるときだけ。
  - そのほかの拒否（`rate_limited`・`forbidden`・`bad_request`・最後の `unauthorized`・送る前の `signing_failed`）と、結果が
    分からない失敗:
    - http の段階のまま残し、`startBy` まで再開で送り直す（PR #98 の差し戻し 4 を引き継ぐ）。
    - 画面は「まだ確定していません（理由）」と出す。
- **R5（写しの保存）**
  - **隔離**: 新しい保存のキーは、旧い検索（`rime.pending-approval:<アカウント>:` で始まるか、`client-pending.ts:27-59`）に絶対に
    一致しない名前空間に置く。たとえば `rime.settings-approval/1/<アカウント>/<operationId>`。
    - 写しには版 `v` を入れる。読み手は、自分の版の、知っている段階だけを進める。高い版の写しは触らずに、「新しい版の
      ページで続けてください」と出す。
    - 隔離は、旧い読み手が新しい段階を確定へ進めない（今の読み手は http でない段階をすべて確定へ進める。`clients.ts:144-163`）
      ためのもので、取り消しの証明ではない。取り消しの証明は R1 だけ。
  - **旧い写しの引き継ぎ**（旧い接頭辞にある、main の版の写し）:
    - main の写しには、signer と端末の鍵が無い（`apps/web/src/lib/ui/client-pending.ts:9-29`）。だから、それらを今の値と
      「一致する」と推定しない。
    - http の段階: 送らない。`startBy` も無いので期限切れとし、cancel の段階として移す。
    - confirm の段階（HTTP は受理済み）: **ログ専用の移行**とする。同じログで、X の仮記録があり、その client・内容（効果・
      `expectedGeneration`）・位置（`provisionalSeq`）が写しと一致することを、P の由来のとおり検証したときだけ、confirm の
      段階として新しいキーへ移し、R2 の照合つきで確定を続ける。HTTP は送らない。証明できなければ、確定へ進めず、未確認の
      写しとして残す。サーバがその要求を受理していた場合、取り消し
      ても、サーバの行は戻らない（保証の外）。
    - 移したあとで旧いキーを消す。
    - 開いている旧い版のページは、消したキーを作り直せる。新しい写しがある操作の旧いキーは、読まずに消し直す。旧い版の
      ページの停止は、配備の前提（3.5）。
  - **段階を戻さない**:
    - 写しの読み書きと送信は、アカウント・signer・クライアントごとの Web Lock の下で、保存を読み直してから行う。
    - 段階の順は provisional < http < confirm・cancel。保存にある段階より前の段階で上書きしない。たとえば、メモリに古い
      http を持つタブが、取り消しの写しを http に戻すことはしない。
    - confirm と cancel は、互いに上書きしない。どちらが勝ったかはログで決まり、R1 と確定の判定で読む。
    - 同じ操作では、今の版の cancel を、古い写しより優先する。
    - PR-1 と PR-2 の写しが同じ操作 ID で共存するときは、ロックの下で、読み手が対応する版を選ぶ。読み手が知らない新しい版の
      写しは進めず（触らず）、「新しい版のページで続けてください」と出す。
  - **保存の失敗**:
    - cancel の段階へ進むときは、保存した写しを cancel で上書きする。書けなければ、保存した写しを消す。どちらの場合も、
      操作ごとにメモリに持つ。
    - 上書きも削除もできなければ、古い写しが残り得ることを認める。そのときは、未確認のまま、「この端末に古い操作が残って
      いるかもしれません。閉じると取り消しを引き継げません」と出す。
    - 写しを失って、X がログに未解決のまま残ることがある（#90 の N3 の残り）。そのとき、新しいコードには確定へ進める写しが
      無い。ほかの端末が片付ける規則は、後続で決める。

**画面が言えること**（L73。許可の今の効力は、どの段階でも検証済みの一覧で示す）

| 様子                                                   | 画面が言えること                                                                                                                          | 根拠                      | 続ける操作       |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ---------------- |
| 1 段目の `revoke` の結果が分からない                   | 取り消しが記録されたか、まだ確認できていません                                                                                            | —                         | 一覧の更新       |
| 1 段目の `revoke` は記録されていない                   | 取り消しは記録されていません（この操作では許可を変えていません）                                                                          | `sentHead.seq + 1` の記録 | 一覧の更新       |
| 1 段目の `revoke` を確かめた                           | 取り消しは確定しました                                                                                                                    | 自分の追記の照合          | —                |
| 照合で、仮記録を送らずに止めた                         | この操作は承認し直しをしていません                                                                                                        | 送らなかった              | —                |
| 承認し直しの記録は書かれていない                       | 承認し直しの記録は書かれていません                                                                                                        | `sentHead.seq + 1` の記録 | —                |
| provisional・http・confirm                             | 承認し直しは、まだ確定していません（理由）                                                                                                | —                         | 再開             |
| cancel（conflict を受けた）                            | この開始の要求は受け付けられませんでした。取り消しが確定したか、まだ確認できていません                                                    | 受けた応答                | 取り消しを続ける |
| cancel（`startBy` を過ぎた、旧い http の写し）         | 期限を過ぎたので、この承認し直しは続けません。取り消しが確定したか、まだ確認できていません                                                | 写しの `startBy`          | 取り消しを続ける |
| 止まった                                               | この操作は止まりました（この操作で許可は付与されません）。版 1 では、続けて「取り消しの前に許可した処理が、すぐ後に終わることがあります」 | R1、版 1 の既知の制限     | —                |
| 確定                                                   | 承認し直しました                                                                                                                          | R1 の確定の条件           | —                |
| 前に確かめた結果                                       | 前に確かめた結果（止まりました／承認し直しました）                                                                                        | そのタブが確かめた S      | —                |
| X は解決したが、どちらとも決められない／ログを読めない | この操作の結果を確かめられません。今の許可は一覧で確かめてください                                                                        | —                         | 一覧の更新・再開 |

- 版 1 の添え書き（「取り消しの前に許可した処理が、すぐ後に終わることがあります」）は、block・取り消しの確定（1 段目の
  `revoke` の確定、block の確定）と「止まった」の行に添える。
  - 言うのは、起きうることだけ。終わったとも、終わらないとも言わない。
  - 版 2 では出さない（head に結び付いた認可で満たすため）。
  - 実際に終わった署名を履歴（5.3）で示せるのは、`job_history` の記録と表示がある版 2 だけ。版 1 には記録と表示が無いので、
    終わったかどうかは画面で示さない。

**論証**

- **定理: 画面が X について「止まった」と言ったなら、そのあと、どの写しも、権限ログで X による付与（block の解除を含む）を
  起こさない。**
  - R1 を確かめた時点で、X は、検証済みのログで、付与しないまま解決している。
    - (a) では、X が未解決な H に条件つきで追記した、自分の取り消しで解決した。
    - (b) では、P まで読んだ S で X が未解決でなく、接続の位置が P より前。付与したなら、接続の位置は P 以上になる（F1）。
  - F2 により、X の解決は変わらない。F1 により、そのあとの `confirm_session(X)` は何もしない。F3 により、X の仮記録がもう一度
    できることもない。
  - だから、どの写しが（古い版のページも含めて）サーバに何を送っても、ログに X による付与は起きない。
  - サーバの行が `known` になっても、block のあとに新しく判断するジョブは権限ログで判断する（上の保証の範囲）。だから、署名
    には至らない。
  - 版 1 で、block の前に許可を決めて実行の途中にあるジョブは、既知の制限のとおり完了しうる。これは X による付与ではない
    （定理の対象の外）。
- **別のタブの再送の経路**（差し戻しのレビュー -4）
  - 前提: タブ 1 が拒否を受けた。取り消しの追記も、cancel の段階の保存も書けなかった。
  - タブ 1: R1 を満たさないので、「止まった」とは言わない。上の表の cancel の行を出す。
  - 保存: R5 で cancel に上書きするか、写しを消す。どちらもできなければ、そのことを出す。
  - メモリに http の写しを持つ別のタブ:
    - Web Lock の下で保存を読み直し、cancel があれば http に戻さない。
    - 保存に何も無ければ、R2 の照合（X は未解決）を経て送ることはある。
    - 受理されて確定すれば、付与されるのは、この操作の残す範囲だけ（N1・R2a の照合）。タブ 1 は「止まった」と言っていない
      ので、次の判定で「確定」と出す。
  - タブ 1 があとで R1 を確かめたときは、定理のとおり。
- **30 日後の世代の再利用の経路**（差し戻しのレビュー -5）
  - 新しい写しが送るのは、R3 の期限内だけ。`startBy` の無い写しと、旧い接頭辞の写しは、R3・R5 で期限切れとして扱う。
  - それでも、認証から書き込みまでの待ちや、旧い版のページの要求で、再利用された世代のサーバの行が `known` になることは、
    保証の外に残る（L1 の限界）。
  - それでも、「止まった」の表示と、権限ログの結果は、定理のとおりサーバと関係しない。

**単段の操作と複数のタブ**

- 規則（R1〜R5）は、承認の共通の流れ（`approveClient`・`finishApproval`・`resumeApprovals`）に置く。そのため、kind の ON と
  block の解除にも同じに効く。安全な結果の分け方は、PR-1・PR-2 の対象とする。
- 複数のタブは、表示の進み方が食い違うことがある（一方が「確認できていません」、他方が「止まった」）。
  - ただし、「止まった」と「確定」は、どちらも一度成り立てば変わらず、両方が成り立つことはない（版 1・2）。だから、矛盾した
    断定にはならない。
  - 各タブは、次の再開（ページを開く・前面に戻る・同期）で判定し直す。この食い違いは、既知の制限として残す。
- 単段の操作の画面の文と、保存が書けないときのメモリの写しを揃えることは、PR-3 で扱う（下の「実装の状況（PR-3）」）。

**サーバと境目**

- (A) の範囲では、変えない。
  - 「止まった」の判定は、ログだけに依る（F1〜F3）。
  - 期限は、サーバの今の定数と、境目の今の項目（一覧の応答の `updated_at`、`packages/api-types/src/session.ts:37`）と、署名の
    時刻で決まる。
- 結び付き: サーバの `LOGOUT_RETENTION` を短くする、または `MAX_SKEW_SECS` を長くするときは、R3 の安全上限も同時に変える
  （4.4.7 の上限）。
- I6 の候補（B）:
  - サーバが、未解決の承認に対応する開始・確定を拘束し、期限と取り消しを強制する。
  - そうすれば、端末の版に依らない。
  - 世代を照合する書き込みの直前に、署名の時刻を照合し直すこと（ワイヤ型は変えない）も、その一部にできる。
- I6 の候補（必要になったときの選択肢。実装はしない）: 版 1 の署名の段階で、サーバが、狭めるログの確定のあとの既存の
  署名の許可・リースを失効させる（版 1 の実行の途中の署名の既知の制限を閉じる）。
- 採らなかった案:
  - サーバが拒否の結果を `op_id` ごとに行の寿命を越えて覚える案。拒否を一度も受けていない、送信中の要求を止められない。そして、
    R1 はサーバの拒否に依らない。
  - conflict を受けたことだけで「止まった」と言う案（PR #98 の差し戻し 4）。認証から書き込みまでの待ち・時計・写しの版に依り、
    古いコピーからは確かめられない。

**実装の順**（PR-1 と PR-2 は、実装と検証を分けられる。単独で配備できるのは、3.5 の旧版停止の配備手順が完成してから。
それまで、旧版停止を確かめていないプロファイルでは、ログによる安全な照合と取り消しだけを行う）

1. **PR-1「安全な結果の分け方」**（今の main の流れに足す）:
   - R1〜R5 の全部（新しい名前空間、版、旧い写しの引き継ぎ、cancel の段階とその照合、期限、Web Lock、段階を戻さない、
     アカウント・signer・端末の鍵への結び付き）。
   - main の「拒否なら先に保存を消して止まったと言う」処理（`clients.ts:144-156`）は、ここで外す。
   - 理由: R1 のないままの PR-1 は、一時的な拒否で取り消しを確認できないのに「止まった」と出す。さらに、PR-1 が移した cancel
     を、その版自身で照合できない。だから、停止の判定と cancel の処理は、PR-1 の中で閉じる。
   - **実装の状況（PR-1）**。承認の共通の流れは `lib/ui/client-approval.ts`（作る・送る・確定・取り消し・旧い写しの引き継ぎ）、
     写しは `client-pending.ts`、R1 の判定と結果の種類は `client-reapproval.ts`、R3 の値は `client-start-deadline.ts`、画面の文は
     `client-approval-text.ts`。設計より具体的に決めたところと、まだ揃えていないところ:
     - Web Lock の名前は `rime:settings-approval:<アカウント>:<signer>:<クライアント>`。仮記録の追記から確定・取り消しまで
       持つので、同じブラウザのタブは同じクライアントの承認を並べて進めない（あとのタブは待ってから保存を読み直す）。
     - R3 の暫定の値: 24 時間、安全上限 B + 29 日、作るときの残りの下限 10 分。2 段の縮小は、残す許可があるときだけ
       1 段目の前に確かめる。B は一覧の応答の署名の時刻（時刻を補正して送り直したら、その ts）から行ごとに決め、
       フォームは開いたときの値を持つ。
     - cancel の段階の理由は、表の conflict・期限切れのほかに、確定の前の照合が崩れた（画面に出したときから許可・接続・
       狭める位置が変わった）と、端末の鍵が違う（旧い写しを含む）がある。画面は同じ行の形で、最初の一文だけを変える。
     - 確定（confirm_session）を書いたあとも、同じ条件の S で確定の判定をしてから「承認し直しました」とする。成り立たな
       ければ「確かめられません」。
     - 端末の鍵の結び付き（差し戻し 1）: 今の版の写しは、端末の鍵が今の鍵と同じときだけ、開始の要求を送り、確定へ進む。
       違えば（不明も）、confirm の段階でも cancel（端末の鍵が違う）へ進み、ログの照合と取り消しだけを行う。旧い接頭辞から
       引き継いだ写しは `migrated: "legacy"` で区別し、confirm はログ専用の移行の照合だけで進める。
     - 開始の要求の送信前の呼び出しは、送るたび（結果の分からない再送、時刻を補正した送り直しも）、期限と、最新のログで
       X が未解決かを確かめる。解決していれば送らずに同じスナップショットで判定し、ログを読めなければ送らない。
     - R1(a) は、この写しの条件つきの追記の `appended` だけ。`tag_taken` は、別の写しの取り消しかもしれないので、読み直して
       (b) で判定する（結果の分からない追記を同じ H に送り直す経路は PR-2 で足した）。
     - 仮記録の追記を送ったが結果が分からない（P が分からない）ときは、「承認し直しをしていません」とは言わず、
       「確かめられません」とする（`ProvisionalUnknown`）。送る前の中止と分かるとき（照合の拒否、読めない）だけ前者。
       PR-2 で、provisional の段階（`sentHead` で照合する）に置き換えた。
     - 保存の読み取りも失敗するときは、cancel のメモリの写しと「古い操作が残っているかもしれません」を必ず返す。保存を
       読めない写しは、cancel の段階のときだけログの取り消しを続け、ほかの段階は進めない。
     - 画面（差し戻し 2）: 保存の一覧（保存した承認し直し・新しい版の写し）を読めなくても、メモリの cancel の写しで
       照合と取り消しへ進み、「この端末の保存を読めないため…」と出す。操作のあとの再開や読み直しが失敗しても、画面の
       busy は解き、「取り消しを続ける」「一覧を更新する」を残す。
     - 残すもの（PR-2 以降）: P が分からない仮記録の追跡と、写しを失って未解決のまま残った項目の後始末。その項目は、同じ
       操作 ID の確定が当たらない限り権限を変えない（PR-2 で、同じ端末の中の分を足した。下の「実装の状況（PR-2）」）。
     - 旧い写しは signer と端末の鍵が分からないので、開始の要求を送らない（端末の鍵の違う写しと同じ）。ログの照合・取り消し・
       ログ専用の移行だけを行う。証明できなかった旧い confirm は、P の由来の無い confirm の写しとして残し、再開のたびに
       同じログで照合し直す。X が解決したら写しを消し、結果は「確かめられません」とする。
     - 「前に確かめた結果」の別の文は出していない。画面は、確かめた「止まった」「確定」を次の操作まで持ち、確かめ直さない。
     - 単段の操作の画面は、取り消しの途中・確かめられない・一覧が古い・新しい版の写し、の文だけを足した（揃えるのは PR-3）。
     - 3.5 の旧版停止の配備の確認（プロファイルごとに新しい書き手を有効にする手順）は、この PR に入れていない。だから
       PR-1 は、単独で配備しない。
     - 試験: 実サーバの `client-stop-evidence.integration.spec.ts`（-4・-5、旧い写し、ログで解決した操作、期限の対照）、
       偽のログと通信の `client-approval.spec.ts`（R1〜R5 の境界）、`routes/clients/page.svelte.spec.ts`（表の文、版 1 の添え書き）、
       サーバの前提の固定 `crates/rime-server/tests/api_foundation/jobs/sessions.rs` の
       `pruned_logouts_reset_the_generation_and_only_saved_successes_replay`、block とサーバの known の食い違いは
       `packages/crypto-interop/test/signer-e2e.test.ts`（版 1、実行の途中のジョブの完了を記録）と `shared-worker-e2e.test.ts`
       （版 2）。版 2 の T2 の conflict は、既存の `shared_authorization_rechecks_t2_after_head_change_and_burns_the_nonce`
       （サーバは記録の中身を読まないので、block も同じ head の進みとして扱う）。
2. **PR-2**: PR #98 の、追記のあいまいな失敗の照合（L-a・L-c、provisional の段階、`sentHead`）と、メモリの写し・操作ごとの後始末
   を引き継ぐ。provisional の段階は、写しの版を一つ上げて書く。PR-1 の読み手は、その写しに触らない。
   - **実装の状況（PR-2）**。設計より具体的に決めたところと、まだ揃えていないところ:
     - **LogStore の中の照合**: 検証した記録とチェックポイントの entry に、検証したときの直前の head（`parent`。チェックポイント
       では base）を持たせた（`lib/storage/permission-store.ts` の `VerifiedEntry`、`lib/sync/read.ts`）。スナップショットの
       `successorOf(head)` は、位置 head.seq + 1 の entry を、親が head と同じ位置と hash のときだけ返す（記録の内容、または
       チェックポイント）。親を持たない entry（この項目を足す前に読んだもの）と、前のチェックポイントより前で消えた entry は
       返さない。サーバ・境目の型・ワイヤ・記録の形は変えていない。
     - **写しの版 2**: 書くのは版 2（`rime.settings-approval/2/<アカウント>/<operationId>`）だけ。この読み手は版 1（PR-1）と
       版 2 を読み、同じ操作に両方あれば、段階の進んだほう（同じ順位なら cancel、それも同じなら版 2）を選ぶ。版 1 の写しを
       進めたら版 2 に書き、版 1 のキーを消す（消せなくても、選び方で版 2 が勝つ）。版 3 以上は触らない。PR-1 の読み手は、
       版 2 のある操作を「新しい版」として触らない（同じ操作のメモリの写しでも、`ApprovalNewer`）。Web Lock の名前は PR-1 と同じ。
       - **全段階を版 2 で書く理由**（差し戻し 1。「provisional の段階だけ版を上げる」とは読み替えた）: 一つの操作の写しの版を、
         段階によって版 2（provisional）と版 1（http 以後）のあいだで行き来させない。行き来させると、版 2 のキーを消せずに
         残ったとき、版 1 のキーを書き直す古いタブと重なったとき、どちらの版をどの読み手が進めるかの場合分けが増え、共存の
         証明（旧い読み手は、版 2 のある操作に触らない）を一つの規則で言えなくなる。旧版が進行・確定する経路は無い
         （レビュー t229）。
       - 代わりに広がる制約: PR-2 のページで始めた（または PR-2 の読み手が一度進めた）操作は、PR-1 だけのページでは、どの
         段階でも再開できない。PR-1 のページは触らずに「この操作は新しい版のページで始めたものです。新しい版のページで
         続けてください」（`NEWER_COPY`）と出し、一覧の許可は検証済みのログの値のまま示す。未解決の X は、確定が当たらない
         限り付与しない。PR-2 を配備したあとで PR-1 だけのページが残るのは、3.5 の旧版停止を確かめていない場合と、配備を
         巻き戻した場合だけ。巻き戻したときは、新しい版を戻すまで、その操作は未確定のまま残る（付与はしない）。
     - **provisional の段階**（F3、R1 の「P が分からない段階」）: 仮記録の追記を送ったが結果が分からなければ、送った時点の
       検証済みのスナップショットの head を `sentHead` として写しに入れる（`stage: "provisional"`、P は持たない）。進めるときは
       同じ検証済みのスナップショットで次の順に決める（`client-reapproval.ts` の `provisionalStatus`）。
       - X が未解決: P はその位置（由来 log）。内容が写しと違えば、確定へ進めず取り消す。
       - head が sentHead と同じ（位置と hash）: 同じ条件つきの追記を、同じ head に送り直す。`appended` か同じ内容の
         `tag_taken` なら、その位置が P（由来 append）。今の端末の鍵で作っていない写しは送り直さない（確かめられない）。
       - sentHead の厳密な後続が X: P はその位置（由来 append）。X は解決済みなので、R1(b) と確定の判定で決める。
       - 厳密な後続が別の記録（チェックポイントを含む）: 「承認し直しの記録は書かれていません」（`ApprovalNotRecorded`）。
       - 厳密な後続をまだ確かめられない（head が sentHead に届いていない、後続の entry を読めない、同じ位置で hash が違う）:
         書かず、写しを消さずに未確認のまま残す（`ProvisionalUnknown`。差し戻し 1）。X が未解決かどうかも分からないので、
         読めるようになったら同じ写しで照合し直す。ログを読めない・送り直しの結果も分からないときも同じ。
       - 後続の X の内容が写しと違う: 「確かめられません」。X は未解決でないので、この写しは片付ける。
       - `ProvisionalUnknown` は、保存に写しがあると確かめたか（true）、無いと確かめたか（false）、保存を読めず分からないか
         （undefined）を持つ。「一覧を更新する」で続けると案内するのは true のときだけ。false・undefined では、保存していない
         （確かめられない）こと、ページを閉じると続けられない（ことがある）ことと、今続ける手段（このページの「この操作を
         続ける」「承認し直しを続ける」）を出す。
       - 画面の表示（差し戻し 2）: 保存していない（確かめられない）単段の provisional の様子は、操作 ID に結び付けた通知だけで
         出し、全体の通知に同じ操作の文を重ねない（再開で同じ操作が確定したら、その通知が「確定しました」に変わり、未確定の
         文は残らない）。保存の状況の注意は、保存の状況だけを言い（ボタンの名前は言わない。ボタンはその通知の直下に、その
         通知の名前で出す）、写しが保存にあると確かめるか結果を言い切るまで残す（保存を読めないままの再試行
         ＝ `storage_failed` では消さない）。取り消しが未確認の段階（cancelling・expired）へ進んでも出し続ける（差し戻し 3）。
         段階が変わって写しの保存を確かめ直していないので、そのときは保存不明の文にする。取り消しを確かめて止まった・
         確定したなど、結果を言い切ったら消す。
       - 画面に結果を出すための照合（`reapprovalOutcome`）は、送り直しをしない（同じ判定の読みだけ）。
     - **R1(a) の送り直し**: 取り消しの追記の結果が分からなければ、同じスナップショット（同じ H）に同じ記録を送り直す。
       `appended`、または位置 H + 1 にある同じ内容の `tag_taken` なら「止まった」。ほかの結果は読み直して (b) で判定する。
       送り直しも分からなければ、従来どおり `CancelPending`。
     - **L-c（1 段目の revoke）**: 追記の結果が分からなければ、同じく sentHead で確かめる。head が同じなら同じ記録を送り直し、
       厳密な後続が同じ revoke なら、その位置を narrowedAt にして承認し直しへ進む。別の記録なら「取り消しは記録されていません」、
       確かめられなければ「取り消しが記録されたか、まだ確認できていません」（`RevokeUnsettled`）。
     - **操作ごとのメモリの写し（後始末）**: 2 段の縮小の画面は、同じアプリで次の縮小を始めるとき、まだ続けられる前の操作
       （取り消しの途中・未確定）を操作 ID ごとに退けて持ち（`earlier`）、別の通知として出し、再開のたびに続ける。保存に写しを
       書けなかった cancel と provisional のメモリの写しは、`continueApproval` で続ける（ほかの段階は、従来どおり保存へ書き戻して
       再開に任せる）。言い切った結果は、次の操作まで出す。
       - 別のタブの縮小を保存から復元して、同じアプリの様子を差し替えるときも、同じく前の操作を退けて持つ（差し戻し 1。
         自分のタブで次の操作を始めるときと同じ `setNarrowing`）。
       - 単段の操作で、保存していない（確かめられない）provisional の写しも、同じ `earlier` にメモリの写しとして持ち、
         「この操作を続ける」で今続けられるようにした（差し戻し 1。単段の画面の文とメモリの写しを揃えるのは PR-3）。
     - 版 1 の添え書きは、2 段の縮小の「止まった」の通知に一度だけ（「止まりました」の行）にした（PR-1 のゲートの低）。
     - 残すもの: 写しを、保存にもメモリにも持たない（ページを閉じた）未解決の X の後始末。ログの X には作者の記録が無く
       （チェックポイントも作者を持ち越さない）、この端末の操作と分からないので、自動では取り消さない。その X は、同じ操作 ID の
       確定が当たらない限り権限を変えず、確定を書けるのは写しを持つ新しいコードだけ（R2 の照合つき）。ほかの端末が片付ける
       規則も、後続で決める。単段の操作の画面の文とメモリの写しは PR-3。
       - ページを閉じたあとで、別のタブのメモリに古い有効な写しがあれば、一覧の更新・同期の再開で X が進むことはある
         （設計どおり。取り消しの写しが無いので）。そのときも、R2 の照合（X が未解決、確定の前に狭める位置・接続・画面に
         出した権限が崩れていない）を通ったときだけ確定し、付与は残すと決めた範囲だけ・一度だけ。X より新しい取り消しが
         あれば確定せずに取り消し、R1 を確かめてから「止まった」と言う（実サーバの t229 の 3 件）。
     - 試験: 実サーバの `client-append-recheck.integration.spec.ts`（L-a の応答の喪失・届かない・head が進んだ・読めない、
       R1(a) の送り直し、L-c、写しを失った項目、`successorOf`、PR-1 と PR-2 の写しの共存）、位置と hash の鎖を持つ偽のログの
       `client-provisional.spec.ts`（境界と、固定した PR-1 の読み手 `lib/ui/pr1-reader/` との共存）、
       `routes/clients/page.svelte.spec.ts`（表の文、操作ごとのメモリの写し、添え書き）、版 2 の block の e2e
       （新しいジョブが completed で、ユーザーの署名が無く、Relay の応答が `blocked` の拒否であることを直接見る）。
3. **PR-3**: 単段の操作の画面の文と、メモリの写しを揃える（後続可）。
   - **実装の状況（PR-3）**。照合・保存・送信の規則（R1〜R5、F3 の sentHead、版 2 の写し）は PR-1・PR-2 のまま変えて
     いない。画面に渡す値と、画面の文・続ける手段だけを揃えた。
     - **操作に結び付けた通知**: 単段の操作（kind の ON・block の解除・広げる編集）で、続けられる様子（取り消しの途中・
       未確定）は、全体の通知ではなく、操作 ID に結び付けた通知（2 段の縮小と同じ `earlier`）で出す。再開で同じ操作を
       確かめたら、その通知が更新される。同じ通知の直下に、その通知の名前のボタン（「この操作を続ける」「取り消しを
       続ける」）を出す。言い切った結果（止まった・確定・確かめられない）は、次の操作まで出す。保存から再開した単段の
       写しも、取り消しの途中・仮記録の結果が分からない（`CancelPending`・`ProvisionalUnknown`）なら、同じ通知にする
       （保存を読めない・書けないとき、全体の文だけにしない）。
     - **手元の写し**: 単段の承認は、仮記録を書いた手元の操作を受け取る（`client-permissions.ts` の `approveSingle`。
       kind の ON・広げる編集・block の解除の `unblockClient`）。承認の流れが結果の種類を決めずに失敗したら（開始の要求・
       確定の結果が分からない、など）、手元の操作で結果を照合し（`reapprovalOutcome`、保存の有無は根拠にしない）、
       `SingleUnsettled`（様子・手元の写し・保存の状況）にする。結果の種類（取り消しの途中・未確定の provisional・止まった・
       確かめられない、など）は包まない。仮記録を書く前の失敗は、手元の操作が無いので従来どおり。
     - **保存の状況**: cancel の段階の `CancelPending` も、cancel の写しが保存にあると確かめたか（true）、無いと確かめたか
       （false）、保存を読めず分からないか（undefined）を持つ（`copySaved`。読むだけで、書き込みは R5 のまま）。
       「一覧を更新する」で続けると言うのは true のときだけ（単段の通知の「この端末に保存したので、ページを閉じても
       「一覧を更新する」で続けられます」）。false・undefined では、PR-2 の provisional と同じく、ページを閉じると続けられない
       （ことがある）ことを言い、今続ける手段はその通知のボタン。古い写しが残り得る（residue）ときは、その文が言う。2 段の
       縮小の cancel の通知も、同じ注意を出す。
     - **メモリの写しで続ける**: 保存に写しが無い・分からないと伝えた操作は、段階に依らず（http・confirm も）、このページの
       メモリの写しを `continueApproval` で続ける（「続ける」のボタンが、保存からの再開に任せて何もしない、とならないように）。
       Web Lock の下で保存を読み直し、保存を読めなければ cancel だけ進める（PR-1 の R5）。保存に何も無ければ R2 の照合
       （X が未解決、確定の前の照合）を経て送る（論証の「別のタブの再送の経路」と同じ）。単段の操作は、続ける前と照合の
       あとに保存の状況を読み直し（`copySaved`。差し戻し 1）、保存にあると確かめられなければ、段階に依らずメモリの写しで
       続け、閉じる際の注意を出す（保存が直って書けたら「一覧を更新する」で続く、と言い直す。保存の写しを失って書き戻せ
       なければ、その案内を取り下げる）。2 段の縮小で、保存にあると伝えた、または伝えていない http・confirm は、従来どおり
       照合だけで、保存からの再開に任せる。
     - **保存から再開した単段の操作**: 結果の種類を決めない失敗（進める直前の保存の読み直しの失敗、通信のエラーなど）も、
       初回の操作と同じく、手元の操作で結果を照合し、続けられる結果なら写しと保存の状況を操作ごとの通知に持つ（差し戻し 1）。
       保存を読めないあいだ、承認の流れが cancel 以外を進めない（R5）ことは変えていない。
     - **後続を確かめられない写しの片付け**（PR-2 のレビューの持ち越し）: provisional の写しで、検証済みの head が sentHead
       より先にあり、X が未解決でなく、sentHead の厳密な後続を読めない（親を持たない entry、前のチェックポイントより前で
       消えた entry）とき、`ProvisionalUnknown.stuck` とし、画面は「この記録を片付ける」を出す。押すと、Web Lock の下で保存と
       ログを読み直し、同じ条件が成り立つときだけ、この操作の写しを消す（`discardUnverifiable`）。権限ログには書かず、許可は
       変えない。このとき、この写しはもう何も付与しない（仮記録を送り直すのは head が sentHead と同じときだけ、確定は X が
       未解決のときだけ）。片付けたら「この操作の結果を確かめられません。今の許可は一覧で確かめてください」とだけ言う。
       head が sentHead に届いていない・同じ、後続を読める、X が未解決なら、片付けない。片付けを見送ったときは、写しを
       保ち、「この操作の記録は片付けませんでした…許可は変えていません」とだけ言う。片付けの操作は、承認・取り消しの再開
       （`resumeApprovals`・`continueApproval`）を呼ばない（差し戻し 1。続けるのは、その通知の続ける操作）。自動では
       片付けない。
     - `NEWER_COPY` の文は「これは、新しい版のページが保存した操作です。新しい版のページで続けてください」にした（PR-1 で
       始めて PR-2 が版 2 へ移した操作にも合う）。PR-1 のページ（`pr1-reader/` の固定の写し）の文は、配備した版のまま。
     - 残すもの: 2 段の縮小の承認し直しで、結果の種類を決めずに失敗した http・confirm のメモリの写しは、保存の状況を
       画面に渡さない（`NarrowedOnly` は変えていない）。保存に書けなかったときは、従来どおり照合だけで、保存からの再開に
       任せる（付与はしない）。写しを、保存にもメモリにも持たない（ページを閉じた）未解決の X は、PR-2 のまま。
     - 試験: 画面の `routes/clients/page.svelte.spec.ts`（PR-3 の節）、偽のログの `client-approval.spec.ts`・
       `client-provisional.spec.ts`（cancel の保存の状況、単段の手元の写し、片付けの条件）、実サーバの
       `client-append-recheck.integration.spec.ts`（単段の kind の ON で保存を書けない 2 件）。

各 PR では、修正の前に失敗する試験を先に置く。そして、基準のコミットでどの assertion が赤になるかを、PR の本文に書く。
レビュー -4・-5 の経路は必ず含める。

- -5 は実サーバで再現する。TestClock と `maintain_jobs` を使い（`crates/rime-server/tests/api_foundation.rs:51-67`、
  `jobs/sessions.rs:128-178`）、Web では隔離した SQLite の時刻を書き換える fixture を使う
  （`apps/web/src/lib/account/integration-support.ts:132-180,202-231`）。
- 境界の 1 秒前と、ちょうど 30 日を試す。
- 成功の結果を保存した操作の対照も置く。
- 期限切れの写しの試験には、期限だけを変えた、同じ形式の有効な写しを対照に置く（名前空間の違いや保留が無いことだけで
  緑にならないため）。
- 版 1・版 2 の両方で、サーバの受付の行（`known`）と権限ログの block が食い違うときに、**新しいジョブ**の A の署名が起きない
  ことを回帰の試験に足す。
- block をまたぐ既存のジョブの試験は、採った保証の境界に合わせる。
  - 版 1: block の前に許可を決めた実行の途中のジョブが、リースの有効なあいだに完了しうることを、既知の制限として観測する
    （失敗にしない。完了したかを記録する）。同じ block のあとで新しく判断したジョブは、署名しないことを検査する。
  - 版 2: block のあとに、古い認可（古い head）で署名の結果を返せない（T2 で conflict）ことを検査する。
  - 画面: 版 1 だけ、block・取り消しの確定と「止まった」に添え書きが出て、版 2 では出ないことを検査する。
- PR-3 の失敗の先行は、単段の操作で保存が失敗したときの画面の中の再開を赤にする形にする（「R1 まで止まったと言わない」は
  PR-1 で緑になるので、PR-3 では回帰の試験）。

### 5.2 確認ページと SW

IndexedDB の書き込みは 3.2・3.3 に従う。SW のジョブのロックは承認判断や診断の書き込み権限を兼ねない。

- 判断 C / L21。claim・steps・complete・release とジョブ Web Lock は SW だけ。ページはローカルの IndexedDB に
  判断を保存し、SW を起こし、対象ジョブの `GET /v1/jobs/{id}/outcome` を読める。旧 L16 の代行経路は撤去済み。
  SW は `rime-job:<account>:<job>` を取って処理する。別の端末間の排他はサーバのリースとログの一意タグが担う。
  リースもロックも入力待ちには保持しない。後始末は release を 3 秒、合計 5 秒で打ち切る。ロック解放後はその試行の
  HTTP・書き込み・メッセージ・通知を実行しない。
  L43 により、ロック内で記録した終端等の意図に基づく既存通知個体の片付けだけは独立して続けられる。
  片付けは通知の個体を照合して閉じる処理とその記録に限り、ジョブへの HTTP、状態の書き込み、ページへの知らせ、
  新しい通知の表示は行わない。
- **共有 SW のロック取得前の差し替え記録（L43）**。5.3 の予算内に状態が確定せず、既表示の承認通知を一般通知に差し替えるときは、
  ジョブロック取得前でも `approval_mailbox` の通知差し替え行一件の比較 put を許す（3.2）。
  ロック内で承認案内を表示・復元する側は、同じ承認行にその個体 ID を fence とともに記録する。
  SW は表示個体の instance・approval fence、現在の差し替え行（行なしも含む）、既存の掃除意図、同じ承認行の版を観測する。
  取引には `meta`・`permission_log`・`approval_mailbox` を含め、現行の origin・account・端末鍵と版、失効墓標がないこと、
  job に属する期限内の承認行と観測した fence・個体の対応、観測時から差し替え行・承認行・掃除意図が変わっていないことを比較する。
  引き継がれた一般通知の instance は、同じ承認の差し替え行に記録済みの現個体または直前の個体と照合する。
  新しい行に端末鍵・現行版・fence・元の個体と差し替え先の個体を固定し、既存の account/job のキーだけで書き換えない。
  終端を示す掃除意図、承認行の消失、失効や切替を確認した場合は古い個体を置き換えず記録を再作成しない。
  旧形式の通知行は新しい記録の権限を与えず、既存個体の照合・掃除にだけ使う。
  確認不成立・時間超過・保存失敗では、5.3 のジョブに結びつかない共通 tag の一時通知を使う。確定後に終端等が先に進んだ場合は、
  差し替えた個体だけに掃除を予約する。承認・終端・ログやジョブ HTTP の権限はこの put から発行しない。
  受け入れ試験では現行版の切替、失効、承認 fence 更新、終端処理を観測と put の間にそれぞれ挟み、
  記録を復活させず、既存の承認 tag を上書きしないことを確認する。通常の再 push が同じ fence なら従来どおり差し替え・復元でき、
  タイムアウトでは共通 tag を用い、利用者が消した通知は復元しないことも確認する。
- 最初の SW はロックの内側で、期限切れ応答の暗号文とイベント ID を作り、ログに暗号化した `approval_pending` を
  追記してから B の持ち分付き defer を送る。通信の再送は同じ SW が同じ本文をメモリに持つ間だけ。停止後は outcome と
  pending を照合し、未確定でリースが残るなら同じ端末が restart して新しい fence・nonce・候補で作り直す。既に承認待ち
  なら別端末でもログと outcome からフォームを復元できる。復号の途中状態・nonce・署名持ち分は IndexedDB に保存しない。
- **画面の導線**。初回表示、visible、pageshow（BFCache を含む）、SW の `approval.changed{account,job}` で
  ログを投影した IndexedDB の承認待ちを読む。サーバの状態と fence を照合してから前面のページを `/confirm` に移す。
  複数なら新しい順（期限の遅い順、同時ならジョブ ID 順）。同じジョブと fence に二重に移動しない。
  前面にいる間に自分で移るのはホームだけで、ほかの画面では承認待ちのリンクから確認を開く。利用者がほかの画面から
  ホームへ移ったときは、もう待っていた依頼へは移らない（t556。`docs/ui-sheets.md` 3.4）。
- **通知の着地**（t541）。通知は `navigate` にアドレス（`/#approve&…`）を持ち、押すと OS がそれを開く。WebKit はこの形の
  通知の `notificationclick` を SW に送らない。ホームが開いていればハッシュだけが変わり、ほかの画面では文書を読み込む。
  どちらもページが確認ページへ移す（診断の `source=native`）。
  iOS は、アドレスを届けずに Rime を前面に出すだけのことがある（ホーム画面に別の Web アプリがあると多い。WebKit の
  268797）。このときページに届くのは `visibilitychange` だけなので、前面に戻ったページは 1 秒アドレスを待ち、来なければ、
  待っている依頼のうち一番新しいものを自分で開く（`source=return`）。下に挙げる画面を除き、どの画面からでも、前の依頼の終わりの画面からでも同じ。
  一番新しいものを選ぶのは、依頼したアプリが 30〜60 秒しか待たないことと、押した通知が一番上のものである見込みが高いため。
  - 開く前に、サーバの状態・fence・期限と手元の行を照合する。開くのは、サーバが判断を待っている（`awaiting_approval`）依頼
    だけ。終わった依頼、期限の過ぎた依頼、どれかの端末が判断を処理している依頼（リースのある `open`）は開かない。別の端末で
    選んだばかりで、まだどの端末も処理を始めていない依頼は、サーバの答えでは分からないので、開くことがある。
  - 依頼を一つ開くまで、戻ってから 10 秒の間、続ける。開かないと分かった依頼（同じジョブと fence）は、この復帰の着地では
    聞き直さない。聞き直すのは、サーバの答えが得られなかった依頼だけ。手元の行が遅れて届いた依頼は、Rime が戻る前に
    受け付けたとログで確かめられたものだけを開く。ログの読みが失敗するか 4 秒で答えなければ、確かめられていないものとして
    扱い、これも聞き直さない（承認待ちの行には残る）。見張りは続ける。
  - 同じジョブと fence は、どの経路でも一度開いたら自分では開かない。アドレスが 1 秒の間に着けば、この着地はしない。
    遅れて着いたアドレスは、押した依頼なので優先する。OS が文書を読み込むので、同じ依頼なら同じ確認ページを開き直し、
    履歴の項目が一つ増える（ページからは止められない）。
  - **判断していない、期限内の依頼の確認ページは、別の依頼に入れ替えない**（新しい依頼でも古い依頼でも）。前後の画面が
    似ていて、読んでいたものと別の依頼を承認してしまうため。アドレスが着いたときだけは、利用者が選んだものなので移る。
    ほかの依頼が届いていることは、確認ページの上に残る行（スクロールしても見える）で知らせ、一度で移れる。
  - 離れると何かを失う画面も離れない: シートのガード、進行中の操作、入れかけの欄、読み取り中のカメラ、表示中の bunker URI、
    登録・端末の追加・復旧の画面、判断を送っている確認ページ。承認待ちの行だけを出す（`docs/ui-sheets.md` 3.4）。
  - アイコンで開いたときも、ページからは同じに見えるので同じに扱う。判断はしない。開いた直後の 1 秒は判断のボタンを
    押せない。
- **SW からの合図**。`notificationclick` は窓を開く・前面に出す補助。クリックによる遷移は登録済み SW からのみ受ける。
  共有確認の既存窓は origin・account・job で照合し、期限だけが異なる通知でも既存の確認を使う。
  承認待ちの再読込には登録済み SW の直接メッセージと同一オリジンの `rime-shared-approval` を使う。
  BroadcastChannel を先に送り、直接配送のための窓照会と配送は 250 ms またはジョブロックの所有期間の終了で打ち切る。
  どちらも ID の合図で、判断や遷移先を運ばない。表示は IndexedDB の投影とサーバの outcome を照合する。
  SW は同一オリジンの窓からの合図を受ける。ホームと、起動に失敗した・
  続いている画面に、`/diagnostics` の導線を置く（`docs/ui-sheets.md` 3.5）。
- **期限（L19）**。補正した API の時刻で比べる。時刻取得と WASM 初期化には上限を設け、時刻が得られない場合は
  端末時刻だけで有効な claim を打ち切らない。push と URL の期限は目印で、有効な期限は outcome から得る。
  SW 内の従来の早い ask タイマーは廃止。期限切れまたは閉鎖を確認したフォームは破棄する。
- **判断と再開（L23 の更新）**。ページは IndexedDB 内の `ready` を条件に、対象の account・端末鍵・job・approval fence・
  表示 digest を付けて `submitted` に変更する。同じフォームの二重入力は上書きしない。登録済み SW に
  `approval.resume{account,job}` を送って起こし、SW は `waitUntil` で保存値を読む。合図を失ったらページの
  初回表示・復帰または前面の間隔を空けた確認で起こし直す。SW は outcome と最新ログを確かめ、暗号化した共有判断
  `approval_choice` を追記する（同じ待ちでは先に追記した一件だけ採用）。同時に別の端末が選んでも勝った記録を
  使い、他の入力は消費済みとして廃棄する。ページは `submitted`（端末に保存）・`accepted`（共有判断が確定）・
  `done`（サーバで応答が確定）・`closed`（応答なく終了）を分ける。別端末の採用は「別の端末で受け付けました」。
- **再開を起こす側**。ページの保存・SW の案内 push・前面ページの初回表示／復帰は直ちに `approval.tick` を起動する。
  一つ以上のジョブが S2/S3 の間、アカウントの前面ページは 5 秒ごと（通信障害時は 5→10→15 秒）に同じ合図を
  SW へ送る。1 アカウントにつき重複起動をまとめ、各ジョブはロック内で最新ログと outcome を読み、未処理のローカル
  判断の再送、共有 choice の発見、古いフォームの差し替え、新しい待ちの投影を行う。期限、終端、失効、ページがすべて
  非表示になった時点でタイマーを止める。初回・復帰はローカル行がなくてもログの有効な pending を探す。
- **SW の入れ替え中**（t521）。新しい SW がインストール中か待機中の間、ページは `approval.tick` と通知の掃除を送らない。
  入れ替わったあとの `controllerchange` で、どちらも新しい SW へ送る。利用者の判断（`approval.resume`）は待たせない。
  Chromium（159 で確認）は、終わらせている途中の古い SW にイベントが届くと新しい SW を待機のまま残す（最長 5 分）。push などが
  重なった場合に備えて、ページは 3 秒たっても待機中の新しい SW に、`skipWaiting` の呼び直しを一度だけ頼む（`lib/ui/worker-update.ts`）。
- **規則が新しくなったとき**（t533）。追記が 409 で断られ、`GET /v1/server` の `rules_id` がこの版のものと違えば、SW は
  「Rime が新しくなりました。一度開くと更新が終わり、署名を再開します。」を出す。一つの版からは一度だけ（印は Cache Storage に 30 日）。
  その後の push は、音なしの「要求を受け取りました。開くと状況を確認できます」を共通の tag で出す。Chromium では前の通知と置き換わる。
  iOS は置き換えないので、31 秒を過ぎた前の通知を次の push で閉じる。案内は、別の規則を持つ SW が動いた後の掃除で閉じる。
  古い画面は、下の「メモリに残っていた画面」のとおり自分で読み込み直し、できない間は読み込み直しか開き直しを案内する。更新した別の端末が先に新しい規則で書くと、古い版は追記の前に
  ログの検証で止まる。このときも、サーバに改めて聞いた `rules_id` が違えば同じ案内にする（`sync/newer-rules.ts`）。同じか、
  聞けないときは、検証の失敗の文のまま。どちらでも止まることは変わらず、変えるのは文とボタンだけ。サーバの言う `rules_id` は
  確かめられないので、検証の失敗が残した照合情報はこのときも「診断」に出す。開き直した画面がまだ同じ規則で動いていて、違いも
  残っていれば、読み込み直しだけを勧めることはやめ、更新が終わらなかったことと「診断」を案内する（`ui/opened-again.ts`。
  違いに会った時刻と自分の規則を localStorage に控え、その後に読み込まれた文書だけがそう言う。ログを使えたら消す。t542）。
- **メモリに残っていた画面**（t548、`lib/ui/newer-version.ts`）。iOS はアイコンで開くと、残っていたページを読み込まずに前面へ
  出す。通知で開いたときも、読み込まないことがある。そのときブラウザは新しい SW を探さない。ページは前面に戻って 3 秒後
  （通知のアドレスと着地を先に通す）に `registration.update()` を呼び、前面にいる間も 1 分に一度まで呼ぶ。判断を待つ依頼を開いている間と、登録・端末の追加・復旧の画面では、
  規則の不一致で止まっているときを除いて呼ばない。キットの作成中は呼ぶ。待ちは「端末」を離れても残るので、止めると更新の
  機会がなくなる（t556）。SW の入れ替えでは、画面のキットの待ちは失われない。続けて `/_app/version.json` を読み、配られている版が
  自分と違えば自分を読み込み直す。時機は、前面に戻ったとき。規則の不一致で止まっている間は、前面にいるままでもよい。
  着地で離れない画面（`docs/ui-sheets.md` 3.4）、承認待ちがある間、キットの作成中、通信がないときは読み込み直さない。
  承認待ちの箱が応答しない間は、どちらの条件でも、判断を待つ依頼があるものとして扱う（t542）。同じ版のためには
  一度だけ（印は `sessionStorage`）で、読み込んでも古いままなら繰り返さない。新しい SW と古い画面が同時に動く間に壊れうるのは、
  両者が共有するメッセージと保存の形（新しい版の保存は、古い画面からは開けない）。どちらも同じなら、古い画面のまま使える。
- **読み込めなかった画面**（t568、`routes/+error.svelte`・`lib/ui/page-reopen.ts`）。まだ読んでいない画面をつながらないまま開くと、
  そのファイルの `import()` が失敗し、開いている文書は失敗を覚え続ける。つながった後も、文書を読み込み直すまでその画面は開けない。
  SvelteKit は起動のときにエラーの画面も読み込むので、そこで「Rime につながりません」と言い、つながったら自分で読み込み直す。
  アドレスは変わらないので、確認ページなら同じ依頼が開く。
  - **先に確かめる。** つながらないまま読み込み直すと、Rime の画面ごと失う（iOS では終了して開き直すしかない）。`/` の HTML が
    届き、それが Rime のものであるときだけ読み込み直す。サーバやプロキシのエラー、ログインを求める網の画面では読み込み直さない。
    「もう一度読み込む」も同じ。SW が知らせた通知の行き先（`location.assign`）も先に確かめ、つながらなければ文書のまま移る。
  - **確かめる間隔。** 前面にいる間だけ。開いたとき、前面に戻ったとき、`online` のときと、その後は 5 秒ごとに 12 回まで、続けて
    30 秒ごと。
  - **自分で読み込み直すのは、1 時間に 3 回まで、1 分以上あける。** 時刻を `localStorage` に控えるので、iOS がページを起動し直しても
    数え続ける。控えられなければ、自分では読み込み直さない。ボタンは回数に入れない。3 回を使い切った後も同じ間隔で確かめ、
    Rime につながるかどうかと、つながったらボタンを押すことを画面で言う。
  - **画面を開くとき、JS の `modulepreload` を使わない**（`vite.config.ts` の `build.modulePreload: false`）。WebKit は、そのリンクで
    届かなかったファイルを、文書を読み込み直しても失敗のまま扱い、サーバに尋ねない。CSS は読み込み直すと戻るので、先読みを続ける。
    代わりに、画面を初めて開くときは JS を順に取るので、応答に 100 ms かかる回線で 100〜200 ms ほど遅くなる。二度目からは
    変わらない。製品のビルドは `scripts/check-module-preload.mjs` が確かめる（CI に WebKit は無い）。
  - **失うものがあるときは読み込み直さない。** 入れかけの欄・進行中の操作・表示中の bunker URI（`workOnPage`）と、通知の着地の途中では
    待つ。作成中のキット（`kitWait`）は文書のメモリにだけあるので、ボタンも出さず「端末」へ案内する。登録・端末の追加・復旧の画面が
    読み込めなかったときは、まだ何も始まっていないので読み込み直す。
  - **Rime の誤りと分ける。** `hooks.client.ts` が、ファイルが届かなかったときの各ブラウザの文（`isLoadFailure`）だけに印を付ける。
    ほかの誤りは「画面を表示できません」、無いアドレスは「ページが見つかりません」と言い、どちらも自分では読み込み直さない。
  - HTML が届かないまま Rime を起動したときと、つながらない間に OS が通知のアドレスで文書を読み込んだときは、この画面も出せない
    （次の項）。HTML だけが届き、起動に要る JS が届かなかったときも出せない（その次の項）。
- **つながらないままの起動**（t569、`service-worker/offline.ts`）。HTML が届かないと、iOS はシステムのエラーの画面を出し、つながった後も
  終了して開き直すまで残す。そこで SW が、文書の読み込み（GET）にだけ応える。網には一度だけ尋ね、失敗したとき、または 20 秒たっても
  応答がないときに、SW に書いてある画面を 503 で返す。見出しとボタンの言葉は上の「読み込めなかった画面」と同じ。
  - **5xx も、この画面に置き換える**（t578）。Rime の配信は HTML を 5xx で返さないので、それは手前のプロキシや静的ホストの画面で、
    つながった後も残る。状態は元の応答のものを付けて返すので、開発者ツールでは原因が分かる。
  - **ほかの応答は、4xx も転送もそのまま通す。** ログインや確認の画面は、利用者に届かなければならない。Rime の HTML はどこにも
    残さないので、いつも今の版が開く（[server-storage.md](server-storage.md#アプリのファイルのキャッシュ)）。
  - **開き直し。** 画面は同じアドレス（`#` の後ろも）を読み込み直す。前面にいる間だけ、3・10・30・60・120 秒後と、その後は 300 秒ごと、
    `online` のとき、前面に戻ったときに `/_app/version.json` を尋ね、2xx のときだけ読み込み直す。サーバーが誤りを返し続けても
    読み込み直さない。`version.json` は届くのに HTML が届かないときのために、一度自分で読み込み直したら、時間による次の読み込み直しは
    5 分あける。その間は尋ねる間隔を 60 秒より延ばさないので、次は 5〜6 分後に来る。ボタンはいつでも読み込み直す。
  - **この画面の間に押した通知。** SW は開いている窓に、押した依頼のアドレスをメッセージで渡し、それで届いたと数える（C6 R1、R2）。
    画面はそのアドレスを自分のものにするだけで、判断には触れない。その後の読み込みは、画面の時計でもボタンでも、最後に押した依頼を開く。
    5 分の間隔は数え直し、すぐに `version.json` を尋ねる。受け取るのは、この画面を動かしている SW からの、`confirmUrl` が書く形の
    アドレスだけ。アプリの画面が出ている窓の扱いは変わらない。アプリ（`/clients`）への通知は、この画面では受け取らない。
  - **秘密を持たない。** 画面は、自分の CSP（`default-src 'none'`、応答ごとの nonce、`connect-src 'self'`）を持つ定数で、残すのは
    最後に自分で読み込み直した時刻だけ（`sessionStorage`）。
  - **この処理の誤りで Rime を開けなくしない。** 起動はすべてここを通る。何も import せず、保存を読まず、SW のほかの部分より先に登録する。
    自分の仕事は `respondWith` の前に終えるので、そこで誤れば網が応える。
  - **ほかの要求を待たせない。** fetch の受け口があると、開いているページのすべての要求が SW を通り、計算中の SW を待つ。`addRoutes` の
    あるブラウザでは、文書の読み込みのほかを SW から外す。無いブラウザでは待つ。文書の読み込みは navigation preload で、SW の起動と
    並べて尋ねる。
  - **新しい SW の有効化を、保存に待たせない。** `activate` が終わるまで、ブラウザは文書の読み込みを SW に渡さずに待たせる
    （Chromium は 100 秒たっても、WebKit 27.2 は 70 秒。WebKit は、受け口の無い SW なら待たせない）。その間は 20 秒の期限も内蔵の画面も働かず、保存が応答しなければ（3.2 の B1）Rime が開かない。だから
    `activate` が待つのは `clients.claim()` だけで、保存にも通知の一覧にも触れない。通知の掃除は、次の push、ページの起動時と
    前面復帰、`controllerchange`、前面にいる間の 30 秒ごとの合図がする。
  - SW がまだ無いとき（入れた直後の最初の起動、サイトのデータを消した後）には効かない。キットの origin には SW が無い。
- **起動のファイルが届かないとき**（t578、`app.html` の見張り）。HTML は届いたのに起動の JS が一つでも届かないと、白い画面のまま残る。
  ホーム画面のアプリには、読み込み直すボタンが無い。そこで HTML に書いた小さなスクリプトが、Rime が何か描く前の失敗
  （`unhandledrejection`）に気づき、箱を出して、つながると読み込み直す。
  - **先にファイルを取り直す。** `/` の HTML から起動の JS の名前（`/_app/immutable/` の `entry`・`nodes`・`chunks`）を読み、全部が
    JS として届いたとき（型の大文字と小文字は問わない）だけ読み込み直す。古い WebKit は、届かなかった `modulepreload` を次の文書でも失敗のまま扱う。取り直すと忘れる
    （WebKitGTK 2.52.6 で確認）。リリースで名前が変わっていても、いまの HTML の名前で確かめる。
  - **自分で読み込み直すのは 5 分に一度まで。** 印は「つながらないままの起動」の画面と同じ（`sessionStorage` の `rime.offline-reload`、
    時刻だけ）。ボタンは数えないが、同じように先に確かめる。確かめるのは前面にいる間だけ。
  - **始まった Rime には触れない。** 何か描いた後は、箱も読み込み直しも無い。読み込み直す直前にもう一度確かめる。ふつうの起動では、
    何も尋ねない。
  - **遅い回線を切らない。** 20 秒たっても何も描かれず、失敗もしていないときは、まだ読み込んでいるとみなす。時間がかかっていると言い、
    ボタンを出すだけで、自分では読み込み直さない。応答の無いファイルは、ブラウザがあきらめたときに失敗になる。
    ボタンは、応答の無い要求を 20 秒であきらめて、そのファイルを取り直す。
  - **起動の間に押した通知。** 見張りは最後に押したものを一つ、ページのメモリにだけ覚える（`rimeTap`）。受け取り方と確かめ方は
    「つながらないままの起動」の画面と同じ（動かしている SW からの、`confirmUrl` が書く形のアドレスだけ）。
    - 起動が失敗したら、画面のアドレスをその依頼に替え、すぐに確かめ直す。その後は時計でもボタンでも、最後に押した依頼を開き、
      5 分の間隔に待たせない。
    - 遅いだけのときは、アドレスを替えず、続いている読み込みも切らない（SvelteKit は、起動の途中で読んだアドレスを後で書き戻す）。
      始まった Rime が、通知を受け取り始めるときに一度だけ引き取り、届いたばかりのメッセージと同じ所で確かめ直して、同じ文書の
      まま開く。画面が出ないふつうの起動でも同じ。送り主は、届いたときの SW と比べる（引き取るまでに新しい版に替わることがある）。
      遅い間にボタンで読み込み直すときは、押した依頼のアドレスで読み込む。
    - Rime が引き取った後は、見張りは覚えず、何もしない。
  - **文は、分かったことだけを言う。** ファイルが届かない（つながらない）、届くようになったが間隔が残っている、ファイルは全部届くのに起動が
    失敗する、の三つを分ける。誤りの中身とアドレスは出さず、残さない。
  - スクリプトは CSP のハッシュで許す（`vite.config.ts` が `app.html` から計算する）。`unsafe-inline` は使わない。
  - HTML が途中で切れたときと、CSS だけが届かないとき（見た目が崩れたまま動く）には効かない。キットのページには無い。
- 共有判断を検証した SW は `claim{approval_fence}` を送る。別端末の `conflict` では、次の tick で状態を読み、成功
  または lease の失効を観測する。claim の再試行は最新の `lease_expires_at` または `retry_after_ms` 到達後。
  release・取り消し済みリース・失効で先に待ちへ戻った場合は現在の fence で直ちに競う。S3 で停止した同一端末は
  有効なリース参照で restart できる。参照や restart の応答を失った場合は、まず outcome の待ちを読み、同じ待ちなら
  `claim {approval_fence}`（本文 `{}` は不可）で現在のリースを取得する。自己の有効なリースを返した場合は得た
  lease ID・fence で restart してから使う。待ちに戻っていれば新規リースを使い、他端末が持てば期限／release を待つ。
  待ちの fence が変わった場合は旧判断を廃棄し、現行の待ちを再照会する。常にログ追随と L17（4.4.5.2）を通す。
- **全端末が止まった場合**。初回案内は繰り返さず、前面のアプリや次の通常の起動機会があるときに SW が自動で再開する。
  この間の画面は「判断は保存済みです。処理が完了していない場合は、期限までにいずれかの端末で Rime を開いてください」。
  共有判断が確定していれば再入力を求めない。狭める変更・表示不一致で新しい fence に移った場合だけ再度確認する。
  通信障害を回復できれば次の tick で進む。共有判断の確定とクライアントへの応答完了は分けて表示する。
- 確認画面には「依頼元が先に時間切れになった場合、承認後に依頼元で同じ操作を送り直してください」を添える。
  依頼が Rime に届いてからの時間（サーバの受付の時刻と補正した API の時刻の差。受付の時刻は、ログの最初の
  `approval_pending` の `validUntilMax` から 3600 + 120 を引いて求める。後の回の記録は署名時刻）も出し、
  30 秒を過ぎたら、アプリが待つのをやめているかもしれないこと・承認はまだできること・アプリで何も起きなければ
  アプリで同じ操作をすることを伝える（nostr-tools の既定の待ちが 30 秒。Rime はクライアントが去ったことを知らない）。
  期限切れ応答は保存済み候補がある受信ジョブで、オフライン端末に依存せず公開する。Relay やクライアントの購読が
  終わっていれば受信は保証できない。預けたイベントの時刻も署名時点で固定し、Relay が古い時刻を理由に拒んでも
  署名し直さない。最初から未取得・未復号の要求は要求 ID を取得できず、承認待ちや候補は作らない。

- **実装の状況（I3a、L35）**。WebApp と SW を `VITE_RIME_JOB_PROTOCOL=2` で同時にビルドしたとき、
  `RIME_JOB_PROTOCOL=shared` のサーバを使用する。I6 PR 4 以降、未指定のビルドとサーバの既定値は shared（API 2）。
  legacy（API 1）を使う場合は WebApp・SW・キットに `VITE_RIME_JOB_PROTOCOL=1`、サーバに `RIME_JOB_PROTOCOL=legacy` を明示する。
  `ServerInfo` の値によるモード切り替えは行わない。SW は outcome とログを照合して承認待ちを投影し、
  ページは判断を IndexedDB に保存して SW を起こす。接続承認は自動許可が空の明示的な minimal と拒否を提供する。
  前面にいる間の自動遷移はホームだけで、同じジョブと fence には一度だけ。
  確認ページ以外の各画面の承認待ち件数から確認を開き直せる。確認画面は outcome で照合した期限を補正時刻で数える。
  SW は遅着 push で承認を一般通知に置き換える前に、
  通知の個体 ID と承認 fence を IndexedDB に記録する。未表示の待ちを tick や resume でも知らせる。
  終端等の通知掃除の意図も、承認行を変更・削除する取引で記録する。後続の push、tick、前面復帰と、SW が入れ替わったときに開いている
  ページ（`controllerchange`）が再試行する。SW の `activate` では行わない（上の「つながらないままの起動」）。
  要求が終わったとサーバから読んだときの意図は、掃除が済んでも消さず、「済み」の印を付けて 2 時間残す（t557）。共有ログの待ちは
  次のチェックポイントまで残るので、push や tick のたびに同じ要求を尋ね直さないための印。同じ端末の登録の印がある要求は、
  確認の対象から外す。そのジョブの通知（自動処理の結果を除く）が表示中か通知一覧を読めない、判断の確定がまだ、承認行がある、の
  どれかなら外さない。エラー・404・途中で切れた掃除は印にならない。
  種類別の表示、詳細ポリシー、テンプレートの展開と設定画面は I2b・I3b で追加する。
  版 2 の通知では申告名を使わず、クライアント鍵の短縮を表示する。
- **実装の状況（C6 R1）**。版 2 は通知タップの受信、クライアントの照会と遷移の結果、
  承認待ちの合図の送受信、ジョブの段階を端末内の診断に記録する。目的の URL が既存窓に無く、移動と合図の送信も
  失敗した場合は確認 URL で `openWindow` を試す。iOS がタップを配信する条件は実機で切り分ける。
- **実装の状況（C6 R2）**。版 2 の SW は同一オリジンの窓に現在の確認ルートを照会し、SvelteKit の内部遷移の後でも
  同じジョブの窓を再利用する。照会は 250 ms で打ち切る。端末内の診断に通知の表示段階、共通 tag への切り替え、
  通知一覧・差し替え記録の照会結果を記録する。復号前の表示は要求の種類を限定しない。

### 5.3 通知と履歴

- 共有ジョブでは、iOS が求める push ごとの可視通知を最優先し、同じジョブの通知を 1 件に集約する（I1）。
  iPhone では、出した通知を新しい通知で置き換えることも、30 秒以内に閉じることもできない（WebKit、下の既知の制限）。このため
  結果が分かる前に通知を出さない。SW は push の `waitUntil` の中で、到着から 5 秒（`PUSH_NOTICE_BUDGET_MS`）を承認待ちや自動処理の
  確定を待つ予算にし、確定したら最終の通知を直接出す（t516）。記録のある iPhone の処理は 2.2〜4.4 秒。WebKit のソースでは SW の
  処理の上限が 10 秒、通知の無い push と数えるのが 30 秒。予算の時計は push の到着で始まり、保存・ネットワーク・ロックのどれも待たない。
  表示 API の成功を push ごとに数える。失敗や保留時は、到着から 6 秒の範囲で、ジョブの表示列から独立して共通通知を再試行する。
  iOS が SW を止めていて 6 秒を過ぎてから動いた場合も、最初の一回は必ず試みる（t518）。
  通知一覧の照会を含む個別表示の準備が 350 ms を超え、共通通知の表示が保留しているまれな経路では、その push の可視通知は 1 件以上で、L56 の例外として一時的に最大 2 件になることがある。
  この 2 件は main に残る既知の制限。表示枠の調停器（下の「I3d+ 通知の表示の調停」）の有効化は見送った（L93）。
  push の処理が終わるまでに表示の成功を確認できなかった場合は診断に残す。OS が表示を拒否し続ける場合、SW から表示を成立させる手段はない。
  未確定、例外、予算切れ、ジョブロックが取れない場合は、push の処理中に「要求を受け取りました。開くと状況を確認できます」を表示する。
  結果が分からないので、どの結果でも本当になる文にし、承認が必要とは言わない。
  この端末がその要求を手に持っているか、別の端末が持っていると読んでいて、その間に同じアカウントのどれかの要求について
  端末の保存とサーバが答えていれば、「要求を処理しています。開くと状況を確認できます」にする（t552）。順番待ちの要求は自分の状態を
  まだ読んでいないので、この文でも、すでに終わっているか期限切れのことがある。iPhone ではこの通知を後から直せず、処理が終わっても
  次の push か Rime を開くまで残るため、何かが待っているとは読めない文にする。
  同じ要求の次の push が、先の push の処理中に届いたら、自分の 5 秒の範囲で先の結果を待ち、同じ結果を言う。先の push が承認の案内を
  出していれば、音なしの共通通知にする。先の push が何も分からずに終われば（見張りの時間切れ、失敗、読み取りの中断）、次の push が
  ジョブのロックを取り直して outcome を自分で読む。初回 defer の案内の push がこの間に届いても、承認の案内はここから出る。
  claim から始まる処理は、どの push も多くても一度（t557）。例外は、ログの新しい記録に負けて claim を使い切った push だけで、
  もう一度だけ処理する（下の t567）。ロックを最初の試み（0.3 秒ほど）で取れた push は、誰も待たずに進み、要求が処理待ちなら
  claim する。先の push を待ってから引き継いだ push は、待った push のどれかが claim に進み、「別の端末が持っている」と断られて
  いなければ、読むだけで claim しない。待った push が claim に進む前に失敗したか打ち切られたとき、または「別の端末が持っている」と
  断られたときは、自分の読み取りで要求が処理待ち、承認待ちなし、どの端末のリースもなしの場合だけ claim する。
  push が次の push に渡すのは、自分の claim と、自分が待った push から受け取ったことだけ。待たなかった push や別の SW の push が
  claim したかは伝わらない。同時に二つの端末が処理しないことは、サーバのリースが守る。
  保存済みの判断がある承認待ちは、どの push でも今までどおり実行する。
  別の端末が処理していれば（claim の `conflict`）、終わっても push は来ないので、5 秒の範囲で 1 秒おきに outcome を読むだけで確かめ、
  終わっていれば「この要求は処理済みです」と言う。どちらも、待っている間の失敗や無応答で 5 秒を延ばさない。
  二つの端末が別々の要求を同時に処理すると、一方の記録でもう一方の claim が無駄になり、4 回を使い切ることがある
  （`overtaken`、4.4.5.2。残っていたリースを最初の claim で取り替えた処理では、その後の 3 回を失えば使い切る）。
  そのときだけ、push は順番を次の要求に譲り、1〜1.5 秒（乱数）待って outcome を読み、要求が処理待ちで、承認待ちがなく、
  どの端末のリースもなければ、もう一度だけ処理する（t567）。二度目の処理は次の配送と同じ新しい処理で、
  ログを読み直して判断し、一度目の判断・リース・nonce を使わない。待っている間のブロックやログアウトはそこで効く。
  待っている間に終わっていれば、処理はせず、終わり方を言う。ただし、中立の通知を先に出していれば、それが残る。
  拒否・上限・通信の失敗・ほかの理由で失ったリースの後にはしない。push の到着から 12 秒の打ち切りまで 5 秒以上残って
  いなければ、しない。この時間は経過時間で数え、途中で端末の時計が直されても変わらない。
  二度目が同じように終わっても、三度目はない。一つの要求の claim は、端末と push ごとに最大 8 回、
  ECDH は、復号と暗号化の要求で最大 16 回、ほかの要求で最大 8 回になる。
  ログの記録が別の端末のものか、同じ端末の別の画面や処理のものかは区別しない。どちらに負けても、二度目をする。
  通知の文は、その push が確かめたことだけを言う（`JOB_NOTICES`）: 承認待ち、判断を処理中（共有のログに判断が載ったときだけ）、
  上限のために後に回した、判断を反映した（サーバが応答を受け付けた。アプリへの到着は確かめられない）、自動処理した、Rime が自動で断った、処理できずエラーを返した、処理済み、期限切れ、終了。
  Rime が自分で断った要求に「拒否しました」とは書かない（利用者は何もしていない）。
  サーバが処理を短い時間の上限のために断ったとき（`retry_after_ms` の付いた `rate_limited`）は、
  中立の文の代わりに「短い時間の上限に達したため、この要求を後に回しました」と
  音なしで言う（t561）。判断が共有のログに載った後なら「判断を受け付けました。短い時間の上限に達したため、処理を後に回しました」とし、
  もう一度押す必要があるとは読めないようにする。どちらもその要求へのリンクを持ち、後で処理されても期限が切れても本当のままなので、
  数も約束も書かない。端末が利用者に聞いている間は承認の案内を優先する。先の push が前者だけを知って終わったときは、
  待っていた push が何も分からなかったときと同じに引き継ぎ、outcome を自分で読む。
  待っても空かない上限（接続を覚えておくアプリの数など）には `retry_after_ms` が付かないので、これらの文は使わず、ほかの失敗と同じ文のままにする。
  すでに終端だったジョブへの遅着 push には、終わり方を書いた共通の静かな一時通知を出す。
  端末が利用者に聞くと決めた後（承認待ちが共有のログに載った後）は、サーバの defer の応答が失われるか遅れても、その端末は
  手元の表示情報で承認の案内を出す（`asking`）。サーバが defer を明確に断った場合は出さない。中立の通知が先に出ていて、
  その後に応答が失われたときも、push の終わりに承認の案内を足す（t518）。中立の通知の後に承認待ちと分かったが、同じジョブの通知が
  すでに 2 件あるか一覧を読めず、承認の案内を出せないときは、共通の「確認が必要な要求があります…」を足す（t552）。
  その後に確定したら、表示中の一般通知の個体を閉じてから最終の通知を出す。
  旧通知は照会した個体を明示的に閉じ、新しい通知にはジョブの tag と `renotify: false` を使う。
  初回 defer の案内は処理端末を除く全適格端末に一回分配る（4.4.4）。各 SW は outcome と E2EE の表示情報を照合して承認案内を出す。
  承認行の I3c の記録か、通知一覧の同じ job・fence の個体で、承認案内が表示済みと確認できた場合は、
  再送された案内の push に音・振動なしの共通通知を出し、表示中の承認案内があれば残す。
  記録が欠けているか fence が異なる場合は、その push から承認案内を復旧できる。
  承認案内は、ジョブロック内で同じ fence の案内が実際に表示されたことを照会または表示 API の成功で確認してから
  `approvalNotified` を記録する。初回の一般通知を利用者が消しても、未表示の現行 fence は未表示のまま扱う（I2）。
  L59。通知一覧・置き換え記録の照会が不明か、先に始めた表示が未確定の間は、共通通知で承認が必要な可能性を知らせる。
  旧版からの更新直後も、Cache のキーが無いことを 0 件とはみなさない。最初に成功した照会で表示中の個体を取り込む（I3）。
  信頼できる一覧が取れ、先行表示が確定し、空き枠がある最初の tick・push・ページの起動で、未表示の現行 fence を再照合して案内する。
  前面の同一 origin・account・job の確認ページから現行の経路を確認できる場合も、音・振動なしの共通通知を使い、承認案内への差し替えを控える。
  前面の確認ページを確かめられない場合は通常の照合に従う。
  詳細が有効な端末は復号済みのアプリ名、署名／暗号化／復号、
  承認待ちか自動かを表示する。v3 では申告名・ホストを 5.5 の「未検証」と C の識別子つきで本文に表示する。
  L26 に従い、27235 は検証した URL の origin とパス、HTTP method を表示する。URL のパスは URL パーサが直列化した
  pathname をテキストで表示し、64 Unicode スカラーを超えると先頭 32 と末尾 31 の間を `…` にする。クエリがあれば
  値の代わりに `?…` を付ける。空のクエリも問符を含む URL なら同じ扱い。フラグメントは通知に含めない。詳細オフは一般の文言。9734 は金額と相手の公開鍵の短縮を出す。
  テキストと長さは 5.5 と同じ制限を適用し、省略する場合も「未検証」、method、金額、相手は省かない。
  要求本文・秘密・メッセージ本文は使わない。アプリ内の確認は URL の全体をテキストで表示する。
- bunker URI でつながった `connect`（4.4.7）は、「自動処理を通知する」がオフでも、使った端末に必ず知らせる。詳細がオンなら
  「未検証」を付けたアプリの名乗り・範囲で追加した自動署名の種類・切断の案内、オフなら「アプリがつながりました。開いて
  確かめてください」。承認が要るとは言わない。タップすると、そのアプリの詳細（切断のボタンがある）を開く。別の端末が先に
  処理し終えた後に push を受けた端末も、同じものを出す。
- 端末ごとの設定は「通知に詳細を出す」（既定オン、オフで一般の文言）と「自動処理を通知する」（既定オフ）。
  自動処理の通知をオンにした処理端末は、照合済みの結果を出す。照会が不明なら共通の表示を試みてから照会し直し、照会と空き枠の確保ができれば、照合済みの自動の結果の表示を要求する（`showAutomatic`）。共通の後に要求するが、表示の成功の順は保証しない。オフで予算内に確定した場合は、共通の静かな一時通知を出して
  片付けを予約する。共通の通知も「要求を自動処理しました」「Rime が要求を自動で断りました」のように結果だけを言う。一般通知がすでに出ている場合はその片付けの予約を使う。初回に iOS の「プレビューを表示 → ロックされていないときのみ」を案内する。ロック画面での詳細の
  隠し方は OS の設定に従う。
- 一時通知（競合・自動がオフ・sync・devices_changed 等）は現行の WebKit 対応で 31 秒以降の最初の機会に閉じる。
  表示の印の期限（120 秒）が過ぎた後に開いた場合も、31 秒以上たった一時通知はその場で閉じる。
  **iPhone でできるのは、SW が動くときに閉じることだけ**（Rime を開いたとき、次の push の終わり）。要求が終わった時刻に
  ロック画面から消す手段は無い。「つながりました」の通知は、切断の入口なので片付けない。
  ロックや SW の延命でその時刻まで待たない。版または個体 ID を照合して、同じ tag の新しい通知を閉じない。
  承認・期限切れ・失効時は閉じられる端末で片付け、他端末は次の push・初回表示・visible・pageshow で outcome を
  確認して掃除する。置き換えを記録した一般通知は、表示直後の IndexedDB 照会が不明でも、後続の掃除で個体 ID を
  置き換え記録と照合する。現行または直前の置き換え個体なら承認案内の復元に使う。記録が失効していれば個体 ID で
  片付けを予約し、通知一覧を取り直して同じ個体が残っている場合に閉じる。
  照会が不明な間は個体を残す。置き換え記録を保存したあと、旧個体を閉じる前に有界の一覧照会で同じ個体を確かめる。
  利用者が先に消していれば、今回の置き換え記録を個体 ID で照合して解除し、一般通知から承認の案内を復元しない。
  一覧または解除が不明なら共通通知に退避する。最後の個体照会から旧個体を閉じて新しい表示 API を呼ぶまでの間に
  利用者やブラウザが個体を消すことはあり、SW はその消去を自分の `close()` と区別できない。
  終端が表示に先行した場合は、表示した個体と置き換え記録の再照合で片付ける。
  古い通知を押したら対象ジョブの
  `completed` なら、選ばれた応答の暗号化された履歴を照合して「承認しました」「拒否しました」、誰にも聞かなかった要求なら「自動処理しました」
  「自動で断りました」、同じ要求への応答の再送なら「前と同じ応答を送りました」（照合できるまでは「まだ確認できていません」で、誰かが選んだとは言わない）、
  `expired_with_response` なら「期限切れ」、`closed` なら「終了しました」、サーバが知らない要求なら「見つかりません」。
  要求の通知と、結果が分からない共通の通知は、確認ページを開く。確認ページはすぐに「要求の状態を確認しています」と出し、
  まだどの端末も処理していない要求なら、SW に処理を一度だけ頼む（`approval.resume`）。SW は push と同じ照合・ロック・リース・
  許可で処理するので、通知やリンクが判断を決めることはない。終わった要求、別の端末が処理中の要求、知らない要求は始めない。失効したアカウントの内容は表示しない。
  結果の画面で別の依頼がこの端末の判断を待っていれば「次の依頼を確認する」を出し、3 秒後に自分で開く。開いた直後の 1 秒は判断のボタンを押せない。
  WebKit が早期の `close()` を受け付けない場合は、旧個体の片付けを I3c の記録に予約し、31 秒以降の最初の機会に
  個体 ID を照合して閉じる。同じジョブに結びつく通知は、旧版からの更新直後も最大 2 件とし、3 件目に当たる push には共通通知を出す（I4）。
  旧版がすでに 3 件以上を残した場合は追加を止め、照会後に片付ける。OS が早期 close を拒否した個体は、その場では消せないことがある。
  すでに一般通知が表示され、早期の `close()` が効かない状態で未確定の push が続いた場合も、確定時の差し替えに備えて共通通知を使う。
  2 件はジョブに結びつく通知の上限で、通知センター全体の件数には共通の一時通知も含まれる。共通の一時通知は専用 tag を持たない。
  本文は確かめたことだけを言い（上の `JOB_NOTICES`）、結果が残っていれば確認ページへのリンクを持つ（t516）。
  承認待ちを確かめた後の共通通知（「確認が必要な要求があります…」）は、同じ fence の表示済み、または同じ確認ページの前面を確認できた場合だけ `silent: true` を指定する。
  通知の照会が不明、または先行表示が未確定の間は、OS の既定の音・振動に従う。
  タップで確認ページを開く。終わった要求の共通通知はホームを開く。再送された案内では承認案内と共通通知が短時間並ぶことがあり、
  共通通知と既存の同じ共通 tag の個体は 31 秒以降の最初の機会に片付ける。同期などの一時通知と tag を共用する。
  同じジョブの照会結果の保存と表示の予約はジョブ単位で順序を守り、掃除で閉じた個体は照会で消失を確認してから差し引く。
  表示の受理をブラウザが返さず、その個体も一覧で確認できない場合は、後から表示される可能性に備えて予約を残す。
  この間の push は共通通知で扱い、対象ジョブの案内は先行表示を確認できるまで保留する。
  ロック外で行う一般通知の差し替えでは、
  L43 の通知一覧の照会（上限 250 ms）が不明、または置き換え記録の読み書き（上限 100 ms）が失敗したときも共通通知を使い、
  再照会で旧個体を確認して片付ける。ロック外で 2 件見えた場合は承認案内を優先して残す。
  既表示の承認案内から一般通知に差し替えた場合は、最新の outcome と fence を照合し、その一般通知が表示中のときだけ
  承認案内を復元する。利用者がその一般通知を消した場合に復元しない規則は、同じ fence の承認案内が表示済みの場合に限る。
- アプリ内の履歴には通知の設定に関わらず自動処理・利用者が承認または拒否した処理・期限切れ・既存応答の再公開を並べる。
  別の端末が処理した要求も同じログから出す。出すのは直近 24 時間で、画面にもそう書く。応答をサーバが受け付けなかった要求
  （処理の途中で期限が過ぎたものなど）は並ばない。
  書くのは結果を確定する SW。暗号化した `job_history` とサーバの確定結果の照合は 4.4.5。未処理の待ちは履歴の
  成功に数えない。詳細はアプリ内で確認でき、公開の通知や診断ログには履歴を転記しない。

#### I3d+ 通知の表示の調停（見送り、L93）

**見送り（L93）。** 調停器を製品の push に配線する I3d+-3（PR #111）と、その前提の設計の追加（PR #113、D の後の最終の
承認と入口の規則）は閉じ、I3d+ の有効化を見送った。理由は M1（承認の outcome が遅れて届くと、承認の通知が出ず一般の
通知のまま残る。#111 で 2 秒の遅延の restore が 7/45 で失敗し、同じ 2 秒の restore の main の対照は 0/40）を、設計の上で閉じきれなかったこと。
#113 の 3 回目の計画レビュー（t238-3）でも、P-final の判定器が最初の発行だけを見るので、初回の明示的な拒否の後の正常な
再試行を「機会なし」と数え、L92 の見送りの判定 (3) の合否を誤る点が残った。L92 の条件（区分の外の 0 件・3 件・P-final の
違反が 1 件でも出たら見送り）に照らし、main を保って F2 だけを小さく直す案 (A) を選んだ。

**製品が今使っている規則。** 製品の SW は調停器を使わない。push の通知は次の 2 つを重ねた規則で動く。F2 の直し（PR #115）は閉じ、F2 は main の既知の制限として残す（L102、下の既知の制限）。

| 部分                                        | 出どころ                                                               | 製品の場所                                                                                                                                                               |
| ------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| push の予算・期限・代用の共通（5.3 の箇条） | I3d（PR #102、製品のコードは `93ac1cb` の版と同じ。main の `b7b9d66`） | `worker/shared-worker.ts` の `push`・`ensureDelivery`・`showDelivery`・`retryCommon`（B 5 s、D 6 s（t516 で 1.5 s・2.5 s から変更）、Q 350 ms、共通は 200 ms ずつ 3 回） |
| 安全な送信と close（下の C1〜C5・C8 など）  | I3d+-2（PR #109）                                                      | `worker/notification-cleanup.ts` の `show`・`observeJob`・`beginJobDisplay`・`retire`・`collect`・`closeAccount`                                                         |

この節の残りは、調停器の設計と見送りの記録で、将来やり直すときの材料として消さずに残す。どの部分が製品で使われているかは
次の表で分ける。「製品」は main の SW が使う。「見送り」は未実装か、I3d+-1 の試験の中だけにあり、製品の SW からは呼ばない。

| この節の部分                                                                                         | 扱い                                               |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 用語と前提の「要求」の個体 ID と data（`instance`・`shownAt`・`attempt`・`reason`）                  | 製品（#109）                                       |
| C1 tag ごとの順番、C2 個体 ID で閉じる、C3 順番に保留を持ち込まない、C4 T の保留と U の受付          | 製品（#109）                                       |
| C5 保留 ID ごとの 120 秒の期限、C8 発行済みの要求がある tag の close を予約に回す                    | 製品（#109）                                       |
| A10 のうち U を tag の順番に通さず出す部分と、一時の個体の予約を要求と並べる部分、「片付け」の再予約 | 製品（#109）                                       |
| E3 close の拒否（既存の扱いを変えない）                                                              | 製品（I3d の既存）                                 |
| C7 SW の世代（K3）                                                                                   | 製品にも当たる既知の制限（#109 の Cache の印）     |
| 調停器の状態の機械: A1〜A9、A10 の残り、E1、E2、D7、R2d の契約、状態の表、文言の表（D5）、論証 1・2  | 見送り（#107 の試験用の実装は t503 で削除）        |
| C6 上書きの検出と承認の案内の復元、`notice-overlap`・`notice-shown-late`・`notice-r2d-late` の診断   | 見送り（#111 にだけあった、または調停器の中だけ）  |
| 既知の制限 K1〜K6 のうち調停器を前提にした部分、試験の大半、I3d+-3・I3d+-4 の受け入れ条件            | 見送り                                             |
| #113 の追加（A11 D の後の最終の窓、A12 全入口の同じ経路、凍結の K7・K8、P-final・P-wire）            | 見送り（main に入れていない。#113 のブランチだけ） |

I3d+-1 の調停器とモデル検査（`worker/notification-arbiter.ts` と spec、#107）、その格子を週次と手動で走らせる workflow（#109）は、
製品の SW が使わないので削除した（t503。以前の L93 は main に残すとしていた）。やり直すときは git の履歴から戻す。この節の
調停器と試験の記述は設計の記録として残す。

**main に残る既知の制限。** 調停器を入れないので、次は main の挙動として残る。

- **2 件の例外（L56 の範囲）。** 通知一覧の照会を含む個別表示の準備が 350 ms を超え、共通の通知の表示が保留している間に
  個別の表示も成功すると、1 つの push の見える通知が一時的に 2 件になる。共通は 31 秒以降の最初の機会に片付ける（5.3）。
- **iPhone で 2 件になる場合（t516）。** 処理が 5 秒を超えると、中立の通知の後に承認の案内がもう 1 件出る。要求を処理しなかった
  端末には、元の push と承認の案内の push が届き、push ごとに 1 件の通知が必要なので 2 件になる。
- **実機でしか分からないこと（t516、未確認）。** ロック中と強制終了の後に SW が 5 秒を超えて動き続けるか、承認 1 回の通知の件数、
  開いたときに古い通知が閉じるか。
- **0 件。** OS が表示をすべて拒むか、期限まで応えない push は 0 件になりうる。push の終わりに `notice-push-unshown` を残す。
  期限の後に成功した場合の iOS の数え方（D4）は確かめていない。
- **F2（0 件、まれな経路）。** outcome が遅れて先に一般の通知 T を表示し、承認待ちと分かった後の承認の通知の要求がすべて OS に
  拒否されると、T を閉じた後なので push の終わりに 0 件になる（`93ac1cb` の版からの既存）。OS が承認の表示を拒んだときだけ起きる。
  直しの PR #115 は閉じ、close がすぐ効く OS（主に PC のブラウザ）でまれに起きる既知の制限として残す（L102）。
  - 確かめた事実（iPhone の実機、2026-11-30）: 同じ tag の 2 件目の通知は置き換えず積み上がる（WebKit bug 258922 のとおり、
    iPhone には P1 の置き換えが無い）。表示の直後に出した close は効かず 1 件目が残り、ほかの tag の通知は巻き込まない。
    今の main では、承認の要求の push でロック画面に一般の通知と承認の通知の 2 件が並んだ。
  - iPhone の既知の制限（2026-12-01、`2f1c071`、PWA、F2 probe）: 表示の約 1.03・5.10・10.10 秒後に close を
    呼んでも効かず、通知センターと SW の列挙に一般の通知が 1 件残った。試した 3 間隔では F2 の 0 件にならなかった。
    本物の承認の試行では、ロック画面に一般・承認・一時通知が合わせて 3〜4 件並んだ回があった。
    L56 の評価は別に行う。後の片付けで消える時刻は未確認。
- **job tag の保留。** 表示 API が解決しない要求があると、同じ job tag の保留（C4・C5）が残り、後の個別の通知はその保留が
  解けるか 120 秒の期限に達するまで阻まれ、共通の通知に回ることがある（`prior-pending`、I3d から後送り）。
- **SW の世代（K3a・K3b）。** 引退中の古い SW と新しい SW の間で Cache の印が相互排他でない（下の C7）。
- **31 秒の片付けの時刻**は、SW が起動する次の機会に依存し、絶対の上限ではない（K6）。
- **#109 から持ち越した低い残り（plan の I3d+ の行）。** L2b: 失効の前の一覧を持つ collect が、後から保存された失効の意図を
  消し、旧承認が残りうる。I1: 発行時刻の `shownAt` を使うので、失効の処理時刻の後に発行された旧仕事の通知は失効の掃除から外れる
  （承認の有効性は戻らない）。L3: 承認の発行の後の I3c の記録（`markApprovalNotified`）が次の番と並行しうる（試験なし、0 件の経路は
  見つかっていない）。照会の不明を注入した初回の共通の Chromium の検査（#102 のゲートの指摘 3）は未追加。

**将来やり直すときの入口。** 閉じた PR のブランチは origin に残している: #111 `ikuradon/s3-i3d-plus-3`（`ce39f7e`、配線、C6・D7、
iPhone の P1・D4 の手順）、#113 `ikuradon/s3-design-final-after-d`（`a1ab171`、A11・A12・K7・P-final）。経緯の報告は t212・t213
（設計と計画レビュー）、t218・t223（I3d+-1・-2）、t228・t231（I3d+-3 と M1 のゲート）、t237・t238（D の後の最終の承認の設計と
計画レビュー）。やり直す場合に残る設計の課題は次のとおり。

- P-final の判定器: 許可された発行のうち一つでも F までに見えれば機会ありとする形に直し、初回の拒否の後の再試行の台本と、
  試行を使い切る対照を固定する（t238-3）。
- 凍結の K7: ストレージが実際に止まった順に限って既知の制限にする条件。
- W（D の後の最終の窓、暫定 1300 ms）の実測。
- iPhone の P1（T と U の同じ tag の置き換え、古いオブジェクトの close の作用）と D4（期限の後の表示と購読の維持）。
  見送りに合わせて実機の確認の項目からは外した（`docs/iphone-rime.md` に P1・D4 の手順は無い）。2026-11-30 の実機の確認では、
  試験の通知で同じ tag が置き換わらず積み上がった（上の F2）。

以下は見送った設計の記録。文中の「I3d+-3 の配線後」「有効化の PR」などは、やり直す場合の条件として読む。

t213-4 の 2 順を I3d+-1 の固定台本で再現した。移行中に旧 T と `T:temporary` が見えるとき、再照会と close に 100 ms
かかる台本では、close 確認後に U を出す。1850 ms の U #1 が 2290 ms に拒否され、2289 ms に届いた T を 2330 ms に
出して保留する台本では、2331 ms に E1 で U #2 を出す。T が 2330 ms に即座に成功する台本では U #2 は出さない。

**経緯。** PR #102 では、表示枠の調停を足すたびに別の順序で「push の見える通知が 0 件」や「同時に 2 件」が見つかった。
原因は 3 つに共通する。判定が呼び出し元ごとの旗（共通が枠を持つ、個別を表示中、旧個体を閉じている）に散っていた。
その時点で出せない候補を捨てていた。最後の要求が拒否されたとき、次を出す担当がいなかった。この設計は push ごとの判定を
一か所にまとめ、状態と遷移の表で決める。

##### 用語と前提

- **枠**: OS が origin と tag ごとに持つ表示の場所。共有ジョブの push が使う枠は、そのジョブの tag（個別、T）と
  `rime-update`（共通、U）の 2 つだけ。
- **前提 P1**: 同じ tag の新しい表示は前の表示を置き換える。Chromium は t204 で確かめた。WebKit は実機で確かめるまで
  前提のままで、I3d+ の配線の PR は iPhone で T と U の両方の P1 を確かめてからマージする（下の「試験」）。崩れていれば止めて相談する。
- **要求**: 表示 API の 1 回の呼び出し。取り消せない。結果は成功・拒否・保留（返らない）。保留は後で成功も拒否もしうる。
  要求ごとに新しい個体 ID を使う（同じ個体 ID の再試行はしない）。通知の data には個体 ID、要求の時刻（今の `shownAt`）に
  加えて、push の試行 ID、枠の理由、内容の種類を入れる。秘密や本文は入れない。後の wake は一覧の data から、遅れて成功した
  個体をどの push の何の要求かに結び付けられる。
- **候補**: 内容が決まった通知。OS に触れずに作れる段階（内容と照会の結果）と、送信の準備（一覧の取り直し、旧個体の close、
  Cache の表示中の印）を分ける。個別の候補は一般と最終（承認の案内・自動の結果）。共通の候補は照会なしでいつでも作れる。
- **共通の理由**: 意図（終端の遅着、R2d の前面の確認ページ、自動の通知がオフ、表示済みの自己宛て案内、期限切れ）と、
  代用（照会不明、先行表示の未確定、準備の遅れ（Q）、貸与の期限、空き枠なし、個別の拒否、E1）。要求ごとに理由を持つ。
- **貸与**: T の送信の準備を始める許可。世代の番号と期限を持つ。期限で取り上げると世代を進め、古い世代の処理はその後の
  どの手順も再開しない。
- **時刻**: push の到着からの予算 B = 1.5 s、通知の待ちの期限 D = 2.5 s。代用の開始（B か、ジョブの処理が表示なしで
  終わった時点）から Q = 350 ms。E1 の時刻は要求から 600 ms、または 200 ms 以上の保留で D − 200 ms。貸与の期限は付与から、その準備に実際に要る時間
  （旧個体を閉じるなら取り直しの一覧 250 ms、close の後の一覧 250 ms、記録と印 100 ms ずつで 700 ms。閉じないなら一覧 250 ms と
  印 100 ms で 350 ms）と、上限の早い方。上限は、その push が U をまだ一度も発行していないときだけ D − 400 ms、
  それ以外（U を一度以上発行した。未決着、拒否の確定、使い切りのどれでも）は D。U を発行して拒否が確定し試行が残る場合は、
  D の内に発行できる T を S14 で先に試し、貸与を D − 1 ms で失効させて U の再試行の同期区間を確保する。既に T が表示済みで
  A8 で差し替えるとき、または L88 で close の待ちを打ち切り U を追加できないと判定したときは、最初の U のための D − 400 ms の
  予備時間は適用しない。close の確認を待っている間は予備時間を保持する。打ち切り後に消失確認が届き U が使えるようになったときは、
  U が未発行で T が未表示なら既存の貸与を D − 400 ms に詰め、既に過ぎていればその同期区間で取り上げて再判定する。
  貸与の時間には tag の順番の待ちを含めず、一覧と記録の
  打ち切りは準備側の各手順が持つ（250 ms・100 ms）。B・D・Q は現行の値。600 ms・700 ms・400 ms は今の定数から決めた暫定の値で、
  iPhone の観測で見直す。D − 400 ms は最初の U の要求の機会を残すためで、2 回目の要求は 1 回目が明示的に拒否されたときだけ出せる。
  成功を保証するものではない。
- **D と event の寿命**: D は通知の待ちの期限で、push の `waitUntil` の終わりではない。push の event は、ジョブの処理
  （ロック、最大 12 秒で abort）、通知の待ち、続く tick・掃除・collect・診断の書き出しを `waitUntil` に登録する
  （`service-worker/main.ts:163–183,250–274`）。D の後も event が続く間は、要求の結果の callback を受けて記録する。
  event が終わった後の callback は保証されないので、後の wake が一覧の data で照合する。

##### 調停器

push ごとに 1 つ置く。push の表示 API は調停器だけが呼ぶ。候補を作る側（一般の準備、承認の案内、自動の結果、終端・前面・
照会不明の共通）は、調停器の状態を見て出すかどうかを決めず、候補か貸与の求めを渡して tag の順番待ちを出る。調停器の決定を
待つために順番待ちを持ち続けない。調停器は入出力を持たない状態遷移として作り、SW の配線が指示（要求を出す、タイマー、
貸与の取り上げ、候補を捨てて Cache の印と記録を戻す、診断）を実行する。調停器は通知の内容（文言、`navigate`、data）を
変えない。R1c の `navigate` は今の `noticeNavigation`（`worker/notice.ts:55`）のまま、候補を作る側が付ける。

調停器が持つ記録は次のとおり。push の通知の待ちが終わっても捨てず、event の終わりまで更新する。

- 枠ごと: 試行の数（3 回まで）、要求ごとの個体 ID・時刻・理由・内容・結果（保留・成功・拒否）。成功は最初の 1 件だけでなく
  すべて残す。
- 未試行の候補（内容と照会の結果）と、待っている貸与の求め。
- 貸与の世代と期限。
- E1 と E2 を使ったか（push ごとに 1 回ずつ）。

##### 状態

| 状態       | 意味                                                                                                  |
| ---------- | ----------------------------------------------------------------------------------------------------- |
| 未開始     | 要求も貸与もない                                                                                      |
| 個別の準備 | T の送信の準備に貸与を与えている。T の要求はまだない                                                  |
| 個別の保留 | T に未決着の要求が 1 つある。U には未決着も成功もない                                                 |
| 共通の保留 | U に未決着の要求が 1 つある。T には未決着も成功もない                                                 |
| 重なり     | E1。両方の枠を同時に使っている。各枠の未決着は 1 つまで                                               |
| 表示済み   | どれかの要求が成功した。成功した枠・理由・個体 ID をすべて持つ                                        |
| 拒否       | 未決着も成功も貸与もない。とどまらず、同じ同期区間で次を決める                                        |
| 尽きた     | 次の「実行できる選択肢」が D までに無いと決まった。理由（OS の拒否、安全な T の準備ができない）を持つ |
| 期限       | D に達した。代用の要求をもう出さない。最終の候補は A2 の範囲で出せる                                  |

##### 規則

- **A1 入口は一つ。** push の表示 API の呼び出し、`shown` の記録、通知の待ちの終わりは調停器だけが決める。通知の待ちは
  表示済み・尽きた・期限のどれかで終わる。待ち手が個々の要求の結果で先に戻ることはない。
- **A2 枠の持ち主は 1 つ。** 一方の枠に未決着・成功・貸与があるとき、もう一方の枠に要求を出さず、貸与も与えない。
  例外は E1 と E2 だけ。移行のときは、下の論証 1 の手順で U の発行を保留することがある。
- **A3 捨てずに待たせる。** 出せない候補と貸与の求めは捨てずに待たせ、再判定のたびに見直す。捨てるのは、表示済みで
  不要になったとき（一般の候補、共通）と event が終わるときだけ。捨てる側が Cache の印と置き換え記録を戻す。
- **A4 再判定。** 次の出来事のたびに、同じ同期区間で次を決める: 要求の成功・拒否、候補の到着、貸与の求め・返却・期限、
  代用の開始、Q、E1 の時刻、D、tag の保留の解除（C4）。時刻を過ぎてから届いた候補も同じ再判定に通す。
  持ち主がいなければ、実行できる選択肢から 準備済みの個別の最終 > 準備済みの個別の一般 > 共通 > 個別の貸与 の順に 1 つ選ぶ。
  ただし枠が明示的に拒否された直後は、拒否された枠の再試行より、もう一方の枠の選択肢を先にする。
  個別の準備が貸与なしで進んでいる間（照会など OS に触れない段階）は Q まで待ち、Q の後は共通を選ぶ。T の準備が無いか、
  T の試行を使い切ったか、T を安全に準備できないと分かったときは、Q の前でも共通を選ぶ。
- **A5 一つの枠に未決着は 1 つ。** 同じ枠の次の試行は、前の要求が明示的に拒否された後だけ出す。窓の経過では出さない。
  保留が続く場合の手当ては E1 だけにする。P1 が崩れる OS でも、同じ枠の保留が重なって件数が増えない。
- **A6 貸与と送信の準備。** 旧個体を閉じる前に貸与を求める。持ち主がいないとき（同じ push の T に成功があり未決着がない
  A8 の差し替えを含む）だけ与え、U に未決着か成功があれば与えない（E1 で重なりに入る場合を除く）。準備側は、取り消せない手順の前と要求を渡す前に世代を
  確かめる。要求を出す直前には、同じ同期区間で世代、もう一方の枠の成功、A2・E1・E2 の条件を確かめる。期限で取り上げられた準備は止まり、
  その候補は内容だけを残して未試行に戻る。次に貸与を受けるときは、一覧の
  取り直しからやり直す。旧承認を閉じた後で置き換えが出せなかった場合は、個体 ID を条件に復元の印を記録し（I3d 差し戻し 2 の
  `needsRestore` と同じ形。`main` には無いので戻す）、後の wake が承認の案内を戻す。
- **A7 期限。** D の後は代用（一般の候補と代用の共通）を出さない。最終の候補は A2 と H2 の規則を守れば出せる。
- **A8 同じ枠の差し替え。** 個別の表示済みに最終の候補が来たら、同じ tag で差し替える。ただし C4 の「内容の違う先行の
  要求」が未決着の間は出さない。最終の要求が未決着か成功した後、一般の候補は捨てる。
- **A9 文言（L73、D5）。** 候補の文言は、その時点で確かめた事実だけで選ぶ（下の文言の表）。outcome で承認待ちを確かめる前は
  「新しい要求があります」、確かめた後だけ L59 の「承認を待っている要求があります」。
- **E1 保留の続き（D1）。** 持ち主の枠 X の要求が E1 の時刻まで成功も拒否もせず、どの枠にも成功がなく、E1 を使っておらず、
  もう一方の枠 Y に実行できる選択肢（U は常に、T は準備済みの候補か貸与を与えられる準備）があれば、Y を先に所有させて
  重なりに入る（push ごとに 1 回）。E1 の時刻を過ぎてから Y の候補が届いた場合も、その再判定で入る。重なりの中では、
  各枠は自分の要求が明示的に拒否された後だけ、試行が残る範囲で同じ枠を再試行する。保留中の枠には追加の要求を出さない。
  両方の枠に未決着も成功もなくなったら、通常の再判定に戻る（重なりにはもう入らない）。U が先の場合も同じ規則。
  もう一方の枠の直前の要求が拒否済みなら、通常の時刻と、`max(先行要求の発行 + 1 ms, D − 200 ms)` の早い方で再判定する。
  期限間際でも、拒否後に優先した先行要求の同期の確定を待ち、まだ保留なら残る枠を試せる。
- **E2 代用の後の最終（D2）。** 代用の共通が表示済みで、その理由が照会不明か先行表示の未確定のとき、次の最終の候補を T に
  1 回だけ出してよい: L59 の承認の案内の復元と、設定がオンで照会不明を経て照合できた自動の結果。ほかの代用の理由
  （Q、貸与の期限、空き枠なし、個別の拒否、E1）の後には、その push から最終を出さない。その場合の自動の結果は出さず、
  承認の案内は後の wake が I3c の記録で出す（D7）。
- **D7 後の wake の承認の案内（Luca の決定、L56 の範囲）。** 承認の案内を出す wake は、同じジョブの代用の U を、data の試行 ID と
  端末内の試行の記録（試行 ID からジョブを引く。通知にはジョブ ID を入れない）と個体 ID で見分ける。別のジョブや別の理由の U には
  触れない。その U を安全に閉じられる（WebKit では一覧で見た時刻から 31 秒以降、早い close が効く OS ではその場で）ときだけ、
  有界の手順（C2、一覧の取り直し 250 ms）で先に閉じ、消えたことを確かめてから案内を出す。閉じられない、または一覧が不明なら、
  案内を遅らせずに出し、並びを診断して、その U は 31 秒以降の最初の機会に閉じて 1 件に戻す。これは絶対の上限ではない
  （SW が起動しなければ次の機会は来ない）。受け入れ条件: (a) 並ぶのは同じジョブの 2 件まで（承認の案内と対応する U）で、
  3 件以上にならないことを試験で保証する。検査は旧の tag も含む物理的な一覧で行い、例外は論証 1 の旧版からの移行の条件だけ。(b) 並んだ時間を `notice-overlap` に記録する（push の試行 ID、案内と U の個体 ID、
  並び始めと 1 件に戻った時刻）。(c) P1 を iPhone で確かめてから有効化の PR（I3d+-3）をマージする。
- **E3 close の拒否。** WebKit が早期の `close()` を受け付けない場合の既存の扱い（I4 の 2 件、31 秒以降の片付け）を変えない。
- **R2d の契約。** 前面の同じ account・job の確認ページを確かめた push は、意図の U を 1 回の枠として出す。照会と記録が読めて
  同じ fence の案内か確認ページを確かめた場合は `silent: true`。T には一般も最終も出さず、表示中の旧承認を閉じない。E2 も
  使わない。この抑止は候補の作成にも当てる: 前面を確かめた push では、一般の準備・承認の案内・自動の結果の候補を作らず、
  旧承認を閉じる貸与も求めない。前面の照合は push の到着から 250 ms で打ち切られる（`worker/confirmation-window.ts:3`）ので、
  その push の最初の U は照合の結果を待ってから内容（意図の無音か代用か）を決める。Q（代用の開始から 350 ms）はその後に来る。
  照合より先に照会不明などで代用の U をすでに出していた場合は、2 つ目の U を出さない（1 件の契約）。旧承認を保ち、T の候補を
  作らず、`notice-r2d-late` を記録する。
- **A10 U の通常経路は待たずに出す。** 論証 1 の移行の枝を除き、U の要求は、一覧・Cache・IndexedDB・tag の順番のどれも待たずに、選んだ同期区間で表示 API を
  呼ぶ。片付けの予約は要求と並べて走らせ、100 ms で打ち切る。予約が拒否されても返らなくても、U の要求は止めない（予約の
  成否は記録だけ）。T の要求は Cache の表示中の印（I4）を貸与の中で取るので、印の失敗は T の断念（S6）になり、U に進む。
  記録には候補ごとに「出せるようになった時刻」と「出した時刻」を残し、製品が出さなかった理由（A2、A5、A7、C4、断念の理由）と
  OS の結果（成功・拒否・保留）を分けて診断する。
- **片付け。** 一時の個体（代用・意図の U、一般の T）は、要求と並べて個体 ID を Cache に予約する。予約が無いか失効した
  （120 秒、`KEEP_UNDISPLAYED_MS`）個体でも、後の一覧で data から一時の個体と分かれば、その個体 ID で予約し直す。閉じるのは、
  一覧で初めて見た時刻から 31 秒以降に、その個体を安全に閉じられる最初の機会（C2、C8）。遅れて成功した個体もこれで回収する。
  早い close が効かない場合は、次の wake でもう一度試す。
- **診断。** E1・E2・E3 と後の wake の重なり（D7）は `notice-overlap` に、push の試行 ID、理由、関わる個体 ID（両方の枠の成功を
  関連付ける）、並び始めと 1 件に戻った時刻を記録する。後の wake は、重なった相手の個体を一覧の data から元の push に帰属させて記録する。push の通知の
  待ちの終わりには、表示済み、`notice-push-pending`（未決着が残り、実行できる選択肢がない）、`notice-push-unshown`
  （尽きた。理由つき）を記録する。D の後や event の後に成功した個体は、次の一覧で `notice-shown-late` として記録する。

##### 文言の表（D5）

| 候補                                             | 確かめた事実                                    | 文言                               | 無音                                    | 開く先                        |
| ------------------------------------------------ | ----------------------------------------------- | ---------------------------------- | --------------------------------------- | ----------------------------- |
| T 一般                                           | このジョブの push が届いた                      | 新しい要求があります               | いいえ（`renotify: false`）             | `/`                           |
| T 承認の案内                                     | outcome・fence・表示情報を照合した承認待ち      | 5.3 の詳細つきの文言               | いいえ                                  | 確認ページ（R1c の navigate） |
| T 自動の結果                                     | 照合した自動の結果、設定オン                    | 5.3 の結果の文言                   | いいえ                                  | `/`                           |
| U 代用（outcome の前）                           | push が届いた                                   | 新しい要求があります               | いいえ                                  | `/`                           |
| U 代用（承認待ちを照合した後）                   | outcome で承認待ち                              | 承認を待っている要求があります     | 同じ fence の表示済みを確かめたときだけ | `/`                           |
| U 意図（R2d の前面、表示済みの自己宛て案内）     | 確認ページまたは I3c の記録で承認待ちと表示済み | 承認を待っている要求があります     | はい（照会と記録が読めたとき）          | `/`                           |
| U 意図（終端の遅着、自動の通知がオフ、期限切れ） | outcome が終端、または設定                      | アカウントの更新があります（既存） | はい                                    | `/`                           |

##### 状態の表

「待たせる」は A3、「再判定」は A4。

| #    | 状態                 | 出来事                                          | 調停器の動き                                                                                                                                                                                                                | 次の状態                       |
| ---- | -------------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| S1   | 未開始               | 個別の候補が準備済み                            | T に要求                                                                                                                                                                                                                    | 個別の保留                     |
| S2   | 未開始               | 貸与の求め                                      | 貸与（新しい世代）                                                                                                                                                                                                          | 個別の準備                     |
| S3   | 未開始               | 共通を求める（意図・照会不明）、Q、T が使えない | U に要求（A10、移行時は論証 1）                                                                                                                                                                                             | 共通の保留                     |
| S4   | 個別の準備           | 同じ世代の候補が準備済み                        | T に要求                                                                                                                                                                                                                    | 個別の保留                     |
| S5   | 個別の準備           | 共通を求める、Q                                 | 待たせる                                                                                                                                                                                                                    | 個別の準備                     |
| S6   | 個別の準備           | 準備を断念（照会不明・空きなし・記録の失敗）    | 貸与を返して再判定（共通の理由は代用）                                                                                                                                                                                      | 共通の保留 など                |
| S7   | 個別の準備           | 貸与の期限                                      | 世代を進めて再判定。U をまだ一度も発行していなければ U。U を一度以上発行していれば（未決着・拒否の確定・使い切り）、準備に要る時間が D の前に残る限り新しい貸与（上限 D）。拒否が確定し試行が残る U の再試行は、その T の後 | 共通の保留・個別の準備・尽きた |
| S8   | 個別の保留           | 成功                                            | 記録                                                                                                                                                                                                                        | 表示済み                       |
| S9   | 個別の保留           | 拒否（試行が残る）                              | 再判定。もう一方の枠を先に（U に要求）。U を使い切っていれば T を再試行（新しい個体 ID）                                                                                                                                    | 共通の保留・個別の保留         |
| S10  | 個別の保留           | 拒否（試行なし）                                | T を使い切った。再判定（U、なければ尽きた）                                                                                                                                                                                 | 共通の保留・尽きた             |
| S11  | 個別の保留           | 共通を求める、Q、別の個別の候補                 | 待たせる。最終の要求の後の一般は捨てる                                                                                                                                                                                      | 個別の保留                     |
| S12  | 個別の保留           | E1 の時刻（移行の枝も再判定）                   | E1。U に要求                                                                                                                                                                                                                | 重なり                         |
| S13  | 共通の保留           | 成功                                            | 記録                                                                                                                                                                                                                        | 表示済み                       |
| S14  | 共通の保留           | 拒否（試行が残る）                              | 再判定。D の内に発行できる T の候補か貸与の求めを先に（U を発行済みなので貸与の上限は D）、なければ U を再試行                                                                                                              | 各状態                         |
| S15  | 共通の保留           | 拒否（試行なし）                                | U を使い切った。再判定（T の候補・貸与、なければ尽きた）                                                                                                                                                                    | 個別の保留・準備・尽きた       |
| S16  | 共通の保留           | 個別の候補・貸与の求め（E1 の時刻の前）         | 待たせる                                                                                                                                                                                                                    | 共通の保留                     |
| S17  | 共通の保留           | E1 の時刻を過ぎて、T の候補か貸与の求めがある   | E1。T の候補なら要求、準備なら貸与（重なりの中の貸与、上限 D）                                                                                                                                                              | 重なり                         |
| S17a | 重なり（T は貸与中） | U の成功                                        | 貸与を取り上げる。古い世代の T は出さない。E2 の条件を満たす最終の候補なら、取り直しから E2 として扱う                                                                                                                      | 表示済み                       |
| S17b | 重なり（T は貸与中） | 貸与の期限・断念                                | 世代を進める。U が未決着で準備の時間が D の前に残れば新しい貸与、なければ U の結果を待つ。U が拒否済みなら通常の再判定                                                                                                      | 重なり・各状態                 |
| S17c | 重なり（T は貸与中） | 同じ世代の候補が準備済み                        | 発行の直前の確かめ（A6）の後に T に要求                                                                                                                                                                                     | 重なり                         |
| S18  | 重なり               | どちらかの成功                                  | 記録。もう一方の未決着は残す（後で成功すれば 2 件、E1 の診断）。新しい要求は A8 だけ                                                                                                                                        | 表示済み                       |
| S19  | 重なり               | 片方の拒否（その枠に試行が残る）                | その枠を再試行。保留中の枠には何も出さない                                                                                                                                                                                  | 重なり                         |
| S20  | 重なり               | 片方の拒否（その枠の試行なし）                  | もう一方の結果を待つ                                                                                                                                                                                                        | 重なり                         |
| S21  | 重なり               | 両方に未決着も成功もない                        | 通常の再判定（重なりには戻らない）                                                                                                                                                                                          | 各状態・尽きた                 |
| S22  | 表示済み（T）        | 個別の最終の候補                                | C4 の先行が決着していれば同じ tag で差し替え（A8）。未決着なら待たせる                                                                                                                                                      | 表示済み                       |
| S23  | 表示済み（T）        | 共通を求める、一般の候補                        | 捨てる                                                                                                                                                                                                                      | 表示済み                       |
| S24  | 表示済み（U）        | 最終の候補（E2 の条件を満たす）                 | E2。T に 1 回                                                                                                                                                                                                               | 表示済み                       |
| S25  | 表示済み（U）        | それ以外の候補                                  | 捨てる（承認の案内は後の wake、D7）                                                                                                                                                                                         | 表示済み                       |
| S26  | 表示のない状態       | D                                               | 代用を止める。実行できる選択肢が無ければ `notice-push-pending` か `-unshown`                                                                                                                                                | 期限                           |
| S27  | 期限                 | 未決着の成功（event の中）                      | 記録し `notice-shown-late`。両方の枠の成功もすべて残す                                                                                                                                                                      | 期限                           |
| S28  | 期限                 | 未決着の拒否                                    | 待っている最終の候補を再判定する（S29 の条件で出す）。代用は出さない                                                                                                                                                        | 期限                           |
| S29  | 期限                 | 最終の候補（ジョブの処理が続いた）              | A2・A8 を守り、発行時にジョブが abort されていない・今の fence と状態・E2 の許可を確かめて出す（要れば貸与、上限はジョブの処理の終わり）。U が未決着なら待たせる                                                            | 期限                           |
| S29a | 期限                 | 代用の候補                                      | 何も出さない                                                                                                                                                                                                                | 期限                           |
| S30  | どの状態でも         | event の後の成功                                | callback は無い。次の wake が一覧の data で照合し、診断と 31 秒以降の片付けをする                                                                                                                                           | —                              |

##### 論証 1（上限）

数える対象を分ける。どれも今の tag（T と `rime-update`）の個体を数え、旧版の個体は最後の項で別に扱う。

- **B1 同じ push**: その push の調停器が要求した個体で、今見えているもの（data の試行 ID で見分ける）。
- **B2 同じジョブの T**: そのジョブの tag の個体で、今見えているもの（先行の push や tick の個体を含む）。
- **B3 今の tag の全体**: B2 と、見えている U の個体。U はすべての push と別のジョブで共有するので、別のジョブの U が
  このジョブの T と並ぶ B3 = 2 は通常の状態で、例外として診断しない。
- **B4 同じジョブに帰属する利用者向けの重なり**: B2 と、このジョブの push に帰属する U（試行 ID から端末内の記録で引く）。
  L56 の「同時に見えるのは 1 つ、例外のときだけ 2 つ」はこの B4 に当てる。

P1 のもとで各 tag に見えるのは 1 件なので、B2 ≤ 1、B3 ≤ 2、B4 ≤ 2。B1 は T と U の両方に成功があるときだけ 2 になり、
A2 により二つ目の枠への要求は E1 か E2 でしか出ない（S10・S15 の再判定は最初の枠に成功も未決着もないときなので 1 件のまま）。
通常の経路（OS が 200 ms 以内に応え、照会と記録が成功し、準備が Q の内に終わる）では E1 も代用の共通も起きないので、
B1 ≤ 1、B4 ≤ 1。B4 = 2 になるのは、E1、E2、D7（後の wake の承認の案内と対応する U）、L57 の表示済みの自己宛て案内（旧承認と
意図の U）、R2d（旧承認と静かな U）、W1 の U の枝（旧承認と代用の U）だけで、どれも `notice-overlap` に並びの時間とともに残す。
B4 が 3 にならないのは、T と U が各 1 件だから。D7 の (a) の試験はこれを確かめる。

**旧版からの移行（L85）。** 旧版が残した `T:temporary` の個体は今の tag ではないが、同じジョブに帰属する物理的な個体として
数える。D7 の (a)（同じジョブで 3 件以上にならない）の検査は、旧の tag も含む物理的な同じジョブの一覧で行う。0 件にしないことを
優先したうえで、次の順で 2 件以内に収める。

- 先に `T:temporary` を個体 ID で再照会し、C2・C8 で閉じて消失を確かめる。
- または、安全な同じ tag の置き換えをする。条件は、P1 が確認済みで、今の outcome と fence と照合でき、R2d や先行の未決着を
  破らないこと。一般の T で旧承認を上書きすることはしない。
- 旧個体が残り U が 3 件目を作る場合だけ、U を発行する前に close と消失確認を試す。L87 では可視 0 件を避けるため、
  **U の発行の締め切りを D − 550 ms（1950 ms）**に置く。応答の余裕 550 ms は既存の Q（350 ms）と E1 の
  応答窓（200 ms）を足した暫定値。U の応答時間の測定に基づく値ではなく、iPhone で実測して見直す。close の待ちは開始から 500 ms（再照会と消失確認に各 250 ms）
  と U の発行の締め切りの早い方まで。確認が先に届けば 2 件以内で U を発行し、締め切りまでに確認できなければ U を発行して
  移行の例外で扱う。同時刻に確認が先なら通常の発行、タイマーが先で未確認なら例外とする。締め切り以降に U を選んだ場合は
  同期区間で発行する。残る旧個体は C2・C8 に従って回収する。

**例外。** 同じジョブに旧版の `T:temporary` を含む 2 個体があり、安全な置き換えができず、L87 の U 発行の締め切りまでに
close を確認できなかった場合だけ、今回の push の U で 3 件を許す。U が先に成功して 3 件になった場合、後から close が
成功しても `notice-legacy-overlap` の診断を残す。P1 が成り立ち、先行から 3 件以上が残っていなければ、
上限は 3 件。**継承した超過（L88）。** 旧版が同じジョブに 3 件以上残した場合は、件数を増やさずに回収する。
U を加えると件数が増え、close が確認できない間は、安全な同じ tag の T の置き換えを再判定する。安全な置き換えも
できなければ今回の push の可視通知は 0 件を許し、OS の拒否・保留とは別の `legacy-excess` として集計し
`notice-legacy-overlap` に記録する。古い版を先に止めて回収する配備ゲートにより、本番ではこの初期状態を持ち込まない前提。
例外の期間は端末とジョブごとに、最後の旧の出力から、その旧の個体の消失を確かめるまで。31 秒は close を試せる基準で、
SW が起きなければ翌日以降にも残りうる。頻度は測っていないので「まれ」とは約束しない。

**診断。** `notice-legacy-overlap` に、試行 ID、対象の個体 ID と tag の種類（今の T・`T:temporary`・U）、観測の時の件数と時刻、
close と照会の結果、解消を観測した時刻を記録する。同じ 3 個体を再び観測しても重複して数えない。通知の data にジョブ ID は足さない。

**配備（L85 の (c)）。** 配備のときは、古い版の停止を先に行う（3.5 の切替のゲート。L69・L79 と同じ）。本番は未配備で、
今この例外の影響を受けるのは試験の端末だけ。

P1 が崩れる OS では、A5 で同じ枠の未決着は 1 つまでだが、A8 の差し替えや E1 の重なりで 3 件になりうる。だからこの上限は
P1 を前提にし、WebKit の実機のゲートを置く。既存の I4 は一覧で見つけた個体の数の制限で、同時の要求の数の証明にはならない。

##### 論証 2（下限）

「実行できる選択肢」を、A2・A5・A7 と貸与の条件を守ったうえで今すぐ出せる要求か与えられる貸与、と定める。下限の主張は
「D の時点で、表示済みか、実行できる選択肢が無い（未決着が残るか尽きた）」。D に未決着があるだけでは数えず、D に達して
A7 が代用を止めたことも数えない。試験は、候補が出せるようになった時刻と実際に出した時刻を比べる。

- 通常の U は A10 により、一覧・Cache・IndexedDB・順番のどれも待たずに出せる。移行の close は別の有界な待ちを持つ。
  先に T が成功した場合は U は不要。
- 再判定は A4 のすべての出来事で走り、実行できる選択肢があれば必ず 1 つ出す。実行できる選択肢があるのに何も出さない
  時間は、Q までの準備の待ち（代用の開始から 350 ms）と、貸与の期限までだけ。貸与の上限は、U をまだ一度も発行していないときは
  D − 400 ms、U を一度以上発行したときは D。U の拒否後に再試行が残る場合は D − 1 ms で貸与を失効させる。
- 拒否に入ったら同じ同期区間で次を出す（S10・S15・S21）。貸与の期限では世代を進めて U か新しい貸与に進む（S7・S17b）。
  遅れて届いた候補や、E1 の時刻を過ぎた候補も、その到着の再判定で扱う（S17）。D の後に未決着が拒否されたら、待っている
  最終の候補を再判定する（S28）。
- 未決着が残り、もう一方の枠に実行できる選択肢がある場合は、E1 で 1 回使う。重なりの中で拒否された枠は試行が残る限り
  再試行する（S19）。
- 尽きたに入るのは、OS が U の 3 回の要求をすべて拒み、T も拒否されたか、T を安全に準備できない（照会の不明、
  Cache・IndexedDB の失敗、空き枠なし、C4 の保留、R2d）場合だけ。理由を診断に残す。

P-lo の検査では、この規則に従った方策で台本の上で期限内に出せた成功を出さずに 0 件なら失敗とする。照会・準備・明示拒否・
移行の確認と U の発行の締め切りから発行機会を求める。試験の側で、台本の時刻・準備の開始・先行する要求の履歴を使って
発行機会を計算し、調停器のタイマーや試験ごとの期待発行時刻は参照しない。OS の結果はその機会で成功できたかの判定に使い、未来の応答を知る
別の方策は比較対象から外す。例えば旧個体の close の確認が 2200 ms、U が発行から 500 ms 後に成功する台本では、
1950 ms に U を発行し 2450 ms に 1 件を確認する。同じ close で U が即成功すれば、一時 3 件を移行の例外として診断する。

##### PR #102 とレビューの反例

| 順序                                                                                     | 旧 head・版 e8ab55b の結果      | この設計での流れ                                                                                            | 結果                                  |
| ---------------------------------------------------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Z1 個別がすべて遅れて拒否（`f7192cf`、t210 の指摘 1）                                    | 0 件                            | 貸与の間は Q を待つ（S5）。T の最初の拒否の同じ区間で U に要求（S9）                                        | U 1 件                                |
| Z2 保留 1 件と即時の拒否 2 件（`f7192cf`、t210 の指摘 2）                                | 0 件                            | A5 で T の未決着は 1 つ。600 ms で E1 の U（S12）。1 件目が先に拒否なら U（S9）                             | 1 件。後で 2 件まで（E1）             |
| Z3 共通が先に枠を取り、全部拒否（`d5a8082`、t208-2 の指摘 1）                            | 0 件                            | 自動の結果を待たせ（S16）、U の最初の拒否で T を先に試す（S14）                                             | 自動の結果 1 件                       |
| W1 照会の遅れで 350 ms を超える（`93ac1cb`、t208 の指摘 1）                              | B1 が 2 件                      | Q で貸与中なら待つ（S5）→ T。貸与の前なら U を出し、貸与の求めを待たせる（S3・S16）。旧承認は閉じない       | B1 1 件（U の枝は一覧に旧承認と U）   |
| W2 共通の開始後に再照会が戻る（`99a3fb5` の後者）                                        | B1 が 2 件                      | U の未決着の間は貸与と T を待たせる（S16）。U が拒否なら T（S14）                                           | B1 1 件                               |
| 反例 A U が保留、T の候補が E1 の時刻の後に届く（t213 の H1）                            | 版 e8ab55b で 0 件              | 候補の到着の再判定で E1 に入り T に要求（S17）                                                              | T 1 件。U が後で成功すれば 2 件（E1） |
| 反例 B E1 の U が 1 回目で拒否、2 回目なら成功（t213 の H1）                             | 版 e8ab55b で 0 件              | 重なりの中で U を再試行（S19）。T は保留のまま追加しない                                                    | U 1 件。T が後で成功すれば 2 件       |
| 反例 C U を使い切った後、T の貸与が期限（t213 の H1）                                    | 版 e8ab55b で行き止まり         | 世代を進め、準備に要る時間が D の前に残れば新しい貸与で一覧の取り直しから（S7。U を発行済みなので上限は D） | T 1 件、または理由つきで尽きた        |
| H2 T の遅い一般が、後の最終を上書き                                                      | 版 e8ab55b で承認の案内が消える | A5 で一般の未決着は 1 つ。最終は一般が決着してから（S22、C4）                                               | 承認の案内が残る                      |
| H3 先行の push が重なりのまま、同じジョブの次の push                                     | 版 e8ab55b で 0 件              | 次の push は T を C4 で使わず、U を独立に受け付ける（C4）                                                   | U 1 件                                |
| 高 1 U の予約の Cache が拒否か返らない（t213-2）                                         | 版 7fe4beb で 0 件              | 予約を待たずに U を要求（A10）。予約は後の一覧で予約し直す                                                  | U 1 件                                |
| 高 2 U が未決着、2310 ms に 40 ms で準備できる T（t213-2）                               | 版 7fe4beb で 0 件              | U が未決着なので貸与の上限は D。E1 で貸与し T に要求（S17・S17c）                                           | T 1 件                                |
| 高 2 D の後に U が拒否、待っている最終の候補（t213-2）                                   | 版 7fe4beb で 0 件              | 拒否の再判定で最終の候補を出す（S28・S29）                                                                  | 最終 1 件（event の中）               |
| 高 2 1850 ms に U #1 が保留、2289 ms に T の最終の候補、2290 ms に U #1 が拒否（t213-3） | 版 82ddd78 で T を出せない      | U を発行済みなので貸与の上限は D。S14 で T を先に貸与し、40 ms で準備して要求                               | T 1 件                                |

Z1 で閉じた旧承認は、復元の印で後の wake が戻す。そのとき共通と並べば、後の wake の重なり（D7）で 2 件。

##### 複数の wake と tag ごとの直列化

push・tick・resume・通知のタップ・掃除・collect・失効・legacy の close は、同じ tag を別々に触る。次の規則で順序を決める。

- **C1 tag ごとの順番。** 1 つの SW の中で、同じ tag への要求と close は順番待ちを通る。通常の U は A10 に従い
  待たずに発行し、その同期区間で tag の発行世代を進める。close は一覧を取り始めた世代が変わっていれば見送る。
  順番の中の一覧の取り直しは 250 ms で打ち切る。close の後の空き枠の通知（`closeObserved` →
  `slotAvailable` → 同じ tag の再表示）は、順番の中で待たず、新しい番として後ろに並べる。自分を待つ形を作らない。
- **C2 個体 ID で閉じる。** close は一つの手順（個体 ID の指定、tag での一覧の取り直し、その結果を受けた同じ同期区間で
  同じ個体 ID のオブジェクトにだけ `close()`）にそろえる。間に await を置かない。一覧が不明なら閉じず、Cache に予約して
  後の collect に任せる。`unneeded` の経路、終端の掃除、失効（`closeAccount`）、legacy の `close`、タップの `dismiss` が
  この手順を使う。個体 ID のない旧版の個体は照合できないので、渡されたオブジェクトをその場で閉じる（今と同じ）。
  変わる挙動: 失効とタップの close は一覧の取り直しの後になり、一覧が不明なら次の collect まで残る。
- **C3 順番に保留を持ち込まない。** 順番の番は要求を出したら結果を待たずに次へ渡す。未決着の要求は調停器と Cache の印で追う。
- **C4 T の保留と U の受付。** 同じ tag の T に、内容の違う先行の要求（同じ push を含む）が未決着の間、その tag に後の
  内容を出さない。後から来た push は T の代わりに代用の U（L59、先行表示の未確定）を出す。tick・resume・タップは次の機会に回す。
  U は C4 の対象にせず、push ごとに独立に受け付ける。P1 のもとで古い U の遅い成功は新しい U を置き換えるが、内容は表の範囲の
  一般の文言で、どちらの個体も予約済みなので 31 秒以降に片付く。
- **C5 保留 ID ごとの期限と解除。** T の未決着は、要求の個体 ID ごとに記録する（同じ SW のメモリと Cache の印。印は今の
  単一の `pending` を、個体 ID と時刻の列に変える）。解除するのは、結果の callback を受けたとき、一覧にその個体が現れたとき、
  要求から 120 秒たったとき。期限は個体ごとで、スナップショット全体の保持（`KEEP_JOB_SNAPSHOT_MS`）とは別にし、見えている
  個体の記録を消さない。メモリの記録も同じ期限で消し、永久には持たない。
- **C6 上書きの検出と承認の案内の復元。** 承認の行に、表示した案内の個体 ID と要求の時刻を記録する。後の wake は一覧で
  T の個体を見て、その要求の時刻（data の `shownAt`）が記録より古い一般や別の内容の個体が見えていれば上書きとみなし、
  同じ fence がまだ有効なら承認の案内を戻す。失効・終端の記録があれば戻さない。一覧が空の場合は、利用者の消去と古い close
  （K3b、C8）を区別できないので戻さない（I3c の利用者の消去を尊重する）。そのときもホームの承認待ちのバナーから進める。
  遅れて成功した個体が別の内容を置き換えたと分かったときは `notice-overwritten` を記録する。自動の結果は戻さない（K5）。
  C6 の記録と復元は I3d+-3 に入れる予定だった（見送り。#111 にだけあり、main には無い）。
- **C8 同じ SW の発行済みの要求と close。** 同じ SW で、ある tag に新しい未決着の要求（どの push・wake のものでも）がある間、
  その tag の古い個体の close はその場で行わず、予約に回す。P1 のもとでは新しい要求が成功すれば古い個体は置き換わる。
  U の受付は続ける（A10）。残るのは、C5 の期限の後、別の世代（K3b）、個体 ID の無い旧版の個体。
- **C7 SW の世代（D3、K3）。** 引退中の古い SW と新しい SW は、メモリの順番を共有しない。Cache の印の更新は read/modify/write
  で、二つのインスタンスの間では相互排他ではない。Web Lock は足さない。次の 2 つの順を既知の制限にする。
  （K3a）両方の世代が印を読んで空きと判断し、それぞれ T に要求を出す。P1 のもとで見えるのは 1 件だが、どちらが残るかは
  OS が決め、I4 の数が一時的にずれる。（K3b）古い世代が一覧で個体 X のオブジェクトを得た後、新しい世代が同じ tag に Y を
  表示し、古い世代が X を閉じる。Chromium は同じ tag の Y を閉じる。一覧が空になるので、C6 の自動の復元は保証できない
  （利用者の消去と区別できない）。古い個体が残っていれば C6 で戻す。K3a でも、別の世代の T が 120 秒を待たずに別の内容を
  置き換えうる（K5 の 120 秒の説明はここには当てない）。
  将来に短い区間の lock を足しても、手放した後に古い OS の要求が完了する順は別の手当てが要る。

I3d+ の他の項目はこの規則で扱う。`showDelivery` の `unneeded` の経路の古い個体の close、失効・legacy・タップの close は C1・C2。
解決しない表示 API が job tag を塞ぐ件は C3・C5。期限まで OS が応えない push は S26〜S30 と K2。Chromium の初回の共通の
tag の検査は、一覧の失敗を注入した専用のケースで、共通の tag・文言・理由と、後の承認の案内の個体を検査する（通常のケースでは
診断を理由に余分な表示を許さない）。一覧は取れても `clearForDisplay` が空き枠を作れない場合は、代用の U（理由は空き枠なし）として
扱い、`clearForDisplay` の前後で分かれた理由を診断に残す。

##### 既知の制限（調停器を入れた場合）

調停器を前提にした一覧。main の挙動の既知の制限は、この節の冒頭の「main に残る既知の制限」にまとめた。K3（C7）と K6 は main にも当たる。

- K1. OS が U の要求をすべて拒み、T も拒まれたか T を安全に準備できない（照会の不明、Cache・IndexedDB の失敗、空き枠なし、
  C4 の保留、R2d）場合、その push の見える通知は 0 件。U は A10 で必ず要求するので、OS が正常なら 0 件にならない。照会なしに T を出すと表示中の承認の案内を一般の文言で
  置き換えうるので出さない。
- K2. D に未決着が残り、実行できる選択肢が無い場合、通知の待ちは D で終える。後で成功すれば表示され（B1 の上限は保つ）、
  後で拒否されれば 0 件。iOS がこの push をどう数えるかは確かめていない（D4）。
- K3. C7 の二つの順（K3a・K3b）と、一覧の取得から `close()` までの間の競合。ブラウザに原子的な手段がない。K3b で一覧が
  空になった承認の案内は自動では戻さない。
- K4. WebKit の P1 と、古いオブジェクトの close が同じ tag の新しい通知を閉じるか。配線の PR の前に実機で確かめる。
- K5. 120 秒を過ぎて解除した、取り消せない古い T の要求が後で成功し、自動の結果を置き換える場合は戻せない（D6、Luca が了承）。
  承認の案内は C6 で戻す。置き換えは `notice-overwritten` に残す。
- K6. 31 秒以降の片付けと D7 の 1 件に戻す時刻は、SW が起動する次の機会に依存し、絶対の上限ではない。

##### 試験（見送り）

I3d+-1（#107）のモデル検査と、I3d+-2（#109）の C1〜C5・C8 の試験は main にある。それ以外は I3d+-3 以降の予定で、見送った。

- 調停器の単体試験。状態の表の各行と、同じ時刻の出来事（結果・候補・D・Q）の ±1 ms と microtask の前後を、偽のタイマーで確かめる。
- 網羅の試験。時刻を 50 ms 刻みにし、要求ごとの結果（成功・拒否・返らない）と時刻、準備の長さ、候補と貸与の求めの時刻を
  組み合わせ、すべての順で検査する: D の時点で表示済みか実行できる選択肢が無い。実行できる選択肢を捨てた 0 件が無い
  （候補が出せるようになった時刻と出した時刻を比べる。A7 で止まったことを成功と数えない）。OS の結果と製品が止めた理由を分けて記録する。
  D の後に代用の要求が無い。B1 ≤ 2 で、2 のときは E1・E2 の診断がある。通常の経路では B1 ≤ 1。50 ms より細かい順は
  単体試験と次の明示の試験で補う。
- 明示の試験: 反例 A（2150 ms と 2310 ms の到着）、反例 B、反例 C、H2 の遅い一般、H3 の続く push、二つの世代、tick とタップの
  割り込み、120 秒の前後、遅い成功と遅い拒否、event の後の成功（次の wake の照合）、R2d の前面（静かな U 1 回、旧承認を保つ、
  T の候補を作らない、照合より先に代用の U を出した場合に 2 つ目の U を出さない）、文言の表の各行の文言・無音・開く先
  （OS の `navigate` とタップの data の URL を分けて検査する）。
- 修正 2 の試験: U の予約の Cache が拒否する台本と返らない台本の両方で、期限の内に U が 1 件出る。tag の順番の待ちがあっても
  U が待たない。貸与の上限の境界（U をまだ一度も発行していなければ D − 400 ms、一度以上発行していれば D）と、2310 ms に 40 ms で
  準備できる T。
  重なりの中の貸与（S17a〜S17c）。D の後の U の拒否と待っている最終の候補（S28・S29）、D の後の abort と fence の確かめ。
  同じ SW で新しい U の要求が未決着の間に、collect が古い U を閉じない（C8）。C6 の要求の時刻による上書きの検出、一覧が空の
  ときに戻さないこと、`notice-overwritten`。120 秒より後に成功した一時の個体を、その個体 ID で予約し直して回収する。
  旧版の `T:temporary` が残る移行の数え方。
- 修正 3 の試験。(1) 偽のタイマーで、1850 ms に U #1 を発行して保留、2289 ms に 40 ms で準備できる T の最終の候補、2290 ms に
  U #1 が拒否。T が 2290 ms に貸与され、2330 ms ごろに要求されて成功することを確かめる。U #2 が仮にすぐ成功する台本でも、
  T の貸与の取り上げ（S17a と同じ）と B1 ≤ 2 を確かめる。(2) 移行の台本: 旧の T と `T:temporary` の 2 個体を seed し、
  `T:temporary` を閉じられる場合は物理的な一覧が 2 件以内、閉じられず安全な置き換えもできない場合は U を出して 3 件、
  `notice-legacy-overlap` の記録を確かめる。開始の時点から 3 件以上を seed する台本も置き、既存の超過と新しく起こした超過を
  区別し、件数を増やさずに回収できる個体から回収することを確かめる。どの台本でも push の見える通知を 0 件にしない。
- D7 の試験。(a) 承認の案内と対応する U が並ぶ順を、push の後に同じ event で走る tick（`service-worker/main.ts:263–272` の
  `work.then(() => shared.tick(...))`）と、後日の別の wake（tick・resume・タップ）の両方で起こし、B4 が 3 以上にならず、別の
  ジョブの U を閉じないことを確かめる。早い close が効く場合は先に閉じてから案内を出し、効かない・不明な場合は案内を遅らせない。
  (b) `notice-overlap` に試行 ID・個体 ID・並び始めと 1 件に戻った時刻がある。31 秒の時点で SW が起きない場合も、次の機会に
  1 件に戻す。
- 新しい版の順序。Z3 は修正後、U の最初の拒否で T に切り替わる順を検査する（今の `shared-worker.spec.ts:2241–2293` は U の
  3 回を前提にするので、新しい版の試験は別に書く）。Z1・Z2 は A5 の未決着 1 件の順を検査する。旧版の 3 試行の assert は、
  旧 head に当てて失敗させる試験だけに使う。
- 検出力。A3 を外すと Z3 が、A4 を待ち手の側で行うと Z1・Z2 が、A2 を外すと W1・W2 が、E1 の後着を外すと反例 A が、
  重なりの中の再試行を外すと反例 B が、世代を外すと反例 C が失敗することを確かめる。
- SharedWorker の結合試験。実際の fake-indexeddb と、tag 単位で置き換え・close する通知の rig（`shared-worker.spec.ts:403–429`）を
  使う。rig の一覧は取得した時点の写しを返し、close は呼んだ時点の tag の個体に作用するように分ける。P1 が崩れるモードも置き、
  上限が P1 に依存することを確かめる。検査は API の呼び出し数でなく一覧で行い、個体を data の push の試行 ID で今回の push と
  旧個体に分ける。show の確定と close のたびに B1・B3 の最大値を記録し、最後の一覧だけでは見落とす一時的な件数も見る。
- 修正の前に失敗させる試験。Z1・Z2 は `f7192cf` の製品に旧の 3 試行の台本を当て、拒否の回数と時刻が実際に起きたことを
  assert してから、push の終わりの 0 件で失敗させる。Z3 は `d5a8082` で、U の 3 回の拒否、保留中の自動の結果、U の最後の拒否の
  順が起きたことを assert してから 0 件で失敗させる（t208-3 の空振りを避ける）。W1・W2 は `93ac1cb` に同じ因果の台本を当て、
  今回の push の新規の個体が 2 件で失敗させる。修正後は、今回の push の個体は 1 件（例外の 2 件は理由つき）、一覧は旧承認を
  含めて 2 件以下。W2 は、今の fixture が一覧の戻りを U の開始に結び付けているので、「貸与の前」と「貸与の中」の二つの台本を
  時刻で書き、どちらにも一覧の検査を置く。`93ac1cb` の 1 回の個別の試行の守りの試験は残す。
- 二つのインスタンスの rig。一つの fake-indexeddb・Cache・通知の rig を共有する二つの SharedWorker で、K3a（両方が印の
  読み取りの後に T を出す）と K3b（古い一覧の close が新しい T を消す）を起こす。B4 ≤ 2、K3a の上書きの診断、K3b で一覧が
  空のときに自動で戻さないこと、古い個体が残る場合の C6 の復元を観測する。
- Chromium の引継ぎ。今の cold・restore・foreground と 2 秒の遅延は配線の PR の受け入れに使う。最初の一覧を CDP で一度だけ
  失敗させるケースは手順の PR で足し、共通の後に承認の案内が出て B3 ≤ 2、診断に理由があることを確かめる。
- iPhone の再テスト。(1) T と U の P1（同じ tag の置き換え）。順の差し替えに加え、遅れた古い U と後の U が両方成功しても、
  見える同じ tag が 1 件であることを、API の一覧と目視の両方で確かめる。I3d+-3 の前に、この手順と結果を用意する。(2) 古いオブジェクトの close が同じ tag の新しい通知を閉じるか。
  (3) 通常の承認の push を続けて、各 push に 1 件、`notice-overlap`・`notice-push-pending`・`notice-push-unshown` が出ないこと。
  (4) D4: 試験のビルドだけで、既存の `RIME_NOTIFICATION_PROBE` の分岐（`service-worker/main.ts:216–235`、
  `worker/notification-probe.ts:186` の `runProbe` の遅延の手順）を使い、表示を D の後（event の中）に成功させる場合と、
  event の完了の後に成功させる場合を分けて試す。どちらも、その後の push の配信と購読の状態を記録する。測れなければ K2 のままにする。
  試験通知の種類は増やさない。

##### 実装の分け方（I3d+-2 は main、I3d+-1 は削除、I3d+-3・-4 は見送り）

- **I3d+-1 調停器と総当たりの試験（#107。製品からは使わず、t503 で削除）。** 入出力を持たない調停の状態の機械と、偽のタイマーで表示 API の成功・拒否・保留の時刻の
  組み合わせを機械的に総当たりする試験（モデル検査）。配線はしない。
  - **検査する性質。** (性質 1) どの順でも、push の通知の待ちの終わりの時点で、その push の見える通知が 1 件以上。ただし OS の台本が、
    規則の範囲で出せた要求をすべて拒否か期限まで保留にした場合と、L88 の `legacy-excess` を除く。後者は OS の制約と別に集計する。台本は、枠と試行の番号ごとに結果と時刻を決める。D の前に成功する
    要求が台本にあり、それを出す時間が残っていたのに 0 件なら失敗とする。(性質 2) 同じジョブの物理的な一覧（旧の tag を含む）は
    常に 2 件以下。3 件を許すのは、論証 1 の旧版からの移行の例外の条件が台本で成り立つときだけ。最後の一覧だけでなく、
    show の確定と close のたびの最大値で見る。(性質 3) 2 件以上が並んだら、L84 の (b) の診断（`notice-overlap` か
    `notice-legacy-overlap`。試行 ID、個体 ID、並び始めと 1 件に戻った時刻）が残る。
  - **総当たりの範囲。** 時刻は 0〜3000 ms を 50 ms 刻みにし、規則の境目（Q、E1 の 600 ms と D − 200 ms、貸与の 350 ms・700 ms、
    D − 400 ms、D − 550 ms、D）の各 ±1 ms と同じ時刻を加える。要求は push ごとに各枠 3 回まで（合わせて 6 回）、要求ごとの結果は成功・拒否・
    保留（返らない）の 3 つ。候補は一般と最終の T と U、照会の結果は成功・不明、貸与の求めは 2 回まで。同時に動く push は
    同じジョブの 2 つまで、SW の世代は 2 つまで、tick は同じ event の tick と後の wake を合わせて 2 つまで。旧版の `T:temporary` の
    seed は 0〜3 件。同じ時刻の出来事の順はすべての並べ替えを試す。1 回の実行の組み合わせの数と所要時間は試験の出力に記録し、
    上限は 16 コアで 15 分。CI は境界の時刻掃引、代表時刻と 6 試行の結果の直積、push・世代・wake・seed の
    直積を検査する。試行結果の直積は候補 1 件・seed なし・push 1 件。並行性の格子は全件成功・close 100 ms・各 push の
    common 1500 ms で seed・push・世代・wake を組み合わせる。移行の格子は close 確認 1949/1950/1951/2200 ms と U の応答遅延、
    および T の保留・E1 の発行時刻・明示拒否と再試行・close の不成立を組み合わせる。継承した超過から close が確認される場合は、
    締め切りと D − 400 ms の前後で T の長い準備と組み合わせる。CI と周期用に移行と回帰の系列を含む。
    周期用は `RIME_NOTICE_GRID_SHARD` に 0 から 15 を一つずつ指定して
    `pnpm --filter @rime/web test src/lib/worker/notification-arbiter.spec.ts -t "model grid"` を実行する。定期実行の設定は I3d+-2。
    全イベントの独立な時刻を掛け合わせた直積は、これらの探索の範囲外。固定台本と同じ入力（時刻・結果・初期状態）を生成したかと、要求の発行列だけが一致したかは、実行結果の別の欄に記録する。
  - **網羅できない部分。** 実 OS の挙動（表示の遅れの分布、tag 単位の close、通知の数え方）、WebKit の P1、iOS の購読の維持、
    上の上限を超える組み合わせ、全次元の独立な直積、未探索の順と探索済みの順の等価性の証明、旧版の製品 SW
    （`f7192cf`・`d5a8082`）の再実行。実 OS・WebKit・iOS は I3d+-3 の iPhone の確認と後の観測で扱う。
    P-diag のモデルは偽の OS の物理一覧で診断 reducer を検査する。製品で `getNotifications()` を観測する時刻と実際の重なりの差、
    close と照会の結果や件数・個体 ID の診断への接続と永続化は I3d+-2/-3 の配線で検査する。
    L88 の継承した超過は試験で別の既知の制限として記録し、配備前の旧版停止と回収で回避する。
  - **受け入れ条件。** t213-4 の 2 順を格子とは別の固定台本に含め、直す前の規則での失敗と修正後の成功を確認する。見つかった順は I3d+-1 の中で規則を
    直して閉じ、この節（状態の表・規則・論証）も同じ PR で合わせる。L87 のマージ条件は CI 用の格子、周期用の 16 シャード、
    固定台本の全件合格と、網羅できない部分を PR の本文と設計に記すこと。Z1〜Z3 は次の対応で状態機械の台本を使う。

    | 旧版      | 固定台本で再現する順                         | 状態機械で確かめる結果                         |
    | --------- | -------------------------------------------- | ---------------------------------------------- |
    | `f7192cf` | Z1、照会後の T の最初の拒否が 1080 ms        | T は 1 要求、E1 の U が表示                    |
    | `f7192cf` | Z2、保留していた T の最初の拒否が 1500 ms    | 同じ枠の並行要求を出さず、E1 の U が表示       |
    | `d5a8082` | Z3、1800 ms の自動結果と 1900 ms の U の拒否 | 保持した T の最終候補を U の最初の拒否後に表示 |
- **I3d+-2 安全な送信と close（#109、main。製品で使う）。** 修正 1・2 の報告（t212 の「実装の PR の分け方」）のとおり。C1〜C5・C8、要求ごとの個体 ID と
  data の試行 ID、予約の並行化、Cache の印の新旧の互換。
  同じ SW の `NotificationCleanup` が tag の発行と個体の close を順序付ける。表示結果は列の外で処理する。
  同じ tag・個体の並行する掃除は一回の再照会を共有する。通常の共通表示は掃除を待たず、再試行は発行の直前にも期限と表示済みを確かめる。
  検証済み失効の全件照会が失敗・時間切れの場合、アカウントと失効通知を処理した時刻を 48 時間 Cache に残す。
  後の collect でその時刻までの個体を片付け、再登録後の個体を保つ。
  版 2 の個別の表示は既存の処理経路で再判定し、保留の時は push の共通表示に回す。共通表示は予約と並行で発行する。
  一時の通知の予約が失敗または失効した場合は、後の一覧で理由を読み、最初の再予約から 31 秒を置いて回収する。
  48 時間保持する旧キーには従来の visible と旧 pending だけを書き、新しい保留は同じ名前空間の別キーに個体単位で記録する。
  ロールバックした読み手は旧キーを従来どおり読み書きでき、旧 collect は新しいキーの期限を尊重する。時刻つきの旧 pending は
  保持ヘッダーから記録時刻を復元する。時刻のない旧 pending は無期限に維持しない。新旧世代の同時処理は K3 の範囲。
  調停器は貸与の短縮を準備側に通知する。16 シャードの格子は週次と手動実行の workflow で走らせた（t503 で削除）。
- **I3d+-3 有効化（#111、見送り、L93）。** push の表示を調停器に通す。HIGH_RISK。マージの条件は、I3d+-1 の総当たりの試験の合格（その時点の規則で）、
  iPhone での P1（T と U の同じ tag の置き換え）の確認、D7 の (a)〜(c)。
- **I3d+-4 Chromium と手順（見送り）。** 一覧の失敗を注入するケースと、`docs/iphone-rime.md` の再テストの項目。
  `docs/iphone-rime.md` の SAS の節の更新だけは #114 で済ませた。

境目（server、api-types、`ports.rs`、rime-core）の変更は要らない。通知の data に足すのは端末内の試行 ID と理由の符号だけで、
診断の種類は端末内の記録（`storage/diagnostics.ts`）に足す。D4 の遅延は Web の試験ビルドの中だけ。

#### I3f 試験通知（L63・L66）

試験通知の予約と配送は、サーバーが `RIME_NOTIFICATION_PROBE=1` のときだけ有効。既定ではオフで、予約 API は 404 を返す。
予約 UI は `VITE_RIME_NOTIFICATION_PROBE=1` でビルドした Web の `/diagnostics` にだけ出す。本番サーバーは設定をオフにするため、
本番では試験通知を配送しない。

試験フラグのない通常ビルドの SW が試験 push を JSON として受けた場合は、一般通知を出す。
**既知の制限（V7）。** WebKit がネイティブの Declarative Web Push として受けた V7 を通常ビルドの SW に渡すと、
WebKit は `navigate` を持たない一般通知への置き換えを拒み、payload が宣言した試験通知をそのまま表示する。
L66 により、t161 の一般通知の条件は、この経路では「可視の通知が出る（宣言の通知）」として扱う。
宣言の通知が表示されるため、iOS の可視通知の要件を満たす。
[WebKit の置き換え処理](https://github.com/WebKit/WebKit/blob/bb09dadea639bc4cf5ef573e761c882ca2cfcb7e/Source/WebCore/workers/service/ServiceWorkerRegistration.cpp#L320-L334)、
[WebKit のフォールバックの説明](https://webkit.org/blog/16535/meet-declarative-web-push/)

### 5.4 状態表 v3

S0 未処理、S1 初回処理中、S2 共有の承認待ち、S3 判断後の処理中、S4 終了。S1・S3 の実行は SW がロックを持つ。
S2 の照合・判断の追記は短い SW ロック内で行い、利用者を待つ時間にはロックもリースも残らない。

| #   | 前 → 後                            | 出来事                                       | SW・サーバ（API・ロック・リース）                                                                                 | ページ・通知の観測点                         |
| --- | ---------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| U1  | S0 → S1                            | 初回・通常 push、先着                        | 一般通知。SW がロック・outcome・通常 claim。版 2 は 10 秒                                                         | 一時通知を予約                               |
| U2  | S1 → S4                            | 自動、既存結果、未知のメソッド               | bind_request で代表を確認。判断・履歴候補、authorize、complete。未知のメソッドで ID を読めれば unsupported エラー | 自動の通知は設定どおり                       |
| U3  | S1 → S2                            | 承認が必要                                   | 代表だけが候補と pending を記録。defer の T1/T2 で B nonce を消費し非公開で保存してリースを閉じる                 | 全端末に案内は一回分。依頼元にはまだ応答なし |
| U4  | S1 → S2 または S0                  | defer 応答喪失または停止                     | 保存済み outcome を確認。未確定なら restart または再配送で新しい nonce。旧候補は未公開                            | 未確定の仮記録は出さない                     |
| U5  | S2 → S2                            | push・初回・visible・pageshow・タップ・tick  | SW が outcome とログを確認、表示だけでは claim しない                                                             | 現在の fence のフォームを一度だけ表示        |
| U6  | S2 → S3                            | 同時承認・拒否、共有追記直後の停止           | IDB 条件付き保存、SW の共有ログ追記。勝者の判断を他端末の tick でも発見し、先着 claim。追加入力なし               | submitted・accepted・done を分ける           |
| U7  | S3 → S4                            | 承認、または利用者が拒否                     | 現 head・メンバー版と短時間許可の上限を照合。代表が実結果または approval_denied を確定し期限切れ候補を捨てる      | 履歴と完了は outcome から確かめる            |
| U8  | S3 → S2 または S4                  | L17・表示不一致・同期障害                    | author 失効、L17、短時間許可の期限を再検証。判断確定前は必要なら再 defer、確定後の旧 allow はエラー               | 旧フォームを無効にする                       |
| U9  | S0・S1 → S0 または S1              | SW 停止、通常リース喪失                      | 通常配送。旧 SW ロックと nonce を持ち越さない                                                                     | 一時通知を掃除                               |
| U10 | S2・S3 → S2 または S3              | 共有判断確定後の停止、再開途中や T1 後の停止 | 前面 tick・次の起動が再開。参照を失った自己のリースは outcome → 同じ approval_fence の claim → restart            | 全端末停止時は再開方法を表示、再入力不要     |
| U11 | S1・S3 → 同じ状態                  | 他端末に有効なリース                         | 競合と残り時間。tick で lease 状態を読み直し、期限・release 後に再試行                                            | 古い fence と判断を上書きしない              |
| U12 | S0〜S3 → S0・S2・S4                | 端末の失効、組・アカウント取り消し           | 墓標と未反映のメンバー変更を先に確認。別端末の authorize も停止し、新世代で choice author を再検証                | 失効端末の表示と保存を消す                   |
| U13 | S0〜S3 → S4                        | 締め切り、complete と競合                    | 期限後の T2 は拒否。代表の候補のみ outbox 化して approval_deadline を保存。追随は選ばない                         | 期限切れ表示。旧成功通知を出さない           |
| U14 | S2・S3・S4 → 同じ状態              | 遅着、古いタップ、ロック解放後の応答         | iOS の一般通知と outcome 照合。旧試行は追加通信なし                                                               | 処理済み・承認期限切れ・終了を区別           |
| U15 | S1 → S0                            | 通常 release                                 | リースとロックを閉じて通常配送                                                                                    | フォームなし                                 |
| U16 | S1 → S0、S3 → S2 または S2/S4 維持 | 復元・再起動・outbox 後着・旧モード起動試行  | 墓標・束縛・終端 intent を照合。未照合の応答は保留。束縛済み／未照合の束縛 intent があれば legacy 起動拒否        | 履歴と通知を照合                             |
| U17 | S1・S3 → 同じ状態                  | 有効なリースを restart、その再送             | 有効 ref で restart。応答喪失は outcome → S3 は同じ approval_fence、S1 は通常 claim → 取得 ref で restart         | 承認通知を増やさない                         |
| U18 | S4 → S4                            | 完了直後の停止と世代交代                     | 終端の応答 ID・fence と期限を照合し、履歴・grant を checkpoint へ。保持切れの未検証候補は無効                     | 旧鍵のない端末でも要約と確定権限が読める     |
| U19 | 別ジョブの S1 → S4                 | connect 以外の同一操作を新しい ID で送り直す | 別 ID の代表が一致・期限前の効果・L17 を検証。期限後の確定済み decision には approval_expired だけを返す          | 短時間許可が有効なら再確認を省く             |
| U20 | 追随の S1 → S4                     | 同じ要求 ID が別イベントで到着、内容違い     | 進行中は適格 Relay を追加。未追記で閉鎖後も束縛を維持し、選択済み応答だけを再公開。内容違いは応答なし             | 二つ目のフォーム・別応答なし                 |

U20 の履歴は再公開を確定した追随の outcome の応答 ID と追随の再公開 fence を照合し、再公開せず閉じた追随の outcome では応答欄を省く。

試験は U1〜U20 に開始状態・競合順序・観測点を割り当てる。特に次を試す。

- U6/U10。案内消費後・共有追記直後に SW を kill。別の前面端末、または全停止後にアプリを開いた端末で追加入力なしに再開。
  U8/U11/U12 は release・失効・旧待ちの再作成を別端末の tick で観測し、現 fence だけが進むことを確かめる。
- U7/U8/U10。pending 後、choice 後、decision 後、authorize 後、T1/T2 間で狭める追記を差し込み、取り直し・世代交代後も
  取り消しより後の確定点で旧 allow の署名持ち分・ECDH・再公開・権限付与が通らないこと。既に確定した A 署名も
  応答に載せない。正常な別種の追記の後は head 更新で再開する。
- U3/U4/U7/U13/U16。期限切れ候補は期限前に公開されず、期限の境界と停止・復元を含め選ばれる応答は一度。
  通常応答の公開後、候補が残る古い主 DB に戻す試験と、終端 intent の確定前後で停止して別応答が選ばれない試験を含める。
  C2 の両クライアントで、十分な待ち時間を設定した拒否／未知メソッド／期限切れのエラーと、先に時間切れした後の
  同 ID の再配送・新 ID の再送を分けて検証する。期限切れ候補の署名時刻のまま Relay に受け入れられるかも確認する。
  U19 で引数・クライアント・メソッドが一つでも違えば再利用不可。
- U10/U17。S3 の参照喪失と restart 応答喪失を分け、同じ `approval_fence` の claim で現在を確かめて旧 nonce を使わない。
  U8/U12 は実行端末と異なる choice author を authorize 直後・T1/T2 間に失効させる。主 DB が墓標を反映する前、
  head がまだ同じ状態、世代公開後の各段で検査し、元の decision の有無で再確認・拒否を分ける。
- U19。fake clock で期限直前に decision を追記して停止し、チェックポイントで元行が整理された後に別端末で再開する。
  期限ちょうどに着いた新 ID と T1/T2 間に期限に達したケースも含め、旧許可の成功・A の効果が境界後に確定しない。
- U13/U20 と C2。二つの外側イベントで同 ID・同内容を同時配送し、片方を承認し他方は期限まで放置する。選択された
  通常応答のみが公開されること、先に期限切れを選んだ場合は同 ID の再送でも同じイベントだけを再公開すること、
  内容違い・世代交代・旧主 DB への復元で別応答が出ないことを確認する。公開候補の署名済み内容は期限前に一般取得・
  republish に使えない。B の失効やアカウント取り消しでは廃棄する。
- U18。complete 確定直後に SW を止め、世代交代後に旧鍵のない端末でも応答と権限が一意。48 時間を過ぎた未照合の例は
  記録の不確実性を表示・権限に反映する。待ち中に未接続だった端末で `approval_deadline` を使った期限切れ履歴と、
  直近24時間の集計境界を試す。
- 配備では旧 SW × 版 1、新 SW × 版 1、旧 SW × 版 2、新 SW × 版 2、切替前の rollback、切替後の追記停止を試す。
  旧 renew のループと旧権限での署名がないこと。通常・restart・resume と排他違反、outcome の各状態の項目を網羅する。
- U16/U20 と段階導入。最初の束縛 intent を耐久記録した直後・主 DB 確定の前でサーバを止め、未照合のままの legacy
  起動が拒否されることを確かめる。別の試験では最初の束縛確定後・ログ追記前で SW を止め、shared でサーバを再起動し、
  元の代表を復元できることを確かめる。追記ゼロのまま代表を応答なしで期限切れにしてから legacy 起動を試み、拒否と
  ログ・outbox の不変を確認する。shared で再起動し、同じ要求 ID を別の外側イベントで送り、別端末が処理しても新しい
  代表も応答も作られないこと。ログ追記・世代公開のみで印が付く場合の拒否試験も維持する。
- テンプレート変更、毎回確認優先、A 移管後の self 再評価、C3 の模擬 push 二端末、C6 の実機（ロック・前面・冷たい起動・
  古いタップ）と通知設定を確認。C6 旧版のロック中の自動署名は約 3.5〜4 秒。Issue #43 のモックは UI 実装前にオーナーが確認する。

- 必須の規則: 未知のクライアントの `connect` は、版 1 では `ask`、版 2 では利用者が先に範囲を選んで作った secret の
  照合（4.4.7。無ければ拒否。どちらも 0 章のなりすまし対策）。`connect` の済んでいないクライアントの
  署名・ECDH の要求は拒否。`connect` の `secret` は端末が bunker URI を作るときに生成し、権限ログで端末間に共有し、一回だけ
  消費する（一意タグ、4.4.5）。**A で kind 24133 を署名しない・権限の範囲だけを署名するのは端末の責務**（サーバは ID しか
  見ない、2.2）。端末側の `rime_core::device::sign_event` がイベント全体から ID を作り、方針を検査する。
- NIP-04 の復号の失敗は種類を区別せず一つのエラー応答にする（パディングオラクル対策）。これは利用者間の DM の
  `nip04_encrypt`/`nip04_decrypt`（A）の話で、引き続き対応する。
- **NIP-46 のやりとりそのもの**（kind 24133 の `content`）が NIP-04 の形式で届いたら、**仕様違反として無視する**（エラー応答も
  返さない。9.2）。サーバのジョブ経路（U5）は、`content` が NIP-04 の形（`<base64>?iv=<base64>`）の要求をジョブにせず数えて
  捨てる（push しない）。端末も、復号できない・NIP-44 v2 でない `content` には何も応答しない。`rime_core` の B 用の API は
  NIP-44 だけ（今のまま）。
- 実在するクライアントに合わせ、次の形は受け付ける: `connect` の空の第 4 引数と、値が null のメタデータの項目、
  `ping`・`get_public_key` の余分な引数一つ、`sign_event` の下書きの空の `pubkey`（無いのと同じ）。`tags` の無い下書きはエラー。
- エラー応答は `{id, error}` で、`result` は付けない。rust-nostr 0.45 は空の `result` をメソッドごとの形で先に解釈して
  失敗し、`sign_event` や `get_public_key` でエラーの理由が呼び手に届かなくなる。
- 10 メソッド（[NIP-46](https://github.com/nostr-protocol/nips/blob/master/46.md)）:

| メソッド                          | サーバへの追加の手順           | 備考                                                                                |
| --------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------- |
| `connect`                         | なし                           | 今の URI の secret なら新しい接続（一回だけ消費）。現役の接続なら自動確認（4.4.7）  |
| `get_public_key`                  | なし                           | A を返す                                                                            |
| `ping`                            | なし                           |                                                                                     |
| `sign_event`                      | `sign_user_event`（ID だけ）   | 端末がイベント全体から ID を作り方針を検査、署名をイベントに付けて結果に（4.4.3）   |
| `nip44_encrypt` / `nip44_decrypt` | `ecdh_partial`（相手）         | A の `_rpc` API                                                                     |
| `nip04_encrypt` / `nip04_decrypt` | `ecdh_partial`（相手）         | A の NIP-04                                                                         |
| `switch_relays`                   | `prepare_relays`（候補の一覧） | `ready` の一覧か `null` を返す。一覧なら `session.relays`（旧 Relay に応答、4.4.6） |
| `logout`                          | なし                           | 権限ログに記録してから ack（`session.end = logout`。配送は止めない）                |
| その他・将来のメソッド            | —                              | `error` 応答（unsupported）                                                         |

### 5.5 クライアントの表示名と接続の入力

- `connect` の第 4 引数の JSON と `nostrconnect://` の `name`・`url`・`image` は、申告したアプリの C は分かっても
  名称・サイト・画像の所有は検証できない。同じ無害化処理を通し、`{ name: string | null, host: string | null }` にする。
  JSON は UTF-8 2 KiB までのオブジェクト、認識する値は文字列だけ。URI 側は同じ項目の複数指定を欠落として扱う。
  URI は一意なトップレベルの `name`・`url`・`perms` を優先し、指定がない項目は一意な `metadata` の
  JSON から補う。トップレベルで重複する項目は JSON で補わない。`perms` は申告の表示にだけ使う。
  名前は NFC、制御文字・bidi 制御文字・改行を除去し、空白をまとめて前後を除き、最大 64 Unicode スカラーに切る。
  URL は 512 バイトまでの絶対 HTTPS URL で、ユーザー情報・フラグメントが無いときに ASCII ホストと実効ポートを採る。
  URL は文字列表示のみ。画像フィールドは描画・取得・永続化せず、Rime の既定アイコンを使う。
  不正または過長のメタデータは値を捨て、接続本体の妥当性とは分けて扱う。
- 申告値には確認画面、接続一覧、履歴、詳細通知の本文のすべてで「未検証」を直結して表示する（例「未検証のアプリ
  『Example』 · C の短縮鍵」）。名称が空なら C の短縮鍵。ホストだけが有効な場合もホストに「未検証」を付ける。
  鍵を展開して完全な C を照合できるようにする。文字列はテキストノードとして描画し、リンクや HTML にしない。
  メタデータは許可・セッションの識別・Relay 選択には使わない。同名の行をマージしない。接続確定時にだけ E2EE の
  接続記録へ載せ、後から来た未承認の `connect` で名称を変えない。ヘッダ・push・診断には載せない。
  [NIP-46](https://github.com/nostr-protocol/nips/blob/master/46.md)
- **Rime で QR を読む流れ**。接続画面の「QR を読み取る」で、ペアリング（PR #46）が選ぶカメラと QR デコーダーの
  部品を共用する。部品は文字列を返し、呼び出し元がスキームを検査する。ここでは既存の貼り付けと同じ
  `nostrconnect://` パーサ（最大 4 KiB、C・secret・Relay の検証は `lib/signer/outbound`）へ渡す。別用途の QR は
  エラーを出して貼り付けへ戻れる。スキャン、貼り付け、プレビューでは接続を始めず、短縮鍵・照合用の完全鍵、Relay、
  「未検証」の申告、選んだテンプレートを利用者が確認してから 4.4.7 の outbound を開始する。二重スキャン・二重
  タップで outbound を重複発行しない。読み取り完了・中止・画面離脱でカメラを止め、未許可・機器なし・ロックからの
  復帰で読み取りが失敗した場合は貼り付けへ案内する。画像・URI・secret を記録しない。
  **実装の状況（I5）。** `lib/ui/client-meta.ts` が申告値を `{ name, host }` に無害化し（NFC、制御・bidi・改行の除去、
  64 スカラー、512 バイトの HTTPS URL のホストと実効ポート、`image` は読まない）。
  `lib/signer/outbound.ts` が URI のトップレベルと `metadata` JSON から処理する申告値を選ぶ。
  `UnverifiedClient.svelte` が「未検証」を付けてテキストノードとして描画する。接続画面は貼り付けと QR で同じ
  `ConnectPreview` を出し、承認するまで outbound を始めない。テンプレートの欄は I3b で足す。
- **bunker URI を貼る流れ**。Rime で範囲を選んで `bunker://` を発行してコピーし、Nostr アプリの接続欄に貼り付ける。
  アプリは確認なしでその範囲でつながり、接続一覧と通知に出る（4.4.7。版 1 では、届いた `connect` を確認して承認する）。Rime 側の接続入力は `nostrconnect://`（L25）。

### 5.6 接続一覧と最後に使った日時

- 既存のクライアント画面と 4.4.7 の `GET /v1/sessions`・`POST /v1/sessions/end` を使う。認証したアカウントの
  `(B,C)` ごとにセッション行と検証済みログを結合する。サーバの known とログの有効な接続がそろったときだけ「接続中」。
  logout・block を投影済みなら先にその状態を出す。更新に失敗したときは
  古い一覧に最終更新日時と再試行を表示する。初回・前面復帰・sync 通知・自端末の操作後に更新する。
- **サーバに行がない接続**。ログでは有効なのに、サーバのセッション行がない接続は「つなぎ直しが必要」と出す。サーバは
  そのアプリを知らないので、待っても戻らない。使うには、アプリ側で新しい bunker URI などからつなぎ直す。同じ鍵のアプリも、新しい
  アプリと同じように接続できる。ログが有効な接続になるのは、サーバが行を確定した後だけなので、行のない接続が
  あれば、ログを読んだ後に一覧をもう一度だけ読む。それでもなければ、行は本当にない。ちょうど今つながったアプリや、
  一覧を読めないときには、この表示を出さない。アドレスの券がまだ有効なアプリ（発行から 20 分以内）の要求は端末に届き、端末の
  ログでは接続済みなので署名も受け取れる。だから、画面では「届かなくなることがある」と言う。切断したことにはならない。
  行がなくなる道として、文書にある手順は見つかっていない。行とログは同じ `main.db` にあり、古いバックアップを
  戻すとログは隔離されて、一覧そのものを読めない（[server-storage.md](server-storage.md)、Issue #221）。
- **接続の識別**。API 版 3 の有効な接続は `(B,C,sessionGeneration,activationId)` で識別する。接続の仮記録は
  claim の世代、設定画面の再承認は表示時の世代を持つ。受信・outbound の接続は `completed && session_applied`、
  設定からの承認は同じ `op_id` のサーバ成功を照合し、確定記録に実際の世代と元の job ID／op_id（`activationId`）
  を残す。設定からの仮記録は v3 の `approve_session.signerKey` に B を保存し、`confirm_session` は対応する仮記録から
  B を引き継ぐ。端末とキットは、読める v3 の仮記録とチェックポイントの B 付き状態を適用する前に検証済み B と照合する。
  受取端末も復旧の引継ぎを再共有で検証した B と照合する（5.8.1）。
  現在の行の選択も検証済み B に束縛する。B の再共有でも同じ公開鍵を使い続ける（4.2）。
  v1/v2 の B のない設定仮記録は旧手順で扱う。旧 known 行の切断対象の B は
  その時点の認証済み一覧と検証済みのアカウントの B から得る。仮の接続は現在の接続を切り替えない。成功した世代の
  大きい接続だけが現在の接続になる。遅れた確定も元の
  仮記録の位置で有効になり、終了済みの同じ世代を再び開けない。旧ログからサーバの世代と承認の対応を証明できない
  行は「再承認が必要」とし、同じ C が known という理由だけで旧権限を新しい行に対応付けない。
- **設定からの承認と再開（API 3）**。初回も、再読込して保存済みの操作を再開するときも、`POST /v1/sessions` の送信前に
  最新ログに追随する。同じアカウント・B・C・`op_id`・承認内容・対象世代の有効な仮記録と現在のサーバ行を照合し、
  その承認を無効にする後続の記録がない場合だけ、元の世代と検証済み head で送る。サーバの writer も新規適用時に head と
  対象世代を照合する。head は要求の署名に含める適用条件で、冪等性の照合は元の操作内容で行う。競合後も取り直して照合し、
  別世代へ付け替えない。
  送信の結果が不明な場合は、認証済みの読み取り専用の経路で元の操作の保存済み結果を照会する。同じ端末・アカウント・
  操作種別・`op_id`・元の操作内容に一致する結果だけを使い、一覧の現行行だけから成功を推測しない。照会はセッションの開始・
  block 解除・操作結果の新規保存を行わない。追随や照合に失敗した間は保存済みの操作を保留し、HTTP の新規適用と
  確定・取消の追記を止める。すでに成功した操作は、追随に成功して照合できた後に確定の追記だけを再開し、後続の切断や
  block の効力を保つ。
  I6 shared（API 2）は既存の端末側の照合と、同じ `op_id`・本文での再送、サーバの世代照合を使う。最新ログを検証できない間は
  開始・確定・取消を保留する。期待 head による新規適用の照合と、読取り専用の開始結果照会は API 3 で入れる。
- **版 3 のサーバの世代**。成功した接続・設定からの再承認は known から known でも世代を 1 進める。Relay 一覧だけの
  変更は接続の世代を維持し、内部の購読の更新順は writer の確定順を使う。終了した行を整理しても `(B,C)` の最後の世代を
  小さな墓標として B が受付を続ける間保持する。行がなければ claim の基準はこの墓標、未登録なら 0。設定の新規作成は
  行なしを `expected_generation: 0` で照合したうえで、墓標の次の世代から始める。世代の比較と更新は writer 上で原子的に
  行う。復元に備えて最後に確定した世代と状態を `local.db` の ratchet、変更中のものを intent で管理する。古い主 DB と
  照合できない行は隔離し、古い世代で終了・開始・署名を通さない。行の状態と世代を照合できてから再開する。
  **版 3 を有効にする前の確認。** 記録の版 2 の接続は世代を比べないので、行がなくなっても、つなぎ直せば有効になる。版 3 の記録は、
  前より大きい世代だけを有効にする（`sync/state.ts` の `resolve`）。墓標がないまま行がなくなると、世代は 1 に戻り、つなぎ直した
  接続が前の世代を超えるまで有効にならない。版 3 を有効にする人は、墓標を先に入れ、行のない接続のつなぎ直しを試す。
  この墓標は一覧の 1024/256 行に数えない。クライアント向け一覧と終了 API の型は従来どおり。
  通常の署名・暗号処理は、リースの世代と検証済みログの接続を照合する。writer は authorize と副作用の確定で
  リースと現行行の世代・状態を照合し、再接続のサーバ確定から新しいログの確定までの間も旧権限を使わせない。
- **利用者による切断**。画面が照合した接続の識別と一つの `op_id` を持つ `restrict.logout` を E2EE ログに条件付き
  追記する。追記直前にサーバ行と最新ログを読み、両方が表示時の接続を指す場合だけ書く。head 競合時も同じ対象を
  照合し直し、別の世代に変更しない。投影と L17 は、この記録をその接続の許可と未履行の要求にだけ適用する。
  記録より先に仮記録があり、後から接続の成功が判明しても、新しい接続の世代に古い切断は効かない。
  block の優先規則は 4.4.7 に従う。
- **接続を証明できない旧 known 行の切断**。再承認が必要な行にも「切断」を出す。現役端末が認証済みの一覧で見た
  `(B,C,G)`（`G` はその known 行の世代）を対象にする。追記前に最新ログと行を取り直し、同じ known 行が存続する
  場合に、`restrict.logout` の `target: { kind: "legacy_row", signerKey: B, sessionGeneration: G }` を同じ条件付き
  追記で記録する。接続を証明する `activationId` は要求せず、権限を付与する操作は行わない。後から G の接続の
  確定記録を得ても G にだけ終了を適用する。G より新しい接続には投影・L17 のどちらでも効かない。
  元の `expected_generation: G` と同じ `op_id` で既存の終了 API を送り、再開・競合・block の扱いは通常の切断と同じ。
  追記前に行が変わっていた場合は一覧を更新し、追記後に新世代になった場合はその世代に追送しない。
- 追記後は元の `expected_generation` と `op_id` で `POST /v1/sessions/end` を送る。操作は固有タグ
  `H_tag("client-logout" ‖ op_id)` で一回だけ追記し、同じ ID の再送では対象と記録内容を照合する。中断時は
  実行した端末が保存済みの本文を同じ `op_id` で送る。別の現役端末はログ／checkpoint の未照合操作から対象を復元し、
  サーバ行がまだ対象世代なら同じ本文で実行できる（サーバの冪等照合が端末別でも世代の条件で状態更新は一回）。
  終了済み・block・新世代が観測できれば完了／競合として閉じ、`logout_settled` を追記する。通信失敗や照合できない
  状態では「切断中」を維持して前面復帰・同期後に再試行する。保存済み HTTP 成功を再取得したときも最新の行とログを
  照合する。新世代への切断を望む場合は新しい確認と `op_id` が必要。セッションが known でも対象接続の終了がログに
  確定した時点で署名は止まる。サーバへの着地後、画面の状態も収束する。
- クライアント発の `logout` にも claim と現行ログが指す接続の世代を付ける。ジョブ完了時に lease に固定した世代を
  writer が照合し、新世代や block に古い logout を適用しない。残る応答・既に認可した処理は 4.4.5.2 と状態表の規則に従う。
  「ブロックする」は新しい依頼の配送も止める既存の操作。
- 「最後に使った日時」は、端末のログにある、許可して応答を作った新規の署名・暗号化・復号の最大時刻。照合済みの履歴に加えて、
  まだ照合していない候補も数える（t518。候補はアプリの要求を実際に処理した端末が書くので、使ったことの証拠になる。
  サーバの照会はしない。同じ要求の候補が後でエラーに差し替わったら数えない）。設定の更新、接続、ping、
  拒否、期限切れ、同じ応答の再公開は除く。履歴の表示期間とは独立に `(B,C)` ごとの最大値をチェックポイントへ持ち越す。
  既存端末の照合済みの値と統合するときも最大値を採る。v2 からの移行では確認できる履歴から再構成し、根拠が無ければ
  「記録なし」。**今の制限（t518）**: チェックポイントへの最大値の持ち越しは未実装で、世代交代で渡るのは直近 24 時間の履歴だけ。
  端末や復旧キットの追加・失効の後は、その前の 24 時間に使っていないアプリが、次に使うまで「記録なし」になることがある。セッションが上限整理で消え、ログにも現役の接続が無ければ要約を落とせる。サーバの `updated_at` は
  状態を変えた時刻のまま使い、これも既存の 1024/256 行の上限も利用日時の集計から独立。

### 5.7 受付制限と連続署名の検知

| 場所                         | 単位と既定値                                                                                              | 数え方と超過                                                                                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| サーバの共通 `RelayHub` 受付 | 論理接続 `(B,C)` ごと毎秒 2 件、バースト 120 件                                                           | 検証済みの受信 kind 24133 に、2 件/秒・容量 120 のトークンバケット。既存の検査と重複排除を通ったキューへの投入成功時だけ消費。超過時はキュー・ジョブ・push を作らない |
| サーバの共通 `RelayHub` 受付 | B ごとに、接続していない C の全員で同時 4 件、その後 20 秒に 1 件。C ごとは同時 3 件、その後 60 秒に 1 件 | 4.4.7 の `KnownClients` が未知と答える C だけを数える。投入成功時だけ消費し、断った要求は何も減らさない。超過時はキュー・ジョブ・push を作らない                      |
| SW の A 署名判断             | アカウント内の `(C,kind)` ごと直近 60 秒に最大 10 件                                                      | 新規の論理要求で自動署名するときに予約。11 件目からは「短時間に同じ種類の署名が続いています」と表示し、今回だけの確認へ                                               |

- サーバの接続は WebSocket や IP ではなく宛先 B とイベント署名者 C。既知・未知に適用し、内蔵・外部 Relay と
  ソケットの張り直しで共有する。既存のフレーム／IP／作者／全体／予約枠（`docs/relay.md`）も独立に適用する。
  キューへ入らなければどちらの受付トークンも消費しない。応答の B 署名、重複 ID、内部 outbound は数えない。
  既存のロックの下でリプレイ・バケット確認・投入・消費を直列化し、内蔵 Relay は受付拒否を既存の rate-limit の
  `OK false` で返す。外部 Relay では超過を破棄する。サーバは依頼の内容を復号できないので NIP-46 の応答を作らない。
  単調時計で補充し、満杯になったバケットを削除する。B/C バケットの件数には `signer_replay_capacity` と同じ数値を
  独立の上限として適用し、既存のリプレイ記録の枠を減らさない。満杯から新規キーを追加する必要があれば拒否する。
  再起動でこの短期枠は初期化され、ジョブの重複判定は既存の永続化を使う。
- 接続していない C の枠は、一人の他人が大量の要求で接続済みのアプリを止めることを防ぐ。端末は要求を一件ずつ処理するので、
  未知の要求の数を抑える必要がある。待ち時間の上限は 120 秒なので、並ぶのは最大 4 + 120 ÷ 20 = 10 件。端末はこれを一つの列にまとめ、
  接続済みのアプリと交代で処理する（4.4.5.2）。端末かサーバが交代を知らない古い版の間は、10 件すべてが接続済みのアプリの前に
  並ぶことがあり、1 件 2 秒のスマートフォンで 20 秒になる。内蔵・外部 Relay、鍵、送信元を通じて一つの枠で、
  接続の有無はサーバが今持つ行（4.4.7）だけで決める。切断・`logout`・block をした C は、その確定の後から未知として数える。
  C は `connect` の応答が公開される前に既知になるので、応答を待って送る要求はこの枠を使わない。
  大量の要求が続く間は、新しいアプリの接続が遅れるか失敗する。接続済みのアプリは止まらないが、応答は未知の要求と交代する分だけ
  遅くなる。その間でも端末から始める
  `nostrconnect://` は使える。詳細と、残っている制限は `docs/relay.md`。
- SW は `decision` に自動署名枠の予約を含め、権限ログの head を比較して追記する。予約時刻は補正した API 時刻
  （Unix 秒）、単位は署名済みログの `(C, kind)`。窓は `(now - 60, now]`。API 時刻が取れないか巻き戻りを検出したら
  自動処理は確認へ。見込み時刻を過ぎていても将来側の既存予約を削除しない。head の競合では読み直して件数を数え直す。
  再開・引き継ぎは同じ論理要求の予約を再使用し、同じ応答の再公開では予約しない。失敗した自動署名の予約も窓内は
  残し、成功・失敗で枠が揺れないようにする。世代交代は未期限の予約を全部持ち越す。利用者が確認した署名は新たに
  枠を予約しない。連続署名の確認から「今後自動」は選べない。すでに拒否・毎回確認の要求はそのまま扱う。

### 5.8 クライアントポリシーのログとセキュリティの記録

- 4.4.5.1 と同じ公開ヘッダ・暗号・条件付き追記を使用する。新しい型を古い読み手が見落とさないよう、ログの平文
  `v: 3` とチェックポイントの平文 `version: 4` を使う。新しい読み手は旧版を読める。未知の平文の版・型は
  `update_required` で head を進めない。v2 の `displayHash`・仮承認・履歴候補・応答の照合は元の値と規則で検証する。
- L68 の平文 v2 への項目追加は 4.4.5.1 の例外による。v3 と checkpoint v4 でも同じ `outbound` を読み書きし、API 3 の段階の
  世代公開でも同節の照合を通す。L50 の表示は [I6 shared の設計](i6-shared-switch.md) に従い、先に平文 v2 で有効にする。
- **API 3 の段階の有効化**。I6 では shared（API 2、平文 v2、checkpoint v3）を先に既定化する。API 3 の段階の先行 PR は
  読取り互換・実装・配備まで行い、API 2 のまま動かす。SW・確認ページ・復旧キット、
  5.1 の全判断表（62・1059 の毎回確認を含む）、スコープ、5.7 の両制限、5.6 の世代付き切断、監査同期を含む
  同一のリリース一式が配備され、版 3 の組み合わせ試験と 5.8.1 の停止・復旧の試験が通ることを切替条件にする。
  QR の配備はこの認可切替から独立。
  運用者はリリースに対応するサーバ・Web・キットの配布版を確認してから切り替える。旧 SW・ページ・キットは更新まで
  処理を止める。4.4.5.4 と同様に新規受付を止め、版 2 の有効リースを排出し、確定済み応答の公開待ちを引き継ぐ。
  版 3 の対象 API では `X-Rime-Protocol: 3` を必須とし、旧版へのリース・セッション更新・権限ログの読み書きと世代公開を
  拒否する。旧 v2 の待ち・選択は元 digest で検証し、新表に従って判断し直す。毎回確認への変更や確認表示の変更では、
  旧選択や短時間許可で進めず、L17 の再確認の経路へ移す。判断の追記まで済んだ未履行ジョブも現行ポリシーで
  再検査する。L17 が再確認を許さない確定済み判断で許可が失われた場合は副作用を確定せず、利用者の新規依頼を
  版 3 の規則で確認する。同じ論理要求の選択済み応答は 4.4.4.1 の規則を維持する。
- **後戻りの境界**。切替の最初に、受付再開・API 版 3 の告知・最初の束縛／ログ追記／世代公開より先に、
  `local.db` にストアの最低プロトコル版 3 を耐久記録する。旧バイナリもこのストアを開けないよう、この取引で副 DB の
  `store_identity` を `store_identity_v3` に変更する。旧バイナリは既存の適用済み migration を繰り返さず、起動時の
  旧名への照会に失敗する。版 3 対応の入口は新旧の名前・最低版・store ID の対応を検査する。
  次の主 DB 取引で同じ切替 ID・版を記録し、両方を照合して
  から受付を開く。開く前に現存する旧セッション行の世代と状態も副 DB に控え、旧行の切断を含む 5.6 の照合に使う。
  切替が中断しても最低版は戻さず、同じ切替 ID で照合を再開する。起動・復元コマンドは
  `local.db` の最低版を入口で照合し、版 1/2 での起動は受付前に拒否する。4.4.5.4 の最初の束縛に対する shared 専用の
  印と既存の intent を維持する。古い主 DB は版 3 対応のセーフモードでだけ開き、最低版を保持して復元を確認する。
  `local.db` が欠落、別ストア、最低版を照合不能なら起動・署名・追記を止める。主 DB の印の欠落から旧版の利用を許可しない。
- v3 の ID・時刻・並び順・JSON 検証は 4.4.5.1 に従う。追加する平文は下表。スコープは
  `{ relayUrl }`・`{ httpHost }`・`{ zap: true }`・`{ appData: { userKey, d } }` のいずれか。
  接続承認で空のスコープ一覧から始め、アプリごとの一覧は種別と値の辞書順で重複を許さない。権限の取消は同じスコープのキー。
  スコープ許可と d の所有先は別の状態で、取消で所有先を移さない。既存の広域許可からスコープを推測しない。
  各スコープの有効許可は C ごとに 64 件、d の所有先はアカウントごとに 1024 件を初期上限とする。
  費やせる checkpoint の増分は 1 MiB とし、追加許可と d の予約の時点で正規 JSON への展開サイズも照合する。
  新しい枠が取れない場合は今回だけ確認でき、既存の許可・所有先・未期限の予約は追い出さない。

| v3 の種類                             | 追加の値                                                                                                                                                                  | 一意性・有効化                                                                                              |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `approve_session` と接続の `decision` | `clientMetadata: {name,host}` または null、展開した署名・暗号・スコープの許可。`approve_session` は `signerKey`（B）を必須とする                                          | 既存の接続確定条件と同じ。設定の確定は仮記録から B を引き継ぐ                                               |
| `decision` と `restrict`              | `grant.scope`／`revoke_scope.scope`、自動署名の場合 `autoSign: {kind, reservedAt}`                                                                                        | 既存の要求タグ。grant は成功で確定、取消は先に効く。初回 d の予約は後続の `decision` が最新 head で照合する |
| `approval_pending`・`job_history`     | `display` に無害化した `clientMetadata` と確認種別・対象（下記）を追加                                                                                                    | 既存のタグ・fence・応答 ID・表示 digest の規則。v3 の表示で初めて出した値だけを v3 の digest に入れる       |
| `approval_pending`・`approval_choice` | `sessionBinding`                                                                                                                                                          | 元の待ちと判断の接続を照合。再取得したリースで置き換えない                                                  |
| `decision`                            | `sessionBinding`、共有承認では `approvalSource.sessionBinding`、短時間許可では `onceSource.sessionBinding` と `onceSource.authorizedSession`                              | 通常操作の判断と成功再公開の照合に使う。元の承認／短時間許可の束縛も保持                                    |
| `approval_once`                       | `sessionBinding, authorizedSession`                                                                                                                                       | 元の成功・現在の接続・期限を照合した場合だけ有効                                                            |
| `security_event`                      | `source, event, occurredAt`。種別ごとの主体と対象は下記                                                                                                                   | `H_tag("security-event" ‖ sourceId)`。source と状態を検証できる場合だけ記録する                             |
| `confirm_session`・接続の確定         | `sessionGeneration, activationId`                                                                                                                                         | 5.6 のサーバ成功と元の仮記録に結び付ける                                                                    |
| `restrict.logout`・ジョブの logout    | 通常は `target: { kind: "active", signerKey, sessionGeneration, activationId }`、旧行は `target: { kind: "legacy_row", signerKey, sessionGeneration }`。C は既存の client | 5.6 の対象だけに適用する                                                                                    |
| `logout_settled`                      | `operationId, result: ended\|superseded`                                                                                                                                  | `H_tag("client-logout-settled" ‖ operationId)`。サーバ行の照合で未確定の追送を終える                        |
| `security_gap`                        | `fromCursor, throughCursor, reason: retention\|unresolved_restore`                                                                                                        | `H_tag("security-gap" ‖ u64be(fromCursor) ‖ u64be(throughCursor))`                                          |
| `security_cursor`                     | `throughCursor`                                                                                                                                                           | `H_tag("security-cursor" ‖ u64be(throughCursor))`。照合済み範囲内で最大値を使う                             |

- L17 の狭める変更には、要求から再計算したスコープの取り消し、d の競合、セッションの終了を含める。
  他スコープの許可で代用しない。短時間の同一操作の許可でも、実名義・対象・時刻の必須検査は再実行する。
- v3 の `display` は 4 KiB 上限を維持し、型付きの要約（AUTH の URL、HTTP の URL と method、Blossom の操作と期限と
  対象、Zap の金額と相手、d と競合、アカウント消去の対象、DM または gift wrap の警告、連続署名の理由）を持つ。
  `approval_choice` の always は、待ちの表示から再計算した選択肢とスコープが一致するときだけ使う。
  AUTH の challenge、HTTP payload の中身、暗号メールの本文、secret や nsec は表示・履歴に含めない。
- **セキュリティの出来事**は「いつ・何が・どの端末／アプリに起きたか」の要約。履歴に同じ操作を二重表示しない。
  権限変更は `grant`・`restrict` の有効化／取消位置の認証済み元レコード（種類＋元 seq＋record hash）から投影する。
  既存のレコードが証拠なので別の `security_event` は不要。仮 grant の失敗は権限変更に数えない。セッションの切断は
  logout の位置で記録する。自動・手動で確定した署名の履歴は `job_history` のみを使う。
- **監査の対象**。端末の追加は A/B の両方が有効になった時点、nsec の取り込みは import が有効化された時点、移管は
  確定した時点を記録する。端末の即時失効は `local.db` の端末墓標の初回確定時刻、期限付きの失効は取り消されずに
  到来した有効期限を使う。同じ端末の組ごとの墓標や期限処理の再試行で端末失効を増やさない。移管に伴う旧 A の組の
  墓標は移管の一部であり、端末全体の失効と混同しない。保留や取消から完了を作らない。
- **識別子と時刻**。認証付き `GET /v1/security-changes/after/{cursor}` は、現役端末の所属アカウントの監査フィードを返す。
  4.1 の要求署名を検証し、writer 上で端末状態と副 DB の墓標を確認する。未登録端末は `unauthorized`、
  登録中・失効猶予中・失効済みの端末は `forbidden`。復元確認前は `unavailable`。
  応答は `entries`、`end_cursor`、対応する連番 `end_seq`、取得可能な事実があれば最古の連番 `oldest_available_seq` を持つ
  （`Cache-Control: private, no-store`）。`entries` の `kind: "fact"` は `seq`、`source_id`、`event_kind`、
  Unix 秒の `occurred_at`、行為者の端末鍵 `actor`（システムなら必須フィールドに `null`）、公開鍵 `target` を持つ。
  `event_kind` は `device_added`、`device_revoked`、`key_imported`、`transfer_in`、`transfer_out`。
  `target` は端末追加・失効なら端末鍵、取り込み・移管なら A の公開鍵。鍵とダイジェストは小文字 64 桁の 16 進。
  要求本文、アプリ名、秘密、push 購読、内部 outbox の `operation` と元の操作識別子は応答に含めない。
  操作の識別子は端末追加・失効なら端末鍵、取り込みなら確定した enrollment ID、移管なら transfer ID と入出の別。
  `sourceId = SHA-256(JCS(["rime/security-event/v1", accountId, eventKind, operationIdentity]))`。連番や記録時刻を
  識別子に含めない。フィードには照合用のダイジェストだけを `source_id` として返す。同じ確定事実の再試行や復元では
  同じ ID と効力発生時刻を返す。移管の両側の記録は両者がすでに知る公開情報に限り、他方の account ID や端末鍵を
  返さない。既存のサーバ状態に由来する事実として表示し、E2EE
  レコードを書いた端末の署名による認証とは区別する。
- **確定と復元**。監査フィードは `local.db` に置き、アカウントごとの発行済み連番の上限を単調に持つ。
  即時失効は端末墓標と同じ副 DB の取引で時刻・主体・監査の事実を確定する。主 DB の失効を再適用しても同じ事実。
  猶予の期限切れは、取消されていない期限を writer 上で照合し、墓標が確定したら期限時刻で記録する。
  登録・取り込み・移管は、主 DB の取引より前に副 DB の intent へ識別子・時刻・事実の内容と連番を確保する。
  主 DB の確定時刻は、同じ writer の試行で予約して主 DB の更新に採用した時刻を使う。
  移管入／出の intent は一組で確保し、主 DB では所有の移動と双方の `applied_ops` 証拠を同じ取引で保存する。
  主 DB と照合したあとに、ratchet の更新、フィードの公開可能化、intent の完了を副 DB の同じ取引で行う。
  既に照合済みの事実は古い主 DB を戻しても副 DB に残る。照合前に止まった場合は `applied_ops` と対応する
  intent を使い、元の ID・連番・時刻で復元する。移管の証拠を失った場合は既存規則で両側の所有を凍結し、
  成功とは記録しない。ロールバックが確実なら連番を使用済みのまま空け、確定かどうか照合不能ならその範囲を
  欠落として公開する。欠落した事実を保持期間内に証明できた場合は、同じ sourceId と効力発生時刻で
  新しい連番に載せる。
- **欠落と保持**。`kind: "gap"` は両端を含む連番 `from_seq` と `through_seq`、理由 `reason` を持つ。
  理由は保持期限に達した確定事実の `retention` と、復元で効力を証明できなかった `unresolved_restore`。
  発生時刻から 30 日で本文を読めなくする。照合に使う欠落の種別・行為者・対象は最大 30 日保持し、照合済みまたは
  保持期限到来で消す。欠落の応答には種別・対象・行為者・時刻・識別子を入れない。連続した同じ理由の欠落は
  ページ内で一つの範囲にまとめる。確実に中止した番号は表示せず、欠落範囲にも含めず、終端カーソルで読み飛ばす。
- **カーソルと同期**。初回はパスの `0` から始める。以後は応答の `end_cursor` を排他的な開始位置として使う。
  端末はカーソルを不透明な値として扱う。サーバは連番とアカウントを副 DB に保持する専用鍵で HMAC-SHA-256
  認証し、連番とタグを小文字 80 桁の 16 進で返す。未発行の値への改変、不正な形、他アカウントのトークン、
  照合済みの上限より先の位置は `bad_request`。同じアカウントの発行済みの古い位置や `0` への巻き戻しは再読として許し、
  サーバには端末ごとの読み取り位置を保存しない。端末の取り込み位置の整合性は暗号化ログで管理する。
  発行済み連番の上限は主 DB 復元でも巻き戻さず、番号を再使用しない。連番の JSON 数値は安全整数。`end_seq` は最初の位置で 0、発行済み番号は正。
  1 ページは最大 100 件、照合済みの連番を一度に最大 1024 個たどり、事実と欠落を昇順で返す。
  `end_cursor` は走査済みの最後の位置を指し、照合中の番号または次のページの項目を越えない。
  空ページでも中止番号を読み飛ばすと進む。進める位置がなければ同じカーソルを返す（初回の `0` には認証付きの
  同位置を返す）。取り込みは件数に関係なく、`end_seq` が直前の位置と一致するまで続ける。副 DB の照合不能・喪失は
  新しいフィードを採番せず、既存の復元保護に従う。
  現役端末が読み、最新 head への条件付き追記で `security_event` を一件ずつ取り込む。競合時は sourceId と
  連番を除く正規化した事実を照合し、同じ事実は再掲しない。保持期間を過ぎた事実を再発行せず、保持中の事実の
  照合用 sourceId は表示用要約が容量で省かれても checkpoint に保持する。事実の衝突で内容が違えば取り込みを止める。履歴に確定済み欠落を
  表示するため `security_gap` を追記する。各ページをすべて照合・追記した後だけ、暗号化した `security_cursor` を
  追記して取り込み位置を進める。順序とタグに使う `throughCursor` は `end_seq` から得る。再取得に使う `end_cursor` も
  連番と一緒に暗号化ログと checkpoint に保持して復元する。トークンの保存形式と世代交代の実装は I3b で扱う。
  表示では重なる欠落範囲をまとめる。途中停止は同じページを再読し、全端末が停止中なら次の起動で再開する。
  世代交代が必要なら新世代から書く。
  失効した端末には取得も配信も許可しない。
- **通知**。新しい事実の取り込みは `suppress_push: false`。 `devices_changed` と sync を起動の合図にし、出来事の
  内容の根拠には使わない。受信 SW は 5.3 の詳細設定に従い、一般通知を検証済みの新着の種類だけに差し替える。
  タップで履歴を開く。一般通知は push ごとに表示する。既読の新着、checkpoint での初回取り込み、履歴の再生、
  カーソルだけの更新で詳細通知を増やさない。権限変更の通知にも同じ規則を使う。
- **チェックポイント v4** は既存の保留・照合済み履歴を引き継ぎ、許可と元位置、d の所有先と仮予約、
  現役接続の識別、未確定の切断操作と対象、未期限の自動署名予約、最後に使った日時、監査の取り込み位置、欠落の範囲と
  照合済みの要約を持つ。
  署名履歴は 4.4.5.1 の直近 24 時間、セキュリティ要約は直近 30 日を、新規・復旧端末にも届ける対象とする。
  容量が足りなければ古い署名履歴、次いで古いセキュリティ要約を落とし、各一覧の最古の日時と不足期間を表示する。
  権限、未解決の候補、重複防止、最新利用日時、取り込み位置は優先して保持。既に照合した端末の履歴はその端末に残し、
  旧世代鍵で読める範囲は追加で取り込める。

#### 5.8.1 権限ログの追随が止まったとき

最新 head（連番とハッシュ）まで追随し、その位置の権限状態を検証できた場合にだけ、新しい判断や署名に使う。
次の理由で追随できない間は、最後に保存した状態を参照用に保つ。SW は新たな署名・応答の確定に進まず、担当中のジョブの
リースを返すか期限で閉じる。画面からの承認・権限変更や世代公開も止める。既存の確定済み応答は 4.4.4.1 と 4.4.5.2 に従う。
保存済みの承認操作を再開するときも、セッションに新たな副作用を起こす HTTP の前に同じ停止条件を適用する（5.6）。

**キットと受取端末の B の照合。** キットの入口では、開いた端末鍵と、認証済みの一覧にある同じアカウント・キット
の世代・有効な署名用の組を照合する。署名持ち分をその組と一覧の `signer_key` で開き、組 ID と持ち分の検証点の一致を
確かめて B を得る（`apps/web/src/lib/account/kit.ts` の `recoverySource` と `openKitShare`）。
最初のログ照会と引継ぎ生成の両方でこの B を reader に渡し、読める各記録とチェックポイントの B を適用前に照合する。
後で確定・取消となる仮記録も、読める時点で照合する。封を持たない旧世代は 4.4.5 の公開部分の検証に従う。
受取端末は再共有で確かめた B と、引継ぎの仮記録および v4 の確定済み接続など B 付き状態を照合する。相違があれば
引継ぎを適用せず、保存の受領とキットの自己失効に進まない。

| 停止条件                                                                                                            | 診断と再開条件                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 既知の平文形式の検証に失敗。真正な署名が付いていても v3 `approve_session.signerKey` が検証済み B と異なる場合を含む | `verification`。B の照合は通常の記録、チェックポイント内の仮記録、キャッシュの未解決仮記録、復旧の引継ぎに適用する。正しい端末情報で同じ head を検証し直せた場合に再開する。同じ不一致が再現する場合は停止を維持する。 |
| 未知の平文の型・版、読み手の上限を超える記録・チェックポイント                                                      | `update_required`。WebApp・SW・キットを対応版に更新し、同じ位置から再読する。対応版でも、チェックポイントに入る仮記録がその形式の上限を超える場合は停止する。                                                          |
| 読める形式でも、観測済みの平文・状態・カプセルが現在の API 版で書ける上限を超える                                   | `update_required`。読み取り互換を維持し、対応するサーバと書き手が揃うまで追記・候補の再利用や公開・キットからの引継ぎの出力や受領を止める。                                                                            |
| 未知の公開項目の型、鎖・署名・作者・暗号文・タグ・復号・チェックポイントの断片や封・広告された head の照合に失敗    | `verification`。正しい部品で同じ鎖を再検証し、最新 head に到達できた場合に再開する。最新世代に自分の封がなく状態を読めない場合も、その状態では再開できない（`no_epoch_keys`）。                                        |
| 通信・保存の一時エラー、世代交代待ち、失効                                                                          | 一時エラーは接続と保存が回復した後に再試行する。世代交代待ちは最新ログを検証できた現役端末による通常の公開を待つ。失効は 3.3 の認証済み状態で確定し、対象端末は再開しない。                                            |

**決定と利用者の手順**

通信・保存の一時エラーは通常の検証を再試行する。ほかの端末に追加された端末で、自分の封がまだ無いだけのとき（`no_epoch_keys`）は、
画面は異常と言わず、許可が届くのを待っていると示して自分で確かめ直す。キットで復旧したブラウザは自分で公開するので、同じ理由でも
警告する。異常が続く場合は画面で状態と再試行を示し、その後の操作は利用者が選ぶ。
同じ履歴を最新 head まで検証できたときだけ通常の処理を再開する。検証できない位置を飛ばす自動修復は行わない。
最新の配布規則でも検証できず、公開の鎖・署名・書込み資格を照合できる場合は、通常の追随を止めたまま
[I6 の復旧手順](i6-log-repair.md) を使える。

1. 画面には何が起きたかと次にできる操作を平易に示す。版や型が不明な場合の例は「アプリの許可を確認できなかったため、
   署名と設定の変更を止めています。アプリを更新して、もう一度お試しください。」保存済み一覧を出す場合は最終更新日時と
   停止を示す。再試行は保存済み head から通常の検証を通す。以前に検証した位置より古い応答しか得られない間は、
   最新の状態を確認できないと表示し、保存済み状態を維持する。
2. 配布版に更新し、同じアカウントの別の現役端末でも最新状態を照会する。別端末でも同じ連番・ハッシュで止まる場合は
   アカウントに共通の問題として扱う。別端末またはキットが、停止した端末の検証済み head（連番とハッシュ）を同じ鎖に含み、
   その位置以上の最新 head と権限状態を検証したことを確かめる。照合できない間は「最新の状態を確認できていません」と案内する。
   問題が一台に限られる場合は、その端末を保持したまま、検証できる現役端末から別の端末を 4.5 で追加できる。
   新端末でも通常の検証を通し、最新状態を確認してから旧端末をどうするか利用者が選ぶ。
3. 現役端末を使えないときは、有効なキットで 4.7 の復旧を試す。キットが最新ログを検証でき、受取端末が再共有で
   検証した B・引継ぎの head・委任・権限状態を照合して保存できたときだけ完了する。照合できない場合は受領を返さず、
   キットを自己失効させない。キットにも同じ異常がある場合は停止を維持する。
4. 更新と再試行で同じ位置に止まる、または使える端末・キットで確認できない場合は、利用者がサポートに連絡する。
   共有する診断は、サーバ origin・アカウント ID・発生時刻・アプリ／SW／キットと API の版・固定の理由コード・
   最後に保存した検証済み head・署名と鎖を検証できた失敗位置の公開ヘッダの連番とハッシュに限る。位置を検証できない場合は
   失敗位置を省く。権限の平文、復号のエラー詳細、鍵や持ち分、
   キットのファイル、bunker URI や secret は画面の診断出力・通知・サポートの資料に含めない。

**保存と運用**

- 追随は検証途中の状態を作業用に持ち、最新 head と照合し終えた状態だけを 3.2 の書き込み口で保存する。
  並行する SW・画面・復旧では現行の端末と版、失効墓標、元の head を比較する。失敗した記録を飛ばす・読み取り位置を
  強制的に進める・古い状態からチェックポイントを公開する・ブラウザの保存を消す、という操作は復旧に使わない。
  確定済みの接続・取り消し・使用済み secret・処理済み要求とログの証拠を保つ。
- 運用者は症状と版を確認し、公開ヘッダと暗号文の照合、配布の修正、受付・署名・追記の停止を行える。
  サーバは平文を読めず、真正な署名が付いていてもログ内の B や権限の正しさを判定できない。
  `restore sync` が照合できるのは公開部分と索引まで。同じ真正な暗号文に不正な平文が入っている場合は復元しても残る。
- **公開部分は正当で、最新の読み手が止まる場合（F9）。** 正規の書込み資格の端末鍵で確定した記録で、通常の追随が全端末とキットで
  止まりうる。t77 の停止条件を保ち、I6 shared の既定化前に別項目の [復旧手順](i6-log-repair.md) を入れる。最初に止まった X から
  最新 head H までの署名済み公開鎖の規則が現行まで同じ互換系列なら、ヘッダの作者・範囲内の grant の署名者と、そこから範囲内で
  追加された端末・キットを照合して失効する。受理を狭めた更新をまたぐ場合や証拠が足りない場合は停止を保つ。キットとブラウザが元の鎖を
  保持し、読めた制限を取り込み、許可を閉じ、同じ B で次の世代を公開する。運営者だけで削除や書換え、古いバックアップへの巻き戻しは
  できない。復旧の回でも 4.6 の通常の予約は元の期限に効き、公開候補は期限の墓標を先に適用して照合する。対象として照合されたキットに
  限り、復旧の回で即時失効する案をオーナー承認に出す。

**後続の API 3 の復元中の受付。** 配送・保存の破損がある場合は、運用者が次の順で復元する。

1. 本番受付を閉じ、ストアを停止して、復元で巻き戻らない副 DB に対象ストア・復元の回に束縛した閉鎖を記録する。
   4.4.5 に従い、同じストアの確定済み head を含む履歴を戻す。運用者が停止中に `restore confirm` と、ログが隔離された
   場合は `restore sync ACCOUNT` を実行する。版 3 の最低版、ratchet・intent・失効と nonce 消費は保つ。
2. 復元した `account_keys` の B を、復元対象の主 DB と独立した `(store_id, account_id, B)` の確定記録と照合する。
   副 DB にこの記録を保持する。既存アカウントは切替前の正常なストアで確定した B を照合して記録し、新規アカウントは
   初回の B の有効化の intent と確定で記録する。復元中に欠けた証拠を復元した行から補わない。行の欠落、別 B、
   証拠の欠落や未照合 intent があれば、対象を閉じたままにする。
3. 公開履歴と B を照合できたアカウントについて、運用者が検証用の読み取りを開く。公開 API は従来どおり。検証する
   現役端末または有効なキットに、通常の署名認証と対象の照合を通した `GET /v1/devices` とログ・断片・封の読み取りだけを
   許す。新規要求の受付（Relay を含む）、ジョブの取得・署名・応答公開、権限とセッションの更新、世代公開、アカウント・鍵
   の登録と有効化は閉じたままにする。バックグラウンドの処理からもこれらの副作用を起こさない。
4. 検証端末は、検証済み B で通常の catch-up を行い、復元した確定済み head と権限状態を検証して運用者に確認結果を返す。
   運用者は同じストア・アカウント・復元の回・head の結果を確認してから、そのアカウントの本番受付を開く。再起動や確認の中断では閉鎖を
   保ち、条件を照合し直す。再開後に世代交代が必要なら、通常の条件を満たす端末が新世代を公開する（4.4.5）。

既存の復元コマンドはセーフモードとログ隔離をそれぞれ扱い、I6 shared はそれらを使う。検証用の読み取りと本番受付の分離、
および B の照合を強制するサーバ側 PR は、後続の API 3 を有効化する前に入れる。I6 の F9 は、検証に失敗した X から H までの
範囲と復旧証明に限って既存のアカウント閉鎖を使う。

**I6 shared の端末側実装と切替試験**

- 有効化前の端末側 PR で、reader・writer の失敗を SW、設定画面、復旧の入口に伝え、平易な停止表示・診断・再試行を
  揃える。検証済み B を端末とキットの reader および復旧受取に渡す。
- 切替 PR では、正常な B のやり直し・キット復旧・失効で B が維持され、移管で両アカウントの B とログが混ざらないことを
  確認する。対応済みの v3/v4 の読取り試験では、署名と鎖が真正な誤 B を通常の追記・チェックポイント・キャッシュ・
  復旧の引継ぎから拒否する。キットが読める世代の誤 B の仮承認が現在の head までに確定した場合と取り消された場合を試し、
  キットが最初の照会でも引継ぎ生成でも
  誤 B を適用する前に止まることを確かめる。v4 の確定済み接続に別 B があれば、チェックポイントと引継ぎのどちらからも
  拒否し、受領・キットの自己失効まで進まないことを確かめる。
  未知の型と上限超過は個別に試し、読めるが書けない場合も世代の候補やカプセルを出力しないことを確認する。
- 仮承認をログに追記した直後の未送信の `stage: "http"` を保存し、後続のログに検証できない記録がある状態で
  設定画面を再起動する。サーバのセッション行と世代に新規適用がなく、確定・取消の追記もなく、元の操作が保持される
  ことを確かめる。I6 の結果喪失では既存の `op_id` と 5.1 の証拠を使い、分からない間は未確認とする。
- SW と画面を再起動して同じ失敗を再試行し、保存済みの head・権限・失効・消費が変わらず、署名・追記・公開・
  キットの受領と自己失効が進まないことを確認する。更新で読める場合と、正しいサーバ応答を復元できる場合は
  同じ鎖の最新 head に追いついて再開すること、診断に秘密が混ざらないことも確認する。改ざん、鎖の断絶、以前の head
  より古い応答、世代交代、記録の作者の後日の失効（4.4.5.2）を個別に試す。

**後続の API 3 のサーバ側実装と切替試験**

- 5.6 の期待 head・対象世代の適用条件と開始結果照会、および復元の段階別受付と B の確定記録を API 3 の有効化前に入れる。
  HTTP の成功応答が失われても元の結果を照会し、追随の回復後にログの確定だけを再開する。writer では head または対象世代が
  進んでいれば新規適用を拒否する。期待 head は署名の対象に含め、元の操作との冪等照合からは除く。
- 復元リハーサルでは B の行の欠落、別 B、元の B の証拠の欠落を別々に試し、本番受付と鍵登録が閉じたままか確認する。
  同じ B と確定済み履歴がそろった場合も、`restore confirm` と `restore sync` の後には検証用の読み取りだけを許し、
  新規受付・署名・権限更新・鍵登録を拒否する。読み取り中の再起動や別の回・head の結果では閉鎖を保ち、対象端末が
  同じ B と最新のログを検証し、運用者が照合した後だけ本番受付を開く。

#### 版 3 の共有承認と短時間許可の接続境界

- 受信ジョブを最初に確認に回す SW は、最新ログと claim により照合した接続を `sessionBinding` として
  `approval_pending` に固定する。通常の接続済み操作は
  `{ kind: "active", signerKey, client, sessionGeneration, activationId }`。
  新しく接続を始める `connect` は `{ kind: "begin", signerKey, client, baseGeneration }` で開始前の世代に固定する
  （行なしは 5.6 の claim の基準）。既存の接続があれば同じ基準世代の切断も L17 で検査する。
  どちらもアカウントの権限ログに属する。メンバー・権限ログの世代と接続の世代は独立して照合する。
- `approval_choice` は同じ束縛を持つ。ページが保存する入力にも待ち fence・表示 digest とともに束縛を含め、
  SW が元の pending と一致する場合だけ追記する。投影・採用・再 claim の前に最新ログとサーバ行を照合し、リースを
  取得した直後と restart・`authorize` の前に、そのリースの世代も元の束縛と照合する。共有判断を使う
  `decision.approvalSource` は元の束縛をコピーし、
  決定済みの場合も元の値に照合する。再 claim で得た新しい世代から元の束縛を補ったり書き換えたりしない。
  SW は完全な接続識別を確かめる。writer はリースの世代を現行世代と照合し、authorize と各副作用の確定点で再検査する
  （署名は T1 と T2）。新しい接続の承認では、開始前の世代を `begin` の確定条件に使う。
  署名・接続の成功に使う decision は接続の束縛が必須。接続に結び付けられない要求を拒否する記録には束縛を付けない。
- 古い pending が現行接続と一致しないときはフォームを閉じ、新しい接続へ choice を引き継がない。
  4.4.5.2 に従い、decision 確定前なら現ポリシーで拒否するか、現在の接続に束縛した新 fence で改めて確認する。
  既存の締め切りと一つの代表ジョブを維持する。decision 確定後の未履行の旧許可は `permission_changed` の暗号化
  エラーへ進む。その応答には現在のリースと最新 head・メンバーを使い、旧許可の正の効果は確定しない。
  同じ要求 ID の代表が既に終端なら 4.4.4.1 に従う。接続世代を証明できない v2 の pending・choice・decision は
  版 3 の新しいリースで補わず、同じ確定点の規則を適用する。
- **5 分の再送許可**。4.4.5.3 に加えて、`approval_once` は元の束縛と再利用先の
  `authorizedSession`（active と同じ形）を持ち、両方が承認時の接続を指す。`connect` は短時間許可の対象外で、
  新しい ID で届いた `connect` は 4.4.7 の現役の接続の確認に従う。
  新しい要求 ID の照合と各効果の確定前に、再利用先が現行の接続と完全一致することを要求する。
  `decision.onceSource` に元の束縛と再利用先を残し、再開・引き継ぎでも変えない。異なる接続や証拠のない旧許可は、
  decision 前なら短時間許可を使わず通常判断、確定後なら接続の変更として 4.4.5.2 の `permission_changed`。
  同じ接続で期限だけ過ぎた場合は従来の `approval_expired` を使う。
- **同じ ID の再公開**。4.4.4.1 の正常な応答の再公開では、元の成功に記録した接続を現行と照合する。
  通常操作は元の decision が示す接続、接続成功の応答は実際に確定した接続、短時間許可での再送の応答は
  `onceSource.authorizedSession` を使う。別の接続や照合不能なら、追随ジョブは成功を再公開せず閉じる。
  代表・選択済み応答を差し替えず別のエラーも作らない。既存 outbox の送信再試行と、保存済みの期限切れエラーの
  同一イベントの再公開は 4.4.4.1 の規則を維持する。checkpoint v4 は元の束縛と再利用先、必要な確定済み接続の
  識別を、保持中の pending・choice・decision・approval_once・応答の照合要約に引き継ぐ。

### 5.9 実装の順序と受け入れ試験

| 実装 PR の単位                   | 試験で固定すること                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 読み取り互換と E2EE の書き手     | v1/v2 と checkpoint 1〜3 を読み、v3/v4 の往復を確認。未知型・改ざんは拒否。失効後の世代交代で grant・取消順序・履歴・切断操作・自動署名枠・監査の位置を保持                                                                                                                                                                                                                                                                                     |
| テンプレート・種別の判断・通知   | 全行を 3 プリセット×旧範囲×明示許可で検査。62（複数 Relay、`ALL_RELAYS`、欠落は拒否）、1059・17375・7375・7376 は既存許可があっても自動にならず、24133 は拒否。perms の積集合・裸指定・不正・未知。AUTH の不正・重複・既定ポート・Relay/アプリ境界。HTTP の別ホスト・ポート・書込み・GET+payload・NIP-86。Blossom の 300/301 秒と delete。Zap の金額欠落・相手の表示、金額付きの許可後は同じアプリで自動。DM と self/other と暗号メソッドの境界 |
| d とスコープ許可・署名の連続検知 | 同じ d の二台・二アプリの競合、仮予約の失敗後の再開、競合の単発署名後の所有先、切断・取消と再接続、A の境界、署名イベントの ID。10 件と 11 件、60 秒の境界、複数 SW の競合、再送・世代交代・巻き戻り、上限のための確認から恒久許可なし。U19 の新 ID の厳密な同一操作は短時間許可、別操作が上限を超えると U3 へ                                                                                                                                  |
| サーバの受付制限                 | 同じ B/C の内蔵・外部・張り直しの合算、別 B/C の独立した枠、重複・応答・キュー満杯が非消費、メモリ上限、窓経過後の復帰。B/C の枠を使い切っても P5 のリプレイ記録と既知予約枠の容量を奪わない                                                                                                                                                                                                                                                    |
| 接続 UI・履歴・監査              | 同名の C を分け、HTML・bidi・改行・画像 URL で外部通信なし、通知に「未検証」を表示。既存の 1024/256 行、別アプリが残る切断と競合。失敗・再送・接続だけで利用日時を進めない。成功直後の停止から別端末が履歴を読める。端末・鍵の各成功／取消、監査の同時取り込み、失効端末の拒否、全端末停止からの再開、push の重複と秘密情報非掲載                                                                                                               |
| API 3 の段階の有効化             | 読み取り互換・一部実装だけの配備では版 2 のまま。全リリースの組み合わせで旧 SW・旧キットの API が拒否される。v2 の 62・1059 の許可／選択から毎回確認へ進み、既に追記した旧判断でも未履行の副作用を進めない。最低版の副 DB 記録直後の停止、版 3 稼働後の旧主 DB 復元で版 1/2 モードと旧バイナリの起動を拒否                                                                                                                                      |
| QR の入力                        | 前提は #46 の方式（jsQR 1.4.0）の共通カメラ部品の実装。有効 QR、別用途 QR、カメラ拒否、画面離脱、二重検出、貼り付けの同一プレビュー、承認前は outbound なし。実機 PWA の `nostrconnect://` QR と Nostr クライアントへの `bunker://` 貼り付け                                                                                                                                                                                                    |

- **接続の競合**。A の古いフォームと、B の再接続確定の順序を入れ替える。サーバが新世代に進んだがログ未確定の間と、
  停止後に B の仮記録を確定する場合も試す。追記直後に A を停止して同じ op_id を A と別端末から再送する。
  元世代だけが停止し、新世代が適用された場合は接続中へ収束すること。先に HTTP で切断が勝てば B の古い開始が
  失敗すること。行の整理後の再接続、古い主 DB への復元、Relay 変更、遅れた client logout、block との競合も試す。
- **共有承認と接続の変更**。G で待ちを作り、choice 前／共有 choice 後／decision 後／署名 T1 後の各点で、別端末が
  切断し同じ C を再接続する場合と、known→known で再承認する場合を試す。新世代のリースを再取得しても旧 choice で
  成功しないこと。決定前の新 fence では新しい入力が必要で、決定後は `permission_changed`、T1 後に旧署名が
  確定しないこと。表示時と異なる束縛の入力、SW 停止・別端末での再開、checkpoint v4 からの再開も試す。
  接続を始める `connect` の待ちで別の接続が先に確定する場合と、版 2 の束縛を証明できない待ち・判断から
  新リースだけで成功しないことも試す。
- **5 分の再送と再公開**。G の元の成功に対し、期限内の同内容・新 ID が G で短時間許可になることと、切断・再接続後
  または設定からの再承認後は通常判断に戻ることを確認する。短時間許可の decision 確定後・副作用前に世代が変われば
  `permission_changed`。
  同 ID の追随で旧接続の成功を再公開せず、新しい応答も作らないことと、既存 outbox・期限切れイベントの扱いを確認する。
- **現役の接続の確認**。新しい ID の `connect` が 4.4.7 の条件でのみ自動応答され、接続の世代を変更しないことを確認する。
- **移行後の旧 known 行**。版 2 の旧行を引き継ぎ、接続の証明がないアプリの切断を選ぶ。再承認や権限追加を一度も
  行わずその行だけ `logged_out` になること。追記直後に停止し別端末が同じ `op_id` で引き継げること。
  旧行の確定記録が遅れて揃っても G は復活しないこと、別端末が新しい接続を先に確定した場合や復元後には古い切断が
  新世代に効かないことを確認する。
- **監査の復元**。端末墓標を副 DB に書いた直後・主 DB の失効未反映で停止する。即時失効の時刻を保存し、一回だけ
  表示すること。猶予の期限後に処理を再開しても期限時刻を使うこと。移管の commit 前後で停止し、両側の事実が
  同じ元時刻・ID で一回だけ載るか、証拠喪失時は欠落が表示されること。フィードを取り込んだあとに古い主 DB を
  復元し、新規変更に前回より大きな連番を発行すること。保持切れ、同じページの再読と世代交代でもカーソルが進み、
  事実の再掲がないこと。
- **NIP-98 通知（L26）**。詳細オンで `https://api.example/a` と `https://api.example/b` がそれぞれ method と
  別のパスで表示されること。`https://api.example/a?token=secret` は `https://api.example/a?…` になり、キー名、
  値、フラグメントを含まないこと。64 文字以内のパスはそのまま、長いパスは中間を省いて 64 文字。詳細オフでは
  URL・method とも含まない一般通知。アプリ内では元の URL を表示する。

- **実装の状況（I1・I1c）**。共通 Relay 受付で B/C の枠を適用する。監査は副 DB に事実、発行済みの連番、
  未照合と保持切れの位置を保存し、現役端末向けの認証付きフィードで配信する。端末の取り込みは I3b、v3 平文の有効化は API 3 の段階。
- **実装の状況（I2b、L44）**。共有承認の版 2 は `minimal`・`basic`・`broad` を選べる。接続時に申告と
  テンプレートの積集合を保存し、kind と暗号の判断、署名先や金額の確認、HTTP と Zap の詳細通知に使う。
  AUTH・HTTP・Zap・非空の d の恒久許可と d の所有先は版 3 のレコードとチェックポイントで扱い、版 2 では今回だけ確認できる。
  版 2 の自動署名枠は IndexedDB に端末ごとに記録する。同じ C・kind について直近 60 秒に最大 10 件で、二台で処理すると
  最大 20 件になり得る。この上限は端末の保存先だけが守る。一台でも、保存先のプロセスが二つに分かれて取引の排他が崩れれば、
  同じく最大 20 件になり得る（サーバはこの上限を知らない）。上限で確認へ移った署名では恒久許可を付与できない。
  新しく A の署名を作る直前にも同じジョブの枠を確認し、引き継いだ端末ではその端末の枠を使う。
  確定済みの自動判断で枠が埋まっているときは、署名せず依頼元が送り直せるエラーを返す。
  枠に記録できなかったとき（ブラウザが書き込みを中止した、端末やジョブがもう自分のものでない、時刻が分からない）は、上限とは
  扱わない。署名も、許可の求めも、エラーの返答もせずに要求を手放し、次の push（15 秒ごと、要求の寿命の 120 秒まで）で
  やり直す。記録できないまま寿命が尽きれば、ふつうの期限切れになる。
  Rime を終了している iPhone では push ごとに別の SW が並んで動き、時計が互いに最大 1〜2 秒ずれる。枠の時刻は戻さない。
  要求は、自分の時刻の 60 秒前から後にある、ほかのジョブの記録をすべて（先の時刻のものも）数える。10 件より少なければ、
  要求の時刻と枠に最後に記録した時刻の遅い方で記録する。同じジョブの前の記録は、この記録に置き換える。署名の直前の確認でも
  同じなので、署名はその確認から 60 秒数えられる。前に記録のあるジョブも、ほかのジョブが 10 件あれば上限になる。
  記録は 75 秒残し、いつから後の記録がそろっているかを `since` に書く。要求の時刻の 60 秒前が `since` より前なら、空きが
  分からないので上限として扱う。枠の時刻が要求より 15 秒を超えて先にあるとき（どこかの時計が狂っている）がこれにあたり、
  時刻が追いつくまで確認へ移る。`since` のない枠は、記録を 60 秒しか残さない前の版が書いたもので、最後の時刻の
  60 秒前からそろっているとみなす。時計が進んだ SW は、自分の時刻で空いて見える枠を使えるが、それでほかの SW の枠は空かない。
  NIP-98 と Blossom は補正時刻が取れるまで判断を保留し、署名前に期限を照合する。期限切れの結果は確認ページで再依頼を案内する。
  全端末で共有する `decision.autoSign` の予約と head の比較、スコープの有効化、d の所有先の確定は API 3 の段階で稼働する。

## 6. サーバ内部の境目（内蔵 Relay・外部 Relay と NIP-46 ジョブ経路）

`crates/rime-server/src/ports.rs` に置いた:

- `RelayHub`（内蔵 Relay と外部 Relay のプールの両方を後ろに持つ。U6 が実装）
  - `watch(Watch { signer_key, external_relays, since }) -> (WatchId, 準備の結果)`（追加）/ `unwatch(WatchId)` /
    `unwatch_key(signer_key)`。`signer_key` は `nostr::PublicKey`。ハブは監視中の B を内蔵 Relay の `SignerKeys` の
    スナップショットに反映する。
  - `publish(Arc<nostr::Event>, targets) -> oneshot::Receiver<Vec<PublishOutcome>>`
- `Inbox`（`mpsc::Receiver<RelayRequest>`、有界）: **内蔵 Relay（PR #3）の要求キューそのもの**。`ports::inbox(n)` の
  送り側を `router_with_relay(config, signers, Some(sender))` に渡す（試験 `the_inbox_is_the_relay_request_queue`）。
  `RelayRequest` は `relay::Inbox::enqueue` が検査を通した要求（kind 24133・`id` と署名の検証、監視中の B 宛て、リプレイの
  窓と記録、送り主・送信元ごとと全体の上限）で、`signer`（B、`nostr::PublicKey`）と `event`（`Arc<nostr::Event>`）を持つ。
  処理し終えたら drop する（送り主の枠を持っている）。Relay 側の型は `nostr` crate のもの（`Event`、`PublicKey`）で、
  `rime_api` の型は HTTP の境目だけで使う。
- **キューは一本（重要 11）**: 内蔵 Relay は検査とキューへの `try_send` を一つの手順で行い、その結果をその `EVENT` の
  NIP-01 `OK` にする（入った → `OK true`、満杯 → `OK false "rate-limited: signer request queue is full"`、ほかの拒否も
  `OK false`）。`OK true` の後ろに別のキューを挟まない。外部 Relay（U6）は同じ送り側に、同じ検査（リプレイの記録と
  上限）を通して入れ、満杯なら捨てて数える（返す `OK` がない）。`RelayRequest` はまだ届いた Relay を持たないので、U6 が
  外部 Relay のプールと一緒に `RelayRef` を足す（それまではすべて `BuiltIn`）。
- `KnownClients`（U5 が実装、U6 が使う）: `is_known(signer, client)`。B と接続済みのセッションを持つクライアントかを、
  `SignerKeys` と同じく同期のスナップショットで答える。更新の契機は端末の通知だけ（`SessionUpdate.begin`・`end`、
  `POST /v1/sessions`・`/end`、4.4.7）。内蔵 Relay の既知クライアント用の予約枠（Issue #6、8 章の U6 の
  受け入れ条件）に使う。
- `PushSender`（U4 が実装）: `send(PushTarget, PushMessage) -> oneshot::Receiver<PushOutcome>`。宛先は
  `PushTarget::Device`（その時点の購読を引く）か `PushTarget::Snapshot`（失効のトランザクションが、端末を無効にする前に
  購読とその版を送信待ちの行に控えたもの。失効した端末への最後の通知に使う）。`Gone` は送った購読の版を持つ（4.3）。
- `RelayHub::watch` は watch を**追加**し（`WatchId` と `oneshot::Receiver<Vec<WatchOutcome>>`）、その watch の各 Relay で
  購読ができた（`EOSE`）か諦めたかを知らせる。`unwatch(WatchId)` はその watch だけを外し、ほかの watch が使う Relay は
  残す。`unwatch_key` はその B の全部を外す（4.4.6）。
- どれも同期のメソッドが channel を返す形で、`Arc<dyn …>` で持てる（future の box が要らない）。

```mermaid
sequenceDiagram
  participant WS as 内蔵 Relay（/relay の WebSocket）
  participant EX as 外部 Relay プール
  participant HUB as RelayHub
  participant J as NIP-46 ジョブ経路（U5）
  participant API as HTTP API（U3）
  participant PS as PushSender（U4）
  Note over J: 起動時・アカウント追加時に B ごとに watch
  J->>HUB: watch(B, external_relays, since)
  HUB->>EX: REQ（kind 24133、p タグ = B、since）
  WS->>HUB: EVENT（クライアントが内蔵 Relay に出した）
  Note over WS,HUB: 検査と InboxSender.try_send の結果で OK を返す
  EX->>HUB: EVENT
  HUB->>J: RelayRequest（検証・リプレイ排除・上限の検査済み）
  J->>J: ジョブを保存
  J->>PS: send(端末, PushMessage::Job)
  API->>J: claim / steps / complete（保存層経由）
  J->>HUB: publish(応答, [BuiltIn, External…])（未送信記録から）
  HUB->>WS: 購読者へ配る（routes と共有した配信ハンドル）
  HUB->>EX: EVENT
```

- 内蔵 Relay は kind 24133 だけを受け付け、NIP-42 AUTH なしでライブ配信する（PR #3、`docs/relay.md`）。クライアントは
  要求を送る前に応答を購読するので足りる。`relay_url` は `ServerInfo` に出し、bunker URI の既定の Relay にする。
- 外部 Relay にもつなぐ: bunker URI に外部 Relay を含めた場合や、`switch_relays` で端末が一覧を返した場合。一覧は端末が
  決めて（`SessionUpdate`）、ジョブ経路が `watch` に反映する。既定の外部 Relay は空。接続を繰り返し
  失敗した場合は、外部接続プールが上限 5 分の指数バックオフとジッタで再試行する（`docs/relay.md`）。
- 内蔵 Relay・外部 Relay どちらから来たかで処理は変えない（応答の宛先の既定にだけ使う）。
- PR #3（内蔵 Relay、main にマージ済み）との関係: `ports.rs` は #3 の型に合わせた（`Inbox` = #3 の `RelayRequest` の
  キュー、`SignerKeys` と `RelayRequest` を再公開、イベントと鍵は `nostr` の型）。U6 は `RelayHub` の実装の中で、
  - `watch`/`unwatch` を共有の可変な `SignerKeys` のスナップショットに反映し、
  - キューは今のまま一本（`ports::inbox` の送り側を `router_with_relay` に渡す。変換のための二段目のキューを作らない）、
  - `publish` の `BuiltIn` を、#3 の `routes` と**共有した内部の配信ハンドル**（今の `Connections::forward`）につなぐ（今の
    `routes` は配信器を外に返さないので、返すように変える）、
  - 外部 Relay のプールを足す（同じ検査を通し、`RelayRequest` に届いた Relay を足す）。リプレイの記録・全体の受付の
    上限・処理中の枠は `relay::Inbox` の**一つのインスタンス**が持つので、外部のプールは同じ送り側から別の `Inbox` を作らず、
    内蔵 Relay と**同じ受付の状態を呼び出す**（今はそのインスタンスが内蔵 Relay の中で作られるので、外から渡せるように
    する）。試験: 内蔵と外部の両方から届いた同じイベントが、ジョブの側に一件だけ渡ること。
    結合試験: Inbox が満杯のときクライアントが `OK false` を受けること、公開した応答を内蔵 Relay の購読者が受けること。
    NIP-46 のジョブ経路（U5）は `ports.rs` の型だけを見る。

## 7. 登録の有効・無効（`REGISTRATION`）

- `REGISTRATION=invite|open|closed`（`crates/rime-server/src/config.rs` の `registration`、未設定は `invite`。
  大文字や空白を含む値はエラー）。`ServerInfo.registration` で端末に知らせる。
- `config::admits(mode, invite_ok)` が `POST /v1/accounts` の可否を決める。招待コードの消費はアカウント作成と同じ
  トランザクション（U3）。招待コードの発行は管理者用のコマンド（`rime-server invite create`、U3）で、WebApp には出さない。
  `CreateAccountRequest` の `Debug` は招待コードを伏せる。
- 既存アカウントへの端末の追加・復旧はこの設定の対象外（`closed` でも使える）。
- **実装の状況**（PR #17）: `main.rs` が `REGISTRATION` を読み、不正な値や読めない値では起動しない。`invite` の招待コードは
  アカウント作成と同じトランザクションで一回だけ消費し、`rime-server invite create` は 24 時間有効な単回使用コードを返す。
  `open` では 60 秒ごとにプロセス全体で 60 件、TCP 接続元 IP ごとに 5 件まで（D7）。`closed` でも既存アカウントへの端末の
  追加・復旧は使える。

## 8. 作業単位（誰がどのファイルを触るか）

| 単位 | 内容                                                                                                                                                                                                                                            | 触るファイル・モジュール                                                                                          | 依存                        |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------- |
| U0   | 境目（この PR）。型を変えるときは Rust・TS・フィクスチャ（正例・負例）を一つの PR で                                                                                                                                                            | `docs/architecture.md`、`crates/rime-api/**`、`packages/api-types/**`、`crates/rime-server/src/{ports,config}.rs` | —                           |
| U1   | rime-core の暗号と通信形式だけ（2.4 の a〜h。A の ID 署名の入口、権限ログの暗号、移管の証明を含む）                                                                                                                                             | `crates/rime-core/src/**`（`nip46.rs` を除く。新規 `wire.rs`・`channel.rs`・`device_key.rs`・`persist.rs`）       | —                           |
| U2   | rime-wasm の束縛（2.3、`PairingSession` を含む）                                                                                                                                                                                                | `crates/rime-wasm/**`                                                                                             | U1                          |
| U3   | サーバの API・認証（4.1）・保存層の表と条件付き更新の部品・登録の状態機械・失効・招待コード・KMS・バックアップの方針、権限ログの保存と追記の条件、A の一意制約と移管                                                                            | `crates/rime-server/src/{api,auth,store}/**`、`main.rs`、`lib.rs` の router                                       | U1、U0                      |
| U4   | Web Push（VAPID、RFC 8291、`PushSender` の実装、購読の版つき保存）と端末側の購読                                                                                                                                                                | `crates/rime-server/src/push/**`、`apps/web/src/lib/push/**`                                                      | U0、U3 の保存層             |
| U5   | NIP-46 の**単独の持ち主**: `rime_core::nip46`（要求の解釈・応答の組み立て）、サーバのジョブ経路（claim・steps・complete の状態機械、再配信の永続タイマー、未送信記録の公開器）、端末の 10 メソッドと重複排除、`KnownClients` のスナップショット | `crates/rime-core/src/nip46.rs`、`crates/rime-server/src/nip46/**`、`apps/web/src/lib/signer/**`                  | U1、U2、U3、U4、U6 の trait |
| U6   | 内蔵 Relay（NIP-01 の WebSocket、kind 24133 のみ）と外部 Relay のプール = `RelayHub` の実装（6 章のキューの一本化、Issue #6 の受付の公平さ（下の受け入れ条件）を含む）                                                                          | `crates/rime-server/src/relay/**`                                                                                 | U0（ports.rs）              |
| U7   | WebApp の画面（登録、取り込み、端末一覧・追加・失効と取り消し、権限の設定、確認ページ、クライアントの一覧（`GET /v1/sessions`）と block の解除）                                                                                                | `apps/web/src/routes/**`、`apps/web/src/lib/ui/**`                                                                | U2、U3 の API               |
| U8   | Service Worker（push → 通知 → 自動署名）と権限判断、権限ログの端末側（取り寄せ・検証・平文の保存・判断の追記、4.4.5。U5 と分担）                                                                                                                | `apps/web/src/service-worker/**`、`apps/web/src/lib/policy/**`                                                    | U5 の `signer`              |
| U9   | 端末の保存（IndexedDB の `JsShareStore`、端末鍵、`op_id`、compare-and-delete、`persist()`、失効通知による削除）                                                                                                                                 | `apps/web/src/lib/storage/**`                                                                                     | U2                          |
| U10  | 復旧キットのページ（別オリジン）                                                                                                                                                                                                                | `apps/kit/**`（新規）                                                                                             | U2、U9                      |

- `crates/rime-server/src/lib.rs` は U3・U4・U5・U6 が `mod` 行を足すので衝突しやすい。各自 1 行の追加に留める。
- 保存層の表（ジョブ、リース、nonce、未送信記録、操作 ID、nonce 表）は U3 が定義し、ジョブの状態遷移の論理は U5 が書く。
  nonce 表をバックアップから外すのは U3。
- `ports.rs` の trait を変えたいときは U0 の範囲として、使う側と実装する側の両方に知らせる。
- `apps/web` の中の分担は `lib/` の下のディレクトリで分ける。画面（U7）は `lib/signer`・`lib/storage`・`lib/push` を
  呼ぶだけにする。
- **U3 の実装の範囲**（PR #13・#17・#18・#19・#20）: 保存層（SQLite、KMS、バックアップと復元）、API と認証、登録・組・失効、移管と
  復旧キット、ジョブの保存層（P4a）、権限ログ（P4b）まで済み。未実装: 公開登録と既存アカウントの登録枠の分配、確定済み DKG の
  再送応答が占めるメモリ枠の見直し、登録を完了しなかった端末行・終了した登録の保存確認と冪等操作の掃除、U4 が `devices_changed`・
  `sync_push_outbox` を消費して行を削除すること、無停止バックアップ、一覧の完全性（本番前提、10 章）。
  （PR #17・#19・#20 の「後続に残したもの」より）
- U3 の受け入れ条件（抜粋）: DKG の組は pending の間と保存の失敗の後に署名・ECDH に使えない（U1-c と合わせて）、
  `REGISTRATION` の配線（7 章）、nonce 表がバックアップに入らない、復元で失効と nonce の消費が巻き戻らない、
  4.1 の認証が試験ベクトルを通る、4.1 の初期登録の権限の試験、nonce の二段の確定（T1 の後・T2 の前に止めて同じ nonce が
  二度と出ないこと、4.4.3）、保存確認の再試行（古い回答が現在のチャレンジを消費しないこと、判定済みの再送）、保存確認の nonce が永続 pending に入らず T1 から検証に一回だけ渡ること（2.4 の U1-b）、キットの
  世代の予約と交代（4.5）、猶予の期限の端（4.6）、権限ログの断片の候補分けと並行公開・再起動後の再送（**Issue #7**、
  U8・U9 と）、再公開できる応答の本体を重複判定の期間中は ID で取り出せること（**Issue #7**、U5 と）。

- **U6（と U5）の受け入れ条件: 受け口をつなぐ前の受付の公平さ**（Issue #6、PR #3 の 6 回目のレビュー）。内蔵 Relay の
  `Inbox` を NIP-46 のジョブ経路につなぐ PR は、次が入るまでマージしない:
  - **既知クライアントの予約枠**（R2・重要）: 全体の受付のトークンバケットとは別に、`KnownClients` が既知と答える
    クライアント（B と接続済みのセッションを持つ C）用に予約した受付枠を設ける。未知の送信元には、送信元（IP のまとまり）
    ごとに公平に配分する（一つの送信元が全体の枠を使い切れない）。既知の判定は U5 のセッションの情報から作る
    （`KnownClients` のスナップショット、更新は 4.4.7 の端末の通知だけ）。
  - **滑らかな送り主ごとの上限**（M1・軽微）: 送り主・送信元ごとの 1 秒の固定窓をトークンバケットなどにし、毎秒 5 件以上を
    まとめて送る送り主の取りこぼしをなくす。
  - **回帰試験**: レビューの再現手順（攻撃者の接続 8 本・64 本のそれぞれで、既知の正当なクライアントの要求が全部受け付け
    られること。約 128 の送信元からの洪水の間も既知のクライアントの要求が通ること。まとめて送る 1 人の送り主が取りこぼされ
    ないこと）を試験に入れる。

## 9. 決めたことと、オーナーの判断

### 9.1 決めたこと

| 論点                     | 決めたこと                                                                                          | 理由                                                                                            |
| ------------------------ | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| api-types の作り方       | **手で揃える**（Rust と TS を手書き）＋共有フィクスチャ（正例の最大形・最小形、負例）で双方向に検査 | 生成器の依存と、生成物を Oxfmt/Oxlint pedantic に通す手間を避ける。型は小さい（レビューも同意） |
| `rime-core` のメッセージ | API では不透明な正規の base64url。符号化と長さの上限は `rime-core` が持つ（U1-a）                   | 暗号の形式を変えても JSON の型が変わらない。JS が中身を解釈しない                               |
| 端末の認証               | 要求ごとに端末鍵で BIP-340 署名。署名するバイト列・ヘッダー・時刻の幅・リプレイを試験ベクトルで固定 | Service Worker が状態なしで動ける（レビューも維持を推奨）                                       |
| 端末鍵の種類             | secp256k1（WebCrypto の非エクスポート鍵ではない）                                                   | 再共有の文脈 `new_device_key` と封筒の ECDH が secp256k1 前提                                   |
| NIP-46 の解釈            | 端末側（`rime_core::nip46` + `apps/web/src/lib/signer`）                                            | サーバは要求を復号できない（0 章）                                                              |
| 作成の冪等性             | 端末が選ぶ `op_id`                                                                                  | 本文だけでは再送と意図的な再作成を区別できない                                                  |
| ジョブの結果             | リースではなくジョブに固定（`JobProgress`）、消費済みで結果のない nonce は捨ててやり直し            | 担当が替わっても同じ要求に二つの A の署名を作らない                                             |
| 失効の通知               | push は目印だけ。削除は失効した鍵で照会した `RevocationNotice` の組だけ                             | 遅れた通知や再登録で新しい持ち分を消さない                                                      |
| キットの失効             | ブラウザからの失効と世代交代は 72 時間の遅延つき、キット自身と現役の端末が取り消せる                | 盗まれた端末に復旧手段を塞がれない                                                              |
| `REGISTRATION` の既定    | `invite`                                                                                            | セルフホストのサーバが知らないうちに公開されないように                                          |
| 保存層                   | U3 が決める。推奨は SQLite（WAL、単一プロセス）。複数インスタンスは行ロックのある DB に替える       | セルフホストが主                                                                                |
| 非同期の保存アダプター   | `AsyncShareStore` は `impl Future` を返す trait（`Send` を要求しない）                              | ブラウザの保存は単一スレッド                                                                    |

### 9.2 オーナーの判断（確定）

| 論点                             | 判断                                                                                                                                                                                                                                      | 反映した所                                                                                                  |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| B の保管                         | 端末とサーバの 2-of-2 のまま（サーバだけでは持たない）                                                                                                                                                                                    | 0 章、4.4.7（サーバは `connect` を読めないので端末が知らせる）                                              |
| (a) A の署名でサーバに見せるもの | **イベント ID だけ**。ID への署名の入口は、有効な組・ジョブ・リース・fence・端末鍵の認証に縛る。A で kind 24133 を署名しない等の検査は端末の責務                                                                                          | 0 章、2.2（コアの方針との整理）、2.4 の U1-g、`JobStep::SignUserEvent`（`event_id`）、`UserSignature`、5 章 |
| (b) どの端末が処理するか         | **全端末に push、先着 1 台**。どの端末が先着しても同じ判断と一回性になるよう、権限・処理済みの要求・`logout`・bunker secret の消費を端末間で同期する                                                                                      | 4.4.1、4.4.5（権限ログ）、`/v1/sync/*` の型                                                                 |
| (c) 取り込んだ A の一意性        | **サーバ全体で一つのアカウント**。active の確定時に DB の一意制約で決め、pending は占有しない。全端末を失った所有者は nsec の証明で移管できる                                                                                             | 4.2、`key_in_use`、`TakeoverRequest`・`TakeoverTicket`                                                      |
| NIP-46 の暗号                    | NIP-46 のやりとり（kind 24133 の中身）は **NIP-44 だけ**。NIP-04 で届いたものは仕様違反として無視し、エラー応答も返さない。利用者間の DM の `nip04_encrypt`/`nip04_decrypt` は引き続き対応                                                | 5 章、U5 のジョブ経路                                                                                       |
| 権限の同期（追加の要件）         | 署名してよいかは端末が判断し、許可は端末間で同期する。サーバにはヘッダと暗号文へのコミットメントだけを見せ、端末間は端末鍵で認証・暗号化する。iOS のロック中にも開けるよう、端末内は平文で持ち、端末間の暗号は JS/WASM（rime-core）で行う | 4.4.5、2.4 の U1-h、3 章                                                                                    |

- **L68（I3b-2s）**。版 2 の outbound の付与と完了結果の確認を I3b-2a の一覧・設定から分け、別の設計と実装を I6 の前に
  行う。版 2 の接続導線は 4.4.5.1・4.4.7 の実装と二端末試験が揃ったので、既定で有効（t502）。

## 10. 「本番に向けた要件」「次の段階の要件」の対応表

`crypto-spike.md` の「本番に向けた要件」「残る危険」と、`nsec-import.md` の「次にやること」「次の段階の要件（保存層）」
「残る危険」を、どの部品で満たすか。**状態**: 設計済み = この文書と型で契約を決めた、要実装 = 担当の単位で実装と試験、
**本番前提（未達）** = 今の設計では満たせず、本番の前に別の設計と担当の完了が要る。

| 要件（出典）                                                                        | 満たす部品                                                                                                                                         | 状態・完了条件                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 一覧の完全性（認証済みの履歴）（spike）                                             | U1（端末が署名する追記型の台帳の形式）、U3（保存と配布）、U9（検証と控え）                                                                         | **本番前提（未達）**。完了: 新しい D1 が台帳から過去の失効組を含む一覧を検証でき、サーバの改ざんを検出                                                                                                                                                                                                      |
| 並行登録の検知（同じ古い一覧）（spike）                                             | U3（一覧の版を登録に記録し、確定を版で条件付け、4.5）                                                                                              | 設計済み・要実装。完了: 同じ版の二つの登録の二つ目が確定しない試験                                                                                                                                                                                                                                          |
| 登録 ID ごとに `ε`・`δ` を永続的に固定、再送は同じメッセージだけ（spike）           | U3（`ServerCommitState` は**メモリ内**。登録の行には保存しない。手順の冪等化は 4.1 の例外を除く）、U9（D1 の `enrollments` に `δ`）、4.1 の操作 ID | **例外あり**: サーバの `ε` と DKG の途中状態はメモリだけ（D6・D8）。再起動後は登録を閉じ、同じ登録 ID は進まない（4.1）。D1 の `δ` を含む符号化済み寄与の保存部品は済み（`ForServer`、Wasm の `forServer`、`saveEnrollmentContribution` が登録 ID ごとに先勝ちで保存。PR #12・#15）。登録手順への接続は後続 |
| タイムアウト・並行・再送・クラッシュの負例テスト（spike）                           | U3、U5                                                                                                                                             | 要実装                                                                                                                                                                                                                                                                                                      |
| 寄与の秘匿は各当事者の一様な乱数（spike）                                           | U1（`OsRng`、wasm は `crypto.getRandomValues`）                                                                                                    | コードでは証明できない                                                                                                                                                                                                                                                                                      |
| D1・D2 の E2E 認証、サーバによる端末鍵の認証、役割ごとの認可（spike）               | U1-d（封筒）、U2（`PairingSession`）、U1-e と U3（4.1 の認証と認可）                                                                               | 設計済み・要実装（認証は試験ベクトルで固定済み）                                                                                                                                                                                                                                                            |
| 有効化・失効照会・サーバ持ち分の保存を一つのトランザクション（spike）               | U3                                                                                                                                                 | 設計済み・要実装                                                                                                                                                                                                                                                                                            |
| 確定失敗時は pending から再開、確定後の応答喪失は `PairId` だけ（spike）            | U3、`EnrollmentReply::Active`                                                                                                                      | 設計済み・要実装                                                                                                                                                                                                                                                                                            |
| 複数インスタンスでの直列化（spike）                                                 | U3                                                                                                                                                 | 単一プロセスの SQLite なら設計済み。複数インスタンスは**本番前提（未達）**                                                                                                                                                                                                                                  |
| `ServerEnrollment` の永続表現（spike）                                              | U1-b、U3                                                                                                                                           | 要実装                                                                                                                                                                                                                                                                                                      |
| サーバ持ち分を守る KMS の境界（spike 危険）                                         | U3（持ち分・pending・nonce を KMS で包む鍵の管理、鍵の更新と古いラップ鍵の廃棄）                                                                   | **本番前提（未達）**。完了: 平文の持ち分が DB・ログ・バックアップに出ない試験と、鍵の更新手順                                                                                                                                                                                                               |
| 消費前の保存確認 nonce・署名 nonce の暗号化（spike・nsec 危険）                     | U1-b（結び付けた永続形式）、U3（KMS で包み、バックアップから外した nonce 表、4.4.3）                                                               | 設計済み・要実装                                                                                                                                                                                                                                                                                            |
| `PreparedActivation`・`storage_bytes` をログや応答に出さない（spike）               | U3（`rime-api` の秘密フィールドの doc、`B64` の `Debug` は長さだけ）                                                                               | 要実装                                                                                                                                                                                                                                                                                                      |
| `MAX_KNOWN_SHARES` の上限と警告（spike）                                            | U3、U7                                                                                                                                             | U3 は済み（1024 件で警告して `conflict`、4.5）。U7 の表示は要実装                                                                                                                                                                                                                                           |
| サービス層のテスト（クラッシュ、DB 失敗、有効化と失効の同時実行、復元）（spike）    | U3（**復元で失効状態や nonce の消費が巻き戻らない**試験を含む）                                                                                    | 要実装                                                                                                                                                                                                                                                                                                      |
| 長さ・件数の上限をデコード前に（spike）                                             | U3（本文 64 KiB）、U1-a（各デコーダー）                                                                                                            | 要実装                                                                                                                                                                                                                                                                                                      |
| 削除（サーバ持ち分・`δ`・`ε`・`r`・pending・ログ・バックアップ）（spike）           | U3（4.6 のトランザクション。**親の組から作った登録と、その組を作った登録の両方向**の中間値、過去のラップ鍵、バックアップの保持期限）               | U3 は済み: 稼働中の保持は 4.2 の移管用の封筒（期限・削除）と 4.6、バックアップは 30 日、旧ラップ鍵は回転後 30 日の重なりを置いて `rime-server keys retire` で廃棄（`docs/server-storage.md`、`kms/mod.rs:25,240-275`）。ログ・再試行キューの掃除は残る（8 章の U3）                                         |
| 復旧キットの照合（組 ID・世代・失効）（spike）                                      | U3（キットの記録と `current_kit_generation`）、U10、4.7                                                                                            | 設計済み・要実装（結合試験は 4.7）                                                                                                                                                                                                                                                                          |
| サーバの署名 nonce の永続化と一回性（spike 危険）                                   | U1-b、U3・U5（4.4.3 の条件付き更新、結果のない nonce は捨てる）                                                                                    | 設計済み・要実装                                                                                                                                                                                                                                                                                            |
| 協調 ECDH のオラクル（認証・レート制限・記録）（spike 危険）                        | U5（ジョブに相手を固定）、U3（レート制限と記録）                                                                                                   | 設計済み・要実装                                                                                                                                                                                                                                                                                            |
| NIP-04 のパディングオラクル（spike 危険）                                           | U5（端末側の復号失敗を一つの応答に）                                                                                                               | 要実装                                                                                                                                                                                                                                                                                                      |
| 端末側の持ち分は専用オリジン・CSP（spike 危険）                                     | U7・U8                                                                                                                                             | 要実装。配布元の信頼は 1 章の注記                                                                                                                                                                                                                                                                           |
| 復旧キットの信頼境界（別オリジン）（spike 8 章）                                    | U10                                                                                                                                                | 要実装                                                                                                                                                                                                                                                                                                      |
| 通信形式・E2E 経路・要求 ID の照合（spike 次 3）                                    | この PR（JSON の型、4 章）、U1-a・U1-d、U5（要求 ID の一回性は 4.4.5 の権限ログ）                                                                  | 型は設計済み（権限ログ）                                                                                                                                                                                                                                                                                    |
| rime-wasm に取り込みと保存確認の束縛（nsec 次 1）                                   | U2                                                                                                                                                 | 済み（PR #12。`importNsec`・`storeAndRespond`、`crates/rime-wasm/src/bindings/enrollment.rs`）。アプリへの接続は U5・U7・U8・U10                                                                                                                                                                            |
| IndexedDB の `ShareStore`、非同期版、`persist()`（nsec 次 2）                       | この PR（`AsyncShareStore`・`store_and_respond_async`）、U9                                                                                        | 非同期版と IndexedDB の保存部品は済み（PR #15。`apps/web/src/lib/storage/share-store.ts`・`persist.ts`・`enrollments.ts`）。画面・登録手順への接続は U7、iPhone 実機でのロック中の確認と有効なチャレンジでの結合は未実施                                                                                    |
| `ForServerImport`・`StorageChallenge`・`StorageCheck` のシリアライズ（nsec 次 3）   | U1-a、この PR（運び方）                                                                                                                            | 要実装                                                                                                                                                                                                                                                                                                      |
| チャレンジ nonce の永続化、失敗回数の制限、取り込みの方針（nsec 次 4）              | U1-b、U3（登録 ID ごとのレート制限と上限での取り消し）                                                                                             | U3 は済み（保存確認の失敗 5 回で登録を閉じる、4.5）。A はサーバ全体で一意（4.2）                                                                                                                                                                                                                            |
| 取り込みの注意書きと入力欄の要件（nsec 次 5）                                       | U7                                                                                                                                                 | 要実装                                                                                                                                                                                                                                                                                                      |
| 中断した書き込みの掃除、compare-and-delete、壊れた値を自動で消さない（nsec 保存層） | U9（3 章）                                                                                                                                         | 部品は済み（PR #15。`deleteRemnantIfUnchanged`・`quarantineShare`）。登録手順での利用と実機の確認は U7、U9 の残り                                                                                                                                                                                           |
| 有効な持ち分を消すのは失効の手順だけ（nsec 保存層）                                 | U9（`RevocationNotice` の組だけ、4.6）                                                                                                             | `applyRevocationNotice`（`revocation.ts`）は済み（PR #15）。通知の配信は U4、端末での接続は U8・U9                                                                                                                                                                                                          |
| `ForServerImport` の `s` の送信経路（nsec 危険）                                    | TLS ＋ 要求の署名（4.1）                                                                                                                           | 設計済み                                                                                                                                                                                                                                                                                                    |
| 保存の永続性（ITP の追い出し）（nsec 危険）                                         | U9（`persist()`）、U7                                                                                                                              | `requestPersistentStorage`（`persist.ts`）は済み（PR #15）。実機の挙動の確認と画面は U7                                                                                                                                                                                                                     |
| DKG の組も保存確認（この PR で見つけた抜け）                                        | U1-c、U3 の受け入れ条件（8 章）                                                                                                                    | 要実装                                                                                                                                                                                                                                                                                                      |

## 11. 型のずれの検出（api-types）

- Rust: `crates/rime-api`（`deny_unknown_fields`、省略可能なフィールドは省略だけを許し **`null` は拒否**
  （`no_null`）、16 進は小文字で長さ固定、base64url は正規形だけ（`=` なし、最後の文字の使わないビットが 0））。
- TS: `packages/api-types/src/*.ts`（同じ名前・同じ形、`exactOptionalPropertyTypes` で `undefined`・`null` は不可）。
- フィクスチャ: `packages/api-types/fixtures/`。
  - 正例: `<型>.json`（**省略可能なフィールドもすべて埋めた最大形**）、省略可能なフィールドを持つ型は
    `<型>.minimal.json`（省略可能なものを全部省いた最小形）、共用体は `<型>.<タグ>.json`、文字列の列挙は `<型>.json` に
    全値の配列。
  - 負例: `invalid/<型>.<場合>.json`。`null`、必須の欠落、未知のフィールド、未知のタグ、古い形。TS では各負例が
    `@ts-expect-error` つきの例なので、TS が受け付けるようになるとコンパイルが通らない。16 進の大文字・長さ、base64url の
    パディング・非正規形・別の字母は TS の `string` では表せないので Rust 側だけで拒否する（端末は自分で作る値を正規の
    形で作る）。
  - TS（`test/fixtures.test.ts`）: 例とファイルが一致し、例のないファイルがない。Rust（`tests/fixtures.rs`）: 正例が名前の
    型でパースでき同じ JSON に戻る、全バリアント・全値にファイルがある（網羅的な `match`）、負例はすべて拒否される。
- ジョブの最大形は項目の構造照合用。排他的な claim や状態に応じた outcome の組み合わせは 5.4 の実装試験で検査する。
  個別の意味を持つ例（待ち・期限切れ、restart・resume）を構造の最大形から独立して持つ。
- 検出できること: 片側だけのフィールド・バリアント・値、名前・タグの違い（最大形）、片側だけ必須にしたフィールド
  （最小形）、`null` の扱いの違い（負例）。
- 要求の認証の試験ベクトル: `packages/api-types/vectors/request-auth.json`（4.1）。
- 更新: `RIME_UPDATE_FIXTURES=1 pnpm --filter @rime/api-types test` で TS の例から書き直し、`just fix` で整形、
  `cargo test -p rime-api` で Rust 側を確認。認証のベクトルは
  `cargo test -p rime-api --test auth_vectors -- --ignored write_auth_vectors`。
