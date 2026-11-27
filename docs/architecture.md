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
  （CSP）。LP は別オリジン。
- サーバ: 正直に実行することを前提にするが、**単独では A・B で署名・復号できない**。サーバが嘘をついても端末は
  （a）自分で決めた内容にしか署名せず、（b）協調 ECDH の部分点を DLEQ で検証し、（c）再共有と保存確認の検査を自分で行う。
  サーバに対する TLS（オリジン）以外の認証はしない。
- 端末間（ペアリング）: サーバは中継するだけで、封筒（`SealedBox`）を読めない・書き換えられない。
- **保証の前提と例外**（レビューの「致命的」の確認結果）: 正規の DKG・再共有から、サーバ単独で A・B の完全な鍵や端末の
  持ち分を得る経路はない。ただしこれは**端末に配られるコード（WebApp・Service Worker・rime-wasm）が信頼できる**ことが
  前提で、配布元が侵害されれば IndexedDB の秘密はすべて漏れる（配布元を API サーバと同じ管理にすれば、サーバの侵害が
  そのまま及ぶ）。また既存 nsec の取り込みの間だけは端末に完全な A があり（`nsec-import.md` 2 章）、サーバは自分の持ち分と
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
  ヘッダの署名・検証（`rime/sync/v1/header`）、一意タグの鍵付きハッシュ、世代交代のチェックポイント（タグの作り直しと
  状態の引き継ぎ。復号したチェックポイントの先頭に作者の `wraps_root`・メンバーの版・メンバーの鍵の一覧を置く）。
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

- ストア: `shares`（キー = `PairId` の hex、値 = `export_secret` の出力）、`device_keys`（キー = アカウント ID）、
  `enrollments`（D1 の `δ` 等、登録 ID ごとに固定した寄与。終わったら消す）、`known_shares`（D1 が見たことのある端末
  検証点の追記型の控え）、`ops`（応答を受け取るまでの `op_id`、4.1）。
- 失効による削除は `RevocationNotice` に挙がった組のスロットだけ（4.6）。
- `AsyncShareStore` の契約は `ShareStore` と同じ（`PairId` ごとのスロット、確定してから成功、同じ場所から読む、書いた値を
  キャッシュしない、削除しない）。残骸の掃除は一つの `readwrite` トランザクションの中の compare-and-delete（読んだ値が
  検査した値と同じときだけ消す）。復元できるかもしれない壊れた値は消さず退避する。有効な持ち分を消すのは失効の手順だけ。
- 有効化の直後に `navigator.storage.persist()` を要求し、復旧キットの作成を促す。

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
    (1) **設定上の公開 origin**（`RIME_PUBLIC_ORIGIN`。`Host` ヘッダーは使わない）、(2) メソッド、(3) 送ったままの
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
| `POST /v1/jobs/{job_id}/claim`                 | 端末                                                                   | `JobClaimRequest` → `JobClaim`                   |
| `POST /v1/jobs/{job_id}/steps`                 | リースを持つ端末                                                       | `JobStep` → `JobStepReply`                       |
| `POST /v1/jobs/{job_id}/complete`              | リースを持つ端末                                                       | `JobCompletion` → `JobCompleted`                 |
| `POST /v1/jobs/{job_id}/release`               | リースを持つ端末                                                       | `JobRelease` → 204                               |
| `POST /v1/sessions`                            | 現役の端末                                                             | `StartSessionRequest` → `ClientSession`          |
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

### 4.2 アカウント作成と最初の鍵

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
- 送る中身（`PushMessage`）は起こすための目印だけ（`job`・`enrollment`・`devices_changed`・`revoked`）。秘密も、端末がそのまま実行する
  内容も入れない。端末は必ず認証付きの API で取りに行く（`revoked` も同じ、4.6）。
- `job` は TTL = 締め切りまで、Urgency `high`、Topic はジョブごと。iOS の Safari は push ごとに通知の表示を求める
  （表示しない push が続くと購読が止まる）ので、Service Worker は毎回通知を出す。iOS での細部は iPhone 確認ページ
  （PR #4、`docs/ios-probe.md`）の結果に従う。

### 4.4 NIP-46 の要求の処理（ジョブ）

#### 4.4.1 どの端末が処理するか（確定: 全端末に push、先着 1 台）

ジョブごとにアカウントの全ブラウザ端末を起こし、先に claim した端末がリースを得る（9.2 (b)、確定）。どの端末が先着しても
同じ判断と一回性になるように、権限・処理済みの要求・`logout`・bunker secret の消費を**端末間で同期する**（4.4.5 の権限
ログ）。署名してよいかを決めるのは端末（WebApp）で、サーバは判断に加わらない。

#### 4.4.2 流れ

```mermaid
sequenceDiagram
  autonumber
  participant C as Nostr クライアント
  participant R as Relay（内蔵 / 外部）
  participant S as rime-server
  participant P as Push サービス
  participant D1 as 端末 1（Service Worker）
  participant D2 as 端末 2
  C->>R: kind 24133（B 宛て、NIP-44）
  R->>S: RelayHub → Inbox（署名検証・重複排除済み。内蔵 Relay の OK はキューに入ったときだけ true）
  Note over S: ジョブを作る（job_id = H(account, event.id)）、締め切り = 今 + 120 秒
  S->>P: PushMessage job（アカウントの全ブラウザ端末）
  P-->>D1: push
  D1->>S: POST /jobs/{id}/claim
  Note over S: リース（fence を +1、30 秒）。D1 の組で B の ECDH 部分点と<br/>nonce（B 用、A 用は未署名なら）を作り永続化。progress に確定済みの結果
  S-->>D1: JobClaim
  Note over D1: 要求イベントの検証 → 協調 ECDH（DLEQ 検証）→ 復号<br/>→ メソッドの解釈 → 重複排除（4.4.5）→ 権限判断（自動 / 利用者に確認）
  opt 利用者の確認待ち
    D1->>S: steps renew_lease
  end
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
  D1->>S: POST /jobs/{id}/complete
  Note over S: 条件付き更新で B の nonce を消費 → 署名・集約・検証 →<br/>一つのトランザクションで: 署名済み応答・宛先ごとの未送信記録・セッション更新・ジョブ完了
  S-->>D1: JobCompleted（event_id）
  S->>R: 公開（未送信記録から。再起動後も同じイベント ID で再送）
  R->>C: 応答
```

#### 4.4.3 リース・fence・ジョブに固定する結果（重要 1）

- ジョブの状態: `queued` → `leased(fence n)` → `completed` | `expired` | `cancelled`。永続化する（複数の HTTP 要求、
  再起動をまたぐ）。
- `claim`: `queued`、リース切れ、または**同じ端末が自分の有効なリースを持っている**とき（応答を失った claim の再送。
  同じリースと同じ commitment を返す）に受け付ける。新しいリースでは `fence` を 1 増やし、前のリースの未使用の nonce を
  消し、要求した端末の組で新しい B の ECDH 部分点と nonce を作る。他の端末の有効なリースがあれば `conflict`
  （`retry_after_ms` = 残り）。締め切り（既定 120 秒）を過ぎたら `job_closed`。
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
  - **実装（PR #13・#18）**: nonce 表は `local.db`（`secret_nonces`）。復元後の初回起動はセーフモードで、墓標の再適用と
    nonce の破棄、**復元 epoch** の切り替えを行い、`restore confirm` が終わるまで公開以外の API を `unavailable` にする。
    復元開始時に全リースのラウンドを無効にし、署名の nonce は `SignNonceBinding` でアカウント・組・用途・ジョブ・fence に結び付け、
    復元時に破棄する。ジョブの保存層と `/relay` も復元中は閉じる。
    復元でバックアップより後の操作結果を失った場合、同じ `op_id` の再送は新しい操作として処理され得る（消費済みの招待・
    未照合 intent・失効・認証リプレイの制約は残る。`docs/server-storage.md`）。

#### 4.4.4 再配信と公開（重要 2・3）

- **再配信**（担当: U5 のジョブ経路、永続タイマー）: ジョブの行に `next_push_at` を持ち、`release`・リース切れ・
  リースを持つ端末の失効で、まだ処理できる端末へ push し直す。同じジョブを `release` した端末と、push 後に claim せず
  `conflict` を受けた端末は、そのジョブでは間隔を空ける（同じ端末へは 1 ジョブ 15 秒に 1 回まで）。締め切りで止める。
  誰も claim しない間も、締め切りまで端末ごとに 15 秒に 1 回再送し、push サービスでは同じジョブの保留中の通知を Topic で置き換える。
- **公開**（担当: U5、未送信記録を読む公開器）: `complete` の確定と**同じトランザクション**で、B の署名済み応答、宛先
  Relay ごとの未送信記録、セッション更新を保存する。公開器は起動時と一定間隔で未送信記録を読み、`RelayHub::publish` に
  **同じイベント**（同じ ID）を渡し、OK を受けた宛先の記録を消す。保持期限（締め切り + 10 分）までに届かなければ諦めて
  記録する。HTTP の成功を返した直後の再起動でも、応答は Relay に届く。
- 公開先は、要求が届いた Relay、セッションの Relay 一覧（4.4.6）、内蔵 Relay の和集合とする。同じイベントが外部 Relay で
  先に受け付けられた場合も、内蔵 Relay で応答を購読しているクライアントは内蔵 Relay から応答を受け取れる。
  後着の外部 Relay は重複排除により公開先に加わらない場合があるため、NIP-46 クライアントは bunker URI にあるすべての Relay で応答を購読する。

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
  端末の鍵で検証し、書いた端末がそのアカウントの現役の端末であることを確かめる。追記のたびに `PushMessage::Sync` を送信待ちに記録し、全端末への配信は U4 が担当する。
- **世代交代**（重要 3）: 一回性のタグは世代のタグの鍵で作るので、世代が変わると同じ要求 ID でも別のタグになる。そこで:
  - サーバはアカウントの**メンバーの版**を持つ。**メンバー**は権限ログを読める端末で、現役のブラウザ端末と、**まだ復旧に使える
    キット**（`active`、または期限前の `revocation_pending`）。追加・失効・キットの猶予の終わりのたびに +1。版が変わったら、次の
    世代が公開されるまで**今の世代での追記を止める**（`rotation_required { member_version }`、HTTP 200 の応答。ステージ・公開は版の違いで 409 `conflict`）。
  - 現役の端末のどれかが次の世代を公開する。封はその版の**メンバーちょうど全部**（キットを含む。キットは push を受けないので、
    封はサーバに置かれ、キットの鍵で `GET /v1/sync/keys/self` から読む）。
  - **チェックポイント**（新しい世代の最初の記録）の中身は、その時点の完全な状態: クライアントごとの権限、`logout`・`block`、
    **未消費の** bunker secret の集合（消費は集合から外す記録。secret が使えるかは集合で決まるので、消費済みのタグを持ち越す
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
    - 追記・公開は、タグ索引・head・操作結果・`PushMessage::Sync` の送信待ち（`sync_push_outbox`）を同じ主 DB トランザクションで
      確定する。送信待ちの配信・確認・回収は U4 の担当（それまで行は増え続ける）。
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
  2. 要求を復号・解釈し、手元の権限で判断する。
  3. **行動の前に**（A の署名・ECDH・応答の前に）、判断の記録を追記する: 一意タグ = `H_tag("req" ‖ クライアント ‖ 要求 ID)`、
     bunker secret を消費するなら `H_tag("secret" ‖ secret)` も。中身は判断・クライアント・要求 ID・要求の中身のハッシュ・
     **このジョブの ID**。判断の記録は「このジョブでこの要求をこう扱う」という一つの論理操作の開始で、その結果（A の署名、
     応答、セッションの変更）は**サーバのジョブの記録**（`JobOutcome`）に確定する。ログに応答の ID を書き足す必要はない。
     - `appended` → 進める。
     - `behind` → 取り寄せて 2 からやり直す（その間に権限が取り消されていれば、新しい判断になる）。
     - `tag_taken` → 衝突した記録を**復号して照合する**（重要 5）:
       - `req` のタグで衝突し、記録の**クライアント・要求 ID・要求の中身のハッシュがすべて一致** → 同じ要求。記録のジョブ J1 を
         `GET /v1/jobs/{J1}/outcome` で見て（重要 4）:
         - 記録済みの許可で行動する前に最新の権限ログを畳み込み、判断より後に logout・block・取り消しがあればエラー応答にし、
           後から広げられた権限はその要求には使わない。
         - J1 = このジョブ（同じジョブのリースが移った）→ そのまま続ける（記録の判断に従う。A の署名は `progress` にある）。
         - J1 が `completed` → `steps republish`（J1 の応答）でこのジョブを閉じる。サーバは応答の B と宛先の C がこのジョブのものと
           一致するか確かめる。
         - J1 が `open` でリースが生きている → 待つ（このジョブを `release`、締め切りまでに再配信を受けたら 1 から）。
         - J1 が `closed`（応答なし）→ 「引き継ぎ」の記録（タグ `H_tag("retry" ‖ J1)`、中身に**前任 J1 と後任 = このジョブ**）を
           追記してから続ける。J1 に A の署名があれば（`outcome.user_signature`）、4.4.3 と同じ照合（自分で計算した ID と一致、
           A で検証）を通したうえでそれを使い、A で署名し直さない。
         - **引き継ぎの鎖をたどる**（重要 4）: `retry(J1)` が `tag_taken` なら、その記録を読み後任 J2 を得て、J2 について同じ判定を
           繰り返す（J2 が `completed` → J2 の応答を `republish`、`open` → 待つ、`closed` → `retry(J2)` を追記して後任になる）。
           A の署名は鎖の上のどのジョブのものでも（照合を通せば）使う。最初の判断の記録からでも、引き継ぎの記録からでも、同じ
           「今の担当」にたどり着く。サーバは閉じたジョブの `JobOutcome` を、重複判定の期間（24 時間）より長く（48 時間）残す。
           チェックポイントの照合情報で世代交代の後も今の担当をたどれる。応答の ID と A の署名は `JobOutcome` から取る。
       - 中身のハッシュが違う（同じ要求 ID で別の中身）→ エラー応答。
       - `secret` のタグだけが衝突（別の要求 ID）→ その secret はもう使われた。**再公開しない**。`connect` をエラー応答で拒否する。
  4. **権限を広げる変更と狭める変更**（重要 6）: 権限ログの記録とセッションの行・応答は別々のトランザクションなので、
     確定の順序を次のように決める:
     - **狭める変更**（`logout`、`block`、権限の取り消し）は**記録した時点で効く**（未確定でも、どの端末もその記録を見たら許可を
       使わない）。`logout` は先に「logout（ジョブ J）」を記録し、それから ack を応答する（`session.end = logout`）。応答の前に
       止まっても、許可は既に使われない。クライアントが `logout` を再送すれば同じように答える。
     - **広げる変更**（`connect` の承認、権限の付与）は**仮の記録**で始め、確定するまで使わない: 「connect 仮（ジョブ J）」を記録 →
       `complete`（`session.begin`）→ サーバがセッションの行の世代を照合して `known` にし、ジョブを完了する（照合に失敗したら
       `conflict` で、何も公開しない）→ 「connect 確定（J）」を記録。仮の記録しかない許可は、`GET /v1/jobs/{J}/outcome` が
       `completed` かつ `session_applied` を返したときだけ確定として扱い、見た端末が確定の記録を書き足す。`closed`・
       `session_applied = false` なら「connect 取り消し（J）」を書き足す。引き継ぎがある場合は検証済みのログの鎖から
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
  `restore confirm` は通常運用に戻す操作で、ログの**隔離の解除とは別**。`restore sync` は、対象アカウントの LogHead または Account の
  範囲に**未照合 intent がなく**、local 側の head と完全一致し、署名チェーン・断片・封・anchor・タグ索引がそろったときだけ隔離を
  解く（`store/sync/recovery.rs:22-73`）。未照合 intent が残るあいだは完全な履歴を戻しても解けず、同じバックアップを戻し直しても
  変わらない。履歴がそろうバックアップがなければ回復できない。解除後、端末は引き上げられたメンバーの版で次の世代を公開する
  （復元した head の次の連番から。公開までは追記が `rotation_required`）。
- 受け入れ試験（U5・U8、U1-h）: 二台が同じ要求を同時に処理しても、A の署名・応答・bunker secret の消費がそれぞれ一回に
  なること。**三つの停止点**: 判断を記録した直後に勝者が止まり、同じジョブを別の端末が引き継ぐ。`complete` を確定した直後に
  止まる（別のジョブの再送が `republish` で終わる）。A の署名だけ確定して旧ジョブが期限切れになる（新しいジョブが署名し直さない）。
  別の要求 ID で secret だけが衝突したとき再公開しないこと。別のクライアント宛ての応答の `republish` をサーバが拒否すること。
  `logout` の ack の前に止まっても許可が使われないこと。仮の `connect` が確定前に使われないこと。一台で権限を取り消した直後に
  別の端末が受けた要求が、取り消し後の権限で判断されること。ロック中の iPhone の Service Worker が権限を読めて、新しい記録を
  復号できること（実機の結果待ち。失敗したら古い権限で署名せず `release` か確認へ）。失効した端末が新しい世代の記録を読めないこと。ヘッダや暗号文を
  改ざんした記録を端末が拒否すること。

#### 4.4.6 セッションの Relay と終了（重要 5）

- `connect` は Relay の一覧を引数に持たない。Relay の変更は `switch_relays`（引数なし）で、署名器が新しい一覧か `null`
  を返す。**一覧を返すのは、その Relay で購読ができてから**:
  1. 端末は応答に B で署名する**前に** `steps prepare_relays`（切り替えたい一覧）を送る。サーバ（U5）は**接続を始める前に**
     宛先を検査し（下の「接続先の制限」）、通った候補だけで**仮の watch を追加**する（`RelayHub::watch` は追加で、B の既存の
     watch を置き換えない）。各候補の `EOSE`（または失敗）を最大 10 秒待ち、**この手順の候補についてだけ** `ready`・
     `failed`・`rejected` を返す。
     - watch の持ち方: U5 はクライアントのセッションごとに確定済みの watch を一つ、`prepare_relays` ごとに仮の watch を一つ
       持つ。ハブは同じ B の全 watch の和で購読し、一つの watch を外しても、ほかの watch が使う Relay の購読は残す
       （`ports.rs` の試験 `a_failed_preparation_keeps_existing_subscriptions`）。
     - `complete` で新しい一覧が確定したら、仮の watch をそのセッションの確定済みの watch にし、旧い確定済みの watch を外す
       （この応答の公開が終わってから。旧 Relay は他のセッションが使っていれば残る）。`null` の応答・`complete` しない
       `release`・リース切れ・締め切りでは、仮の watch だけを外す。
  2. 端末は `ready` の Relay だけを応答の一覧と `SessionUpdate.relays` に入れる。`ready` が空なら `null` を返し（今の Relay を
     そのまま使う）、`SessionUpdate.relays` を付けない。サーバは `SessionUpdate.relays` に `ready` にない Relay があれば
     `bad_request` で拒否する。
  3. サーバは**この応答を要求が来た（旧）Relay に公開し**、以後の応答に新しい一覧を使う。
  - **接続先の制限**（U5 が接続の前に、U6 が接続のときにも）:
    - 正規化（`wss` だけ。スキームとホストは小文字、既定ポート 443 は書かない、ユーザー情報・フラグメントなし、末尾の `/`
      を除く）と重複排除の**後に** `MAX_PREPARE_RELAYS`（8）件を超えたら `bad_request`（接続は一つも始めない）。
    - 許可: 管理者の許可リスト（`RIME_RELAY_ALLOW`、ホスト名かホスト名のパターン）にあるもの。設定で公開の宛先を許す
      （`RIME_RELAY_PUBLIC=1`）ときは、ホスト名が解決した**すべての**アドレスが公開のユニキャスト（ループバック・プライベート・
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
知らせる**。サーバが知るのは C の公開鍵だけで、要求の中身は知らないまま。既知かどうかは内蔵 Relay の予約枠（Issue #6）に
だけ使い、権限には使わない（権限は 4.4.5 の権限ログで端末が判断する）。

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
- **ジョブの中で**: `begin` は承認した `connect` の応答だけに付ける。C はジョブの要求イベントの `pubkey`、B はジョブの B から
  決める。拒否・エラー応答・ほかのメソッドの応答には付けないので、応答が完了しただけでは既知にならない。`begin` と `end` の
  同時指定は `bad_request`。
- **端末から始める接続（`nostrconnect://`、ジョブの外の初回応答）**: まだ要求がないので、端末は `POST /v1/outbound`
  （`StartOutboundRequest`: C の公開鍵）で**自分だけにリースされたジョブ**（`OutboundJob`: B の ECDH 部分点、B の nonce
  commitment、世代、ログの head）を受け取る。続けて同じジョブで `steps prepare_relays`（URI の Relay）→ 権限ログに承認を記録
  → `connect` の応答を作って B で署名 → `complete`（`session.begin` と `session.relays` = `ready` の Relay）。サーバは応答を
  `session.relays` に公開し（要求の来た Relay がないので）、未送信記録・再送は 4.4.4 と同じ。push はしない（ほかの端末は
  起こさない）。ジョブが期限までに完了しなければ何も公開されず、C は待ち続けてタイムアウトする（端末は利用者に知らせて
  やり直せる）。`prepare_relays` の `ready` が空なら、端末は応答を作らずジョブを `release` し、接続の失敗として利用者に
  知らせる（`known` にも権限の確定にもしない）。
- **ジョブの外の設定**: `POST /v1/sessions`（承認のし直し・block の解除）、`POST /v1/sessions/end`（`logout`・`block`）、
  `GET /v1/sessions`（`ClientSessionList`: アカウントの全行。ほかの端末や失効した端末が変えた行も、最後に変えた端末つきで
  見直して整理できる）。どれも端末鍵で署名した要求（4.1）で、作成・変更は `op_id` の規則に従う。同じ状態への変更は何も
  変えず今の行を返す。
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
  消す）。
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
    16 個あるときの新しいキットの登録は `rate_limited`（猶予中のキットがあれば最も早い `revocation_at` までの `retry_after_ms` 付き。猶予中のキットがなければ `retry_after_ms` は付かない。`kits.rs:30-71`。未完了の登録の枠も数える）。既存のキットはどれも復旧に使える。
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

登録済みのブラウザから最初のキットを作るには、別オリジンのキットのページで「最初のキットを作る・作り直す」を選び、
発行された招待コードを WebApp の「端末を追加する」に貼り付け、種類を「復旧キット」にして追加する。キットのページが
D2 として再共有を受け、ファイルを保存して読み戻す。登録済みのブラウザがキットを含む権限ログの世代を公開し、
キットのページがキット自身の鍵で検証できた時点で完了する。キットの持ち分と端末の秘密鍵はキットのページで扱い、
WebApp へは渡さない。ブラウザからの世代交代も同じ手順で行い、旧キットには上記の 72 時間の猶予がある。
登録済みのブラウザで「端末」を開くと、閉じる前に完了しなかった公開も再開する。一覧は確認済みの世代に含まれない
キットを「権限ログの公開待ち」と表示する。キットのページで確認が済むまでは保存したファイルを使わない。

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

#### 4.5.2 カメラなしの端末追加（SAS v1、HIGH_RISK 設計案）

D2 が SAS を選ぶとランダムな 128 bit の試行 ID（sid）を作る。D1 は D2 に表示された
sid（32 桁の小文字 hex、コピー可）を入力して同じ中継先を選ぶ。sid は公開の宛先である。
両者は自分のアプリで指定した origin を使い、次の規則で利用者が選んだ 1 試行だけを扱う。
前提は信頼できる両端末・アプリと、利用者が両画面を直接見比べられること（1 章）。
敵対的な中継でも、両端末の鍵・役割・試行をこの比較に結び付ける。中継の停止は防げない。

**両モード共通の試行管理（ブラウザの端末追加）。** 各端末は同じブラウザプロファイル・WebApp origin の
全タブで一つの排他ロック（Web Locks の exclusive、ifAvailable）を、モード選択から登録終了・取消まで保持する。
取得できなければ「別のタブで端末を追加しています」と表示し、機能が使えない環境では開始しない。
所有タブは IndexedDB の単一トランザクションで世代を進め、モード、役割、端末鍵、開始時刻、
SAS のときだけ sid を記録してから QR セッションまたは SAS ハンドルを一つ作る。初期表示で QR 秘密を作らない。
再描画は同じ世代を表示する。各非同期応答・ボタン押下・封筒開封・登録書込みの直前に所有権と世代を照合する。
切替・取消はまず世代を閉じて送受信・表示を止め、ハンドルを破棄する。旧登録の状態を下表で処理してから
次の操作を許す。再読込・タブ終了でロックが解放されても次の所有者は旧世代を再開しない。
両者が各自で旧試行を閉じ、新方式を選ぶ。取消通知だけに依存せず、旧世代へのコールバック、旧 QR の箱、
旧 sid のメッセージは新しいセッションに渡さない。中継からの指示による自動切替・再試行は行わない。

**試行の上限。** D1・D2 はそれぞれ同じプロファイル・origin 全体で、直近 24 時間に SAS 開始を 3 回まで許す。
秘密生成・コミット・通信より先に同じトランザクションで 1 回消費する。失敗・中止・期限切れ・成功のいずれでも
返却せず、各開始から 24 時間経過した枠だけを戻す。再起動、別タブ、モード・sid・端末鍵の変更で枠を戻さない。
記録できない場合や時刻が記録より戻った場合は開始を止める。消費した sid は当該プロファイル・origin の
ペアリング履歴に保存し再使用を拒否する。D2 は再試行ごとに新しい乱数から sid と秘密材料を生成し、D1 も新規に参加する。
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

| 各端末の状態                    | 許す操作・引き渡すもの                                                                                                                                                                                                                                                                 | 締切・中断時の扱い                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 照合中                          | 開示の検証後に同じ 7 個を表示する。先着した有効な相手 MAC は一つだけ保留する。                                                                                                                                                                                                         | ローカル照合期限内だけ。自身が一致を押さずに中止したら、自分の MAC を発行せず秘密材料を消去する。                                                                                                                                                                                                                                                          |
| 自分は一致、相手 MAC 待ち       | confirm_local は送信用の公開値（sid・役割・kind・MAC）を一度だけ作る。最初の POST の応答を失っても同じメッセージを新しい HTTP 認証 nonce で再送する。相手の確認も再取得できる。                                                                                                        | 上記の 10 分以内。中継の受領応答は相手の確認にならない。取消通知は best effort とし「この端末で中止」と表示する。すでに送った MAC は撤回できない。                                                                                                                                                                                                         |
| 自分の一致と相手 MAC 検証が成立 | 双方の条件を満たした**各端末**で一回だけ finish。確認の公開値だけを再送用にメモリに残し、A/B 専用ハンドルに p、役割、K1/K2、account_id、世代を移す。他の導出鍵・一時秘密を消す。再送で finish し直さない。                                                                             | 公開値の再送は中継・ローカル照合期限まで。片方だけ成立しても相手の期限を延長できない。以後の登録処理はこの端末の finish 時点から最長 15 分。                                                                                                                                                                                                               |
| A/B 引き渡し                    | D1 は同じ世代・用途ごとに開始・寄与それぞれの op_id と一つの登録 ID を固定し、同じ登録だけを再送する。D2 は自鍵で一覧を取得し、用途ごとに一意な登録の封筒を認証し、認証後に ID を固定する。期待する K1・アカウントを core の finish 前に照合する。同一用途に複数候補があれば中止する。 | 自端末の finish + 15 分と各登録の expires_at の早い方まで seal/open・保存確認を許す（D1 はチケット、D2 は一覧で期限を取得）。初回の箱にもこの締切を使い、SAS 成立後には QR の inviteUntil を適用しない。照合時と同じ単調経過時間・壁時計の早い方で判定し、追加・再取得で期限を延ばさない。                                                                 |
| 取消・期限切れ・再読込          | 世代の秘密・再送用 MAC を消去。D1 は開始した未完の登録を取り消し、D2 は restartPairingState で自鍵の状態を照会し、放棄した pending 登録を取り消す。開始応答を一度も得ていない場合を含め、4.5.3 の片付けが終わるまで次の登録を開始しない。                                              | 通信不能時はサーバの登録期限での取消後に再照会。保存済み A は pin の ID で active を確認し、保存した share の用途・groupKey・pairId を検証した場合だけ保持する。A が未確定なら残りを取り消して新規登録へ。状態不明・保存内容の不整合では停止する。保持した場合でも B は新たに明示した試行で同じ K1・アカウント・B の groupKey に拘束し、B だけを登録する。 |
| A/B 完了                        | D2 が両用途の持ち分を保存・読み戻して保存確認を通し、通常端末の active を照会して完了を表示する。                                                                                                                                                                                      | ハンドルと試行を閉じる。片方向の MAC 配信や A 単独の保存で端末追加完了を表示しない。                                                                                                                                                                                                                                                                       |

**中継 API の追加案。** 現在の enrollment は K2 が決まった後に始まるため、登録前の短命な
メールボックスを別に用意する。D2 が署名して PUT /v1/pairings/{sid}（commit2）、
active の D1 が署名して同じ sid の messages に commit1 を POST（最初の D1 に固定）。
以後は参加した端末鍵だけが署名して messages に POST、または GET で確定順に読み直せる。
commit1 書込み前の D1 は sid の指定で commit2 のみ取得可。D2 の初回署名は未登録鍵で検証し、
登録権限を付与しない。各メッセージは kind と unpadded base64url の値一つ（上記の C、P、MAC、
cancel は空）、各 role/kind は一回。署名鍵と開示された同役割の K は一致必須。同一再送は
冪等、異なる再送は拒否。1 件 1 KiB、作成と参照にレート制限、列挙不可、作成後 10 分で削除。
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

#### 4.5.3 QR・SAS 共通の旧登録の片付けと B のやり直し

**開始要求の結果が不明なとき。** D1 は A/B の各開始 POST を送る前に、origin、K1、K2、account_id、
試行世代、用途、開始 op_id と署名の ts を IndexedDB に確定する。非秘密の片付け用記録はハンドルとは別に残す。
同一 op_id の再署名（時刻補正後の HTTP 再試行も含む）ごとに世代が開いていることを確かめ、送信前に
最大の ts を更新する。チケットを得たら対象 op_id に登録 ID と expires_at を記録し、寄与の受理後は pair_id も保存する。
世代を閉じたら旧要求のキューを止め、旧開始 POST を再送・再署名しない。遅れて届いたチケットはその op_id の
片付けにだけ使う。照合時の公開 MAC の冪等再送とは扱いが違う。未達だった開始 POST は、再送すると新規登録になるためである。

- **登録 ID が判明**したら D1 は自分が開始した未完登録に既存の cancel を送る。D2 は自鍵の pending 一覧から
  放棄した登録を取り消し、一覧を再取得する。cancelled または閉鎖済みを確認する。active との競合は下の
  A/B 状態を確認するまで保留する。取消の応答を失ったら同じ ID の取消を再試行できる。
- **ID が不明**なら、新しい照会 API は設けず、最後に署名した ts + 60 秒（HTTP 認証の MAX_SKEW_SECS）
  - 900 秒（登録の最大寿命）を過ぎるまで D1 は同じ K2 の次の開始を保留する。全用途の未解決要求の上限の最大を使う。
    この上限には**登録を書き込む writer 内でも署名の鮮度を再確認してから期限を決める**ことが必要。
    現状は HTTP 認証と登録が別々に時刻を取るため、中継・API の実装 PR で開始に署名 ts を渡し、
    writer の同じ now で鮮度判定と expires_at = now + 900 を行う。認証後に行列で遅れた要求もこの上限を越えて登録できない。
    HTTP の形・認可と 15 分の寿命は据え置く。
- 期限判定は新鮮な GET /v1/server の server_time（キャッシュ不可）で行い、時計逆行・通信不能・状態不明は待機。
  D1 は期限経過後に同じアカウントの DeviceList を再取得する（登録の期限掃除を通る）。D2 は自鍵の pending 一覧を
  再取得し、旧登録の残存を許さない。未登録 K2 で一覧が unauthorized のときは、それだけを閉鎖の証拠にせず、
  D1 の全開始が上記の取消または期限で解決し、DeviceList に K2 がない場合に新規候補とする。D1 は D2 の一覧を代理照会しない。
  開始前の記録が一件でも未解決であれば、別タブやモードを変えた同じ K2 の登録にも進まない。
  期限待ちは旧登録を取り消せない場合の経路であり、保持中の A の期限もその間に切れ得る。

**通常の「端末を追加する」から再開する条件。** 旧世代を閉じ、新しい QR の承認または新しい SAS の相互確認を
済ませてから、D1 は固定した account_id の DeviceList で K2 を照会し、次の用途を決める。
D2 は自分の pin と保存済み share を用いて独立に判断する。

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

保持中の A は旧 B の期限（4.5 の「登録の数と期限」）に従う。新しい B を開始する直前・保存確認の直前にも再確認する。
A の閉鎖・失効が確定した場合は B 専用の試行を閉じて未完 B を片付け、失効した pin を外す。利用者が新しく選んだ
試行で、失効した端末鍵なら D2 に新しい鍵を作り、新規 A/B から始める。照会不能や pin 不一致だけで A を捨てない。

**受入試験。** QR・SAS の通常入口で、開始が未達／サーバで成立して応答だけ消失の両方について、
送信直後の取消と再読込、認証後に writer へ遅れて到達、期限直前・直後、旧チケットの遅着を試す。
閉じた世代の開始再送がゼロで、既知 ID の取消または期限と状態の確認前に新しい登録を送らないことを検証する。
保存済み A が有効なら A の新規 POST はゼロで B のみが完了すること、保持期限切れなら新規試行が必要なこと、
pin・用途タグ・保持 A の ID が食い違えば B を保存確認しないことを確認する。時計の巻戻し・タブ停止復帰で期限が延びず、
GET で以前の照合メッセージを再取得しても登録を二重に始めないことも試す。

### 4.6 失効（重要 8）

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
  WebApp の同一オリジンで Web Locks の排他ロックを取得してから新規開始や再開を行う。別のウィンドウが保持中なら
  進行中と表示し、登録に触れない。処理が終了するか保持元のウィンドウが閉じると、別のウィンドウで再開できる。
- **ブラウザの登録枠が満杯の場合**: K は登録が競合で拒否されたとき、同じアカウントの端末一覧で枠の使用状況を照合する。
  上限に達した可能性があれば、照合した現役のブラウザから失った端末を利用者が選び、明示的に確認してから失効させる。
  K が期限前の猶予中なら先に自分の失効を取り消し、`active` に戻ったことを確認する（4.5）。枠が空いたら、K から
  WebApp を開き直して再共有を続ける。
- **権限ログの引き継ぎ**: キットはメンバーなので（4.4.5）、キットのページはキットの鍵で `GET /v1/sync/keys/self` と
  `/v1/sync/records/after/{seq}` と、チェックポイントの断片・封を読み、4.4.5 の「読み取りと検証」の手順で最新の
  チェックポイントとそれ以後の記録を検証して新しい端末に渡す（同じ端末の中、
  JS/WASM）。N は最新の先頭が K の先頭と一致することと委任の署名・発行権を検証してから、確定前の状態を保存して応答する。
  K は応答した先頭と最新の先頭を再確認してから自己失効する。先頭が変わったら、K が有効なうちに引き継ぎを作り直し、
  保存済みの引き継ぎを差し替える。N の有効化後はメンバーの版が変わるので、他端末が追記を進めるには N の封を含む
  チェックポイントの公開が先に必要になる。その場合 N は自分の封から最新状態を読み、権限・取り消し・消費を引き継いで
  K の失効に対応する世代を公開する。
- **置き換えキットの完了**: 4.5 のファイルの保存・読み戻しと A・B の確定に続けて、N が新しいキットをメンバーに含む世代を
  公開する。K が新しいキット自身の鍵で最新の封を開いて検証できた時点で、ファイルを利用できると表示する。公開や
  検証に失敗した場合は未確認のファイルとして扱い、同じキットの手順を再試行できる。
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

- 流れ（Service Worker でも画面でも同じ部品、`apps/web/src/lib/signer/`）: push → `claim` → 要求イベントの検証
  （`id`・署名・`p` タグ = B・`pubkey` = クライアント）→ `ecdh_complete`（B）→ `nip44::decrypt_nip46` →
  `rime_core::nip46` で解釈 → 権限ログを最新に（4.4.5）→ **権限判断**（`apps/web/src/lib/policy/`）→ 判断を権限ログに
  追記（一回性）→ 必要な `steps` → 応答を作って `complete`。`progress.user_signature` があれば署名し直さず、4.4.3 の照合
  （ID の再計算・A での署名の検証）を通ったときだけ使う。`JobClaim::check_consistent` を通らない claim は使わない（`release`）。
- 権限判断の入口（U8 が実装、U7 が設定画面）:

  ```ts
  type Decision = { kind: "allow" } | { kind: "deny"; reason: string } | { kind: "ask" };
  decide(client: ClientRecord, request: Nip46Method): Decision;
  ```

  `ask` のとき Service Worker は通知を出してリースを延長し、利用者が通知から開いた確認ページで決める。締め切りを過ぎたら
  何も送らない（`release`）。Rime は `auth_url` を返さない。クライアントは確認が終わるまで最大 120 秒待つ。

- **確認ページと Service Worker の引き継ぎ**（状態表 v2。U7 の確認ページと U8 の SW が共有する契約。ジョブの手順の一回性は
  サーバのリース・fence と権限ログ（4.4.3・4.4.5）が守る）。**ジョブを処理するのは常に SW だけ**で、確認ページは判断を SW に
  渡すだけにした（ページがジョブを引き継いで処理する経路（旧 L16）は外した）。SW が止められたら、サーバの再配送（リースの
  満了の 30 秒の後の push）で SW が起き直して確認をやり直す。**iPhone で SW が止められたとき、確認が最大 30 秒ほど遅れうる**
  （ジョブの締め切り 120 秒の中）。

  - ジョブの手順（claim・steps・complete・release）をサーバに送るのは **SW だけ**。確認ページはジョブの手順を送らず、Web
    Lock も持たない。ページがサーバに送るのは、状態を見るための `GET /v1/jobs/{id}/outcome` と、ほかの画面の操作だけ。
  - SW の中の排他: 同じジョブの push が重なっても一つだけが処理するよう、SW はジョブごとの Web Lock（`jobLockName(account, job)`
    = `rime-job:<account>:<job>`）を処理の間だけ持つ。**ロックを放した後、その試行は何も送らない**（メッセージも release も。
    後始末は一つの所有期間の中で共通の上限で行い、放す前に release の signal を失効させる）。
  - 期限: `deadline` はジョブの締め切り（push の `PushMessage::Job.deadline`、確認ページの URL）。補正した API の時刻で比べる。
    サーバの時刻が分からないときは端末の時計だけで claim を中断しない。署名器の ask の期限がジョブの締め切りより早ければ、
    その期限は「SW の待ちの終わり」（released）。`closed{expired}` はジョブの締め切りだけ。
  - メッセージ: ページ → SW: `approval.get`、`approval.decide{attempt}`。SW → ページ:
    `approval.pending{request, attempt}`、`approval.accepted{attempt}`（**署名器が判断を受け取った後**だけ）、
    `approval.released{attempt}`（SW の待ちの終わり、ジョブはまだ開いている）、`approval.closed{reason: decided|expired}`
    （ジョブの終わり）。`attempt` は SW の一回の試行（claim のリース）を識別する値で、ページは今表示しているフォームの
    attempt と合わないメッセージで状態を変えない（新しい `pending` は新しいフォームとして受ける）。SW が知らないジョブの
    `get`・`decide` には答えない。確認ページは同一オリジンの IndexedDB の一時ストアを通してやり取りする。
    開いたページの `get` に対し、実際に ask を待っている SW が要求を見て応答する。メモリ状態を失った SW の古いフォームを
    新しく開いたページに返さない。再配送では、新しい SW が新しい attempt と保留を保存する。判断は一致する attempt の
    所有者だけが受け取り、再配送の試行には持ち越さない。ページが以前の版なら BroadcastChannel `rime-approval` も使える。
    一時ストアには確認に必要な公開鍵・表示用情報・期限・権限だけを保存する。保持期限を過ぎた行は次の取得・保留の保存時に除く。
  - 完了の確かめ: ページは `accepted` を受けた後も、`closed` か `outcome` が completed/closed になるまで状態を見続ける
    （`outcome` の照会は締め切りまで間隔をあけて）。

  状態（SW の側）:

  | 状態           | 意味                                                          |
  | -------------- | ------------------------------------------------------------- |
  | S0 未処理      | ジョブは開いている。SW は処理していない（止められた後も含む） |
  | S1 SW 処理中   | SW がロックを持ち、claim して処理している                     |
  | S2 SW 確認待ち | SW が `ask` で利用者の判断を待ち、`pending` を出した          |
  | S4 完了        | ジョブが終わった（完了・締め切り・取り消し）                  |

  ページの表示の状態: `waiting`（詳細を待つ・SW の確認のやり直しを待つ）、`ready`（フォーム）、`submitted`（判断を送り、
  accepted を待つ）、`accepted`（受け付けた・処理中）、`done`（完了）、`closed{expired}`。
  `waiting` では、この端末で確認が始まるのを待つ。ほかにも現役のブラウザ端末があれば、その端末の通知も案内する。

  遷移:

  | #   | 状態   | 出来事                                                                                     | 次      | SW                                                                                             | ページ                                                                                                                                                              |
  | --- | ------ | ------------------------------------------------------------------------------------------ | ------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | U1  | S0     | push を受けた                                                                              | S1      | 一般通知 → ロック → claim。他端末のリースで競合したら、この端末の通知を閉じる（U6）            | —                                                                                                                                                                   |
  | U2  | 任意   | ページが開いた                                                                             | —       | 知っているジョブなら今の `pending` を返す                                                      | `get` を送る。`pending` が来れば `ready`、来なければ `waiting`（締め切りまで受け続け、`outcome` も見る）                                                            |
  | U3  | S1     | 判断が自動（allow / deny）                                                                 | S4      | 手順を進めて complete。`closed{decided}` を送ってからロックを放す                              | `done`                                                                                                                                                              |
  | U4  | S1     | 判断が ask                                                                                 | S2      | 通知、リースの延長、`pending{attempt}`                                                         | `ready`                                                                                                                                                             |
  | U5  | S2     | ページが `decide{attempt}` を送った                                                        | S1 → U3 | 署名器が判断を受け取ったら `accepted{attempt}`                                                 | `submitted` → `accepted`。成功の表示は `done` まで出さない                                                                                                          |
  | U6  | S1・S2 | リースの終わり・ask の期限、または他端末が有効なリースを持つ（ジョブは開いている）         | S0      | `released{attempt}`、必要なら上限つきの release、ロックの解放                                  | フォームを捨てて `waiting`。次の `pending` で `ready`                                                                                                               |
  | U7  | S1・S2 | ジョブの終わり（他の端末の完了・締め切り・取り消し。処理中のジョブ自身の応答だけを根拠に） | S4      | `closed{decided か expired}` を送ってからロックを放す                                          | `done` か `closed{expired}`                                                                                                                                         |
  | U8  | S1・S2 | ブラウザが SW を止めた                                                                     | S0      | （何も送れない。ロックは自動で解放。サーバのリースは 30 秒で切れ、再配送の push で U1 に戻る） | 何も来ない。`ready`・`submitted`・`accepted` のどれでも、締め切りまで受け続け `outcome` を見る。再配送の新しい `pending` で `ready`（「もう一度確認してください」） |
  | U9  | S0     | ページが `decide` を送ったが SW がもういない                                               | —       | —                                                                                              | 一定時間 `accepted` が来なければ `waiting` に戻る（送った判断を成功と見なさない）                                                                                   |
  | U10 | —      | ジョブの締め切りに達した（ページの側、補正した時刻）                                       | S4      | （U7）                                                                                         | `closed{expired}`、受信と `outcome` の照会をやめる                                                                                                                  |
  | U11 | S4     | 遅れた通知・遅れた push                                                                    | S4      | 締め切りを過ぎた push はジョブを開かない                                                       | 無視                                                                                                                                                                |
  | U12 | —      | ページを離れた・閉じた                                                                     | —       | （影響なし。SW は処理を続け、確認が要るなら通知が残る）                                        | 何も放す必要はない                                                                                                                                                  |
  | U13 | S1・S2 | ロックを放した後に後始末の通信や通知が遅れて戻った                                         | —       | **何も送らない**（release の signal は放す前に失効）                                           | —                                                                                                                                                                   |

  毎回の一般通知はジョブの tag で表示する。他端末が有効なリースを持つ claim の競合（`409 conflict` と `retry_after_ms`）では、自端末の通知だけを閉じる。

  補足（accepted の意味と「一回」の数え方）:

  - `accepted` は、SW が判断を署名器の待ちに渡したことを表す。署名器が期限とリースを確かめて判断を採用したことまでは
    保証しない（リース更新の失敗などで採用されないとき、判断は失われ、`released` の後の再配送で確認がやり直される）。
    そのため画面の「受け付けました」は処理中の表示で、成功は `done` まで出さず、受け付けた後でも再入力が要ることがある。
  - 順序は、後始末（release）の始まり方で二つに分かれる。放した後は何も送らない。
    - 打ち切り（ジョブ・ask のタイマー）が先: 終了の通知（`released`・`closed`）→ 後始末（上限つきの release）→
      所有期間の失効 → ロックの解放。
    - release が先（署名器の失敗など、署名器が自分で release に入る）: release の開始 → release が応答しなければ signal を
      失効 → `released` の通知と IndexedDB での保存 → ロックの解放 → 次の再配送の push で claim し直す。
      IndexedDB を使う場合は、開始から 3 秒で release を打ち切り、共通の 5 秒の上限まで終了の保存に使う。
  - 判断の記録と `complete` の「一回」は**論理の操作**として数える。同じ本文の `/complete` の再送（応答の喪失後）は冪等で、
    二回目の complete には当たらない。
  - `closed{decided}` は成功が確定したときだけ。claim などが `job_closed` を返して「終わった」ことしか分からないときは、
    処理中のジョブ自身の `GET /v1/jobs/{id}/outcome` で、`completed` なら `decided`、`closed`（完了せずに終わった）なら
    `expired` を出す。確かめられなければ `released`（ページが outcome を見続ける）。

  検証の方針: U1〜U13 の各行に試験があること。ジョブに対する判断の記録と complete は一回（ページはジョブの手順を一つも送らない）。
  U8（受理の後・記録の前に SW が止まる）で、再配送の後に同じ確認ページで利用者が判断し直せ、記録と complete が一回になること。
  U13 で、後始末の開始が遅れてもロックを放した後に release もメッセージも送られないこと。

- 必須の規則: 未知のクライアントの `connect` は `ask`（0 章のなりすまし対策）。`connect` の済んでいないクライアントの
  署名・ECDH の要求は拒否。`connect` の `secret` は端末が bunker URI を作るときに生成し、権限ログで端末間に共有し、一回だけ
  消費する（一意タグ、4.4.5）。**A で kind 24133 を署名しない・権限の範囲だけを署名するのは端末の責務**（サーバは ID しか
  見ない、2.2）。端末側の `rime_core::device::sign_event` がイベント全体から ID を作り、方針を検査する。
- NIP-04 の復号の失敗は種類を区別せず一つのエラー応答にする（パディングオラクル対策）。これは利用者間の DM の
  `nip04_encrypt`/`nip04_decrypt`（A）の話で、引き続き対応する。
- **NIP-46 のやりとりそのもの**（kind 24133 の `content`）が NIP-04 の形式で届いたら、**仕様違反として無視する**（エラー応答も
  返さない。9.2）。サーバのジョブ経路（U5）は、`content` が NIP-04 の形（`<base64>?iv=<base64>`）の要求をジョブにせず数えて
  捨てる（push しない）。端末も、復号できない・NIP-44 v2 でない `content` には何も応答しない。`rime_core` の B 用の API は
  NIP-44 だけ（今のまま）。
- 10 メソッド（[NIP-46](https://github.com/nostr-protocol/nips/blob/master/46.md)）:

| メソッド                          | サーバへの追加の手順           | 備考                                                                                     |
| --------------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------- |
| `connect`                         | なし                           | secret の照合（一回だけ消費）と承認。承認したら `session.begin`（C が既知になる、4.4.7） |
| `get_public_key`                  | なし                           | A を返す                                                                                 |
| `ping`                            | なし                           |                                                                                          |
| `sign_event`                      | `sign_user_event`（ID だけ）   | 端末がイベント全体から ID を作り方針を検査、署名をイベントに付けて結果に（4.4.3）        |
| `nip44_encrypt` / `nip44_decrypt` | `ecdh_partial`（相手）         | A の `_rpc` API                                                                          |
| `nip04_encrypt` / `nip04_decrypt` | `ecdh_partial`（相手）         | A の NIP-04                                                                              |
| `switch_relays`                   | `prepare_relays`（候補の一覧） | `ready` の一覧か `null` を返す。一覧なら `session.relays`（旧 Relay に応答、4.4.6）      |
| `logout`                          | なし                           | 権限ログに記録してから ack（`session.end = logout`。配送は止めない）                     |
| その他・将来のメソッド            | —                              | `error` 応答（unsupported）                                                              |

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

- 内蔵 Relay は kind 24133 だけを受け付け、保存せずライブ配信だけをする（PR #3、`docs/relay.md`）。クライアントは
  要求を送る前に応答を購読するので足りる。`relay_url` は `ServerInfo` に出し、bunker URI の既定の Relay にする。
- 外部 Relay にもつなぐ: bunker URI に外部 Relay を含めた場合や、`switch_relays` で端末が一覧を返した場合。一覧は端末が
  決めて（`SessionUpdate`）、ジョブ経路が `watch` に反映する。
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
- 検出できること: 片側だけのフィールド・バリアント・値、名前・タグの違い（最大形）、片側だけ必須にしたフィールド
  （最小形）、`null` の扱いの違い（負例）。
- 要求の認証の試験ベクトル: `packages/api-types/vectors/request-auth.json`（4.1）。
- 更新: `RIME_UPDATE_FIXTURES=1 pnpm --filter @rime/api-types test` で TS の例から書き直し、`just fix` で整形、
  `cargo test -p rime-api` で Rust 側を確認。認証のベクトルは
  `cargo test -p rime-api --test auth_vectors -- --ignored write_auth_vectors`。
