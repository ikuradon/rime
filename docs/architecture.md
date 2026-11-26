# 境目の設計（部品・プロトコル・型・作業の分け方）

- ブランチ: `ikuradon/rime-boundary`（`main` = PR #2 マージ後から分岐）
- 目的: NIP-46 の処理、Web Push、WebApp の画面、Service Worker の自動署名、内蔵 Relay を別々のワーカーが並行して作れる
  よう、部品の境目を文書と型で決める。**後続のワーカーはこの文書だけ読めば作業を始められる**ことを目標にした（暗号の
  詳細は [`crypto-spike.md`](crypto-spike.md) と [`nsec-import.md`](nsec-import.md)）。
- この PR で入れたコード（中身の実装は最小限）:
  - `crates/rime-api`: WebApp とサーバ間の JSON の型（Rust、serde）。
  - `packages/api-types`: 同じ型の TypeScript 版と、ずれを検出するフィクスチャ（`packages/api-types/fixtures`）。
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
- サーバは「どのクライアント（公開鍵）がいつ要求したか」と、`sign_event` で署名したイベントの中身（A の署名の持ち分を
  作るのに要る）と、NIP-04/44 の相手の公開鍵（協調 ECDH に要る）を知る。要求・応答の平文と、NIP-04/44 の平文は知らない。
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

## 2. rime-core の公開 API

`rime_core::device`（端末が呼ぶ）と `rime_core::server`（サーバが呼ぶ）に入口を集めた（中身は既存モジュールの
再公開）。どちらの側も同じ crate をリンクする（cargo の feature で分けるのは後でよい）。

### 2.1 端末側（`rime_core::device`）

| 操作                 | 関数                                                                | 入力 → 出力                                                                   | 運ぶ API（4 章）                          |
| -------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ----------------------------------------- |
| 鍵生成（DKG）        | `dkg_part1/2/3`（`Role::Device`）                                   | → `Round1Package`、`Round2Package`（秘密）→ `PairShare`                       | `dkg_round1`・`dkg_round2`                |
| nsec の取り込み      | `import_nsec(Zeroizing<String>, account, enrollment_id, rng)`       | → `NsecImport { context, device, for_server }`                                | `import_shares`                           |
| 保存確認             | `store_and_respond` / `store_and_respond_async`                     | `PairShare`・保存先・`EnrollmentBinding`・`StorageChallenge` → `StorageCheck` | `storage_challenge`・`storage_check`      |
| 端末追加（D1）       | `reshare_device_start(old, ctx, server_commitment, known, rng)`     | → `ForNewDevice`（D2 へ封筒で）、`ForServer`（秘密、サーバへ）                | `reshare_contribution`                    |
| 端末追加（D2）       | `reshare_new_device_finish(expected_ctx, from_old, from_server)`    | → `PairShare`                                                                 | `NewDeviceBundle`                         |
| 署名                 | `commit`、`sign_event`、`aggregate`                                 | `Nonce`（一回限り）・`Commitment` → `SignatureShare` → `SignedEvent`          | `JobClaim`・`sign_user_event`・`complete` |
| 協調 ECDH            | `ecdh_complete(share, expected_peer, partial)`                      | DLEQ を検証して `SharedSecret`（用途付き）                                    | `JobClaim.signer_ecdh`・`ecdh_partial`    |
| NIP-44 / NIP-04      | `nip44::{encrypt,decrypt}_nip46`（B）、`_rpc`（A）、`nip04::*`（A） | `ConversationKey` / `SharedSecret` → 文字列                                   | —                                         |
| 保存した持ち分を開く | `PairShare::import_secret(bytes, purpose, group_key)`               |                                                                               | —                                         |

### 2.2 サーバ側（`rime_core::server`）

| 操作             | 関数                                                                                | 備考                                                                        |
| ---------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 鍵生成（DKG）    | `dkg_part1/2/3`（`Role::Server`）                                                   | 現状は `PairShare` を直接返す（保存確認を通らない。2.4 の U1-c）            |
| 取り込み         | `accept_import(account, enrollment_id, ForServerImport)`                            | → pending の `ServerEnrollment`                                             |
| 端末追加         | `reshare_commit(old, ctx, ledger, rng)` → `reshare_respond(old, state, ForServer)`  | → pending の `ServerEnrollment` と `ServerToNewDevice`（秘密、D2 へ）       |
| 保存確認・有効化 | `ServerEnrollment::{storage_challenge, activate, mark_stored, open_stored, revoke}` | 照会は `EnrollmentRegistry`（保存層が実装）                                 |
| 署名             | `commit`、`sign_event`、`aggregate`                                                 | B は kind 24133 だけ、A は 24133 以外だけ（コアの方針検査）                 |
| 協調 ECDH        | `ecdh_partial(share, peer, rng)`                                                    | 認証済みの端末の、そのジョブに結び付いた要求にだけ出す（オラクル対策、4.4） |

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

// 端末追加
function reshareStart(
  old: DeviceShare,
  ctx: EnrollmentContextJson,
  serverCommitment: Uint8Array,
  knownShares: string[],
): { forNewDevice: Uint8Array; forServer: Uint8Array };
function reshareFinish(
  expected: EnrollmentContextJson,
  fromOld: Uint8Array,
  fromServer: Uint8Array,
): DeviceShare;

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
  signRequest(r: RequestToSign): string;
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
  `EnrollmentContext`（JSON でもよい。D1 と D2 の照合に使う）。
- **U1-b サーバの永続形式**: `ServerEnrollment`（pending・active・revoked）、サーバの `PairShare`、**署名の nonce**
  （`Nonce` を「アカウント・組・用途・ジョブ ID・fence」に結び付けた暗号化前提の形式。読み込みは一回限りで、保存層は
  署名の前に消す）、保存確認の nonce。
- **U1-c DKG の保存確認**: DKG の結果も pending の `ServerEnrollment` にし、取り込み・再共有と同じ保存確認を通す
  （今は DKG だけ保存確認なしで使える）。
- **U1-d 端末間の封筒**（`channel`）: 端末鍵同士の ECDH の x 座標を IKM、`pairing_secret` を salt、
  `"rime/pair/v1" ‖ enrollment_id ‖ 送信者鍵 ‖ 受信者鍵` を info にした HKDF で会話鍵を作り、NIP-44 v2 と同じ形
  （ChaCha20 + HMAC-SHA256）で封をする。nip44 モジュールの用途別 API とは型で分ける（A・B の会話鍵と混ぜない）。
- **U1-e 端末鍵**（`device_key`）: 生成、書き出し・読み込み、要求の署名（4.1 の形式、BIP-340、タグ付きハッシュ）と
  検証。端末鍵は Nostr のイベントに署名する入口を持たない。
- **U1-f**（U5 と分担）`nip46` モジュール: 復号済みの要求 JSON の解釈（10 メソッドの型）と応答 JSON の組み立て。
  I/O なしの純粋な関数。

## 3. 端末の保存（IndexedDB）

- ストア: `shares`（キー = `PairId` の hex、値 = `export_secret` の出力）、`device_keys`（キー = アカウント ID）、
  `enrollments`（D1 の `δ` 等、登録 ID ごとに固定した寄与。終わったら消す）、`known_shares`（D1 が見たことのある端末
  検証点の追記型の控え）。
- `AsyncShareStore` の契約は `ShareStore` と同じ（`PairId` ごとのスロット、確定してから成功、同じ場所から読む、書いた値を
  キャッシュしない、削除しない）。残骸の掃除は一つの `readwrite` トランザクションの中の compare-and-delete（読んだ値が
  検査した値と同じときだけ消す）。復元できるかもしれない壊れた値は消さず退避する。有効な持ち分を消すのは失効の手順だけ。
- 有効化の直後に `navigator.storage.persist()` を要求し、復旧キットの作成を促す。

## 4. サーバと端末のプロトコル

### 4.1 共通

- **経路**: HTTPS（TLS）だけ。パスは `/v1/…`、本文は JSON（`rime-api` / `@rime/api-types` の型）、上限 64 KiB
  （`rime-core` のメッセージのデコード前にも長さを検査）。
- **端末の認証**（端末の通常の鍵）: すべての要求（`GET /v1/server` と `GET /healthz` を除く）に

  ```
  Authorization: Rime v1 key=<端末鍵 hex32>, ts=<Unix 秒>, nonce=<hex16>, sig=<hex64 バイト>
  ```

  `sig` は端末鍵による BIP-340 署名で、対象は
  `tagged_hash("rime/api/v1/request", origin, method, path_and_query, sha256(body), ts, nonce)`。サーバは
  `|now − ts| ≤ 60 秒`、`(key, nonce)` の再利用なし（120 秒保持）、鍵の状態（登録済み・未失効、または登録中の新端末で
  その登録の範囲の要求）を確かめる。NIP-98 にしなかったのは、端末鍵に Nostr のイベントを署名させないため（ドメイン分離）。
  セッショントークンは持たない（Service Worker が起きるたびに署名するだけで済む）。

- **サーバの認証**: TLS のオリジンだけ。端末はペアリング時の `PairingInvite.server` と同じオリジンにしか話さない。
- **エラー**: 2xx 以外は `ApiError { error: { code, message, retry_after_ms? } }`。端末は `code` だけで分岐する。

| `code`                | HTTP | 意味・端末の動き                                                                    |
| --------------------- | ---- | ----------------------------------------------------------------------------------- |
| `bad_request`         | 400  | 形式の誤り。直して送り直す（同じものは再送しない）                                  |
| `unauthorized`        | 401  | 署名・鍵・時刻のずれ・nonce の再利用。時刻を `GET /v1/server` で合わせて新しく署名  |
| `forbidden`           | 403  | 権限がない（別アカウント、失効した端末、登録範囲の外）                              |
| `not_found`           | 404  | ない（新端末の `NewDeviceBundle` がまだ、など）                                     |
| `conflict`            | 409  | 状態と合わない（手順の順番違い、他の端末がリース中）。`retry_after_ms` があれば待つ |
| `registration_closed` | 403  | `REGISTRATION=closed`、または `invite` で招待コードなし                             |
| `invite_invalid`      | 403  | 招待コードが無効・使用済み・期限切れ                                                |
| `enrollment_closed`   | 410  | 登録が取り消し・期限切れ・ソース組の失効                                            |
| `check_failed`        | 422  | コアの検査の失敗（証明、保存確認）。新しいチャレンジで再試行                        |
| `lease_lost`          | 409  | リースが切れた・他の端末に移った（古い fence）。そのジョブの結果は捨てる            |
| `job_closed`          | 410  | ジョブは応答済み・期限切れ                                                          |
| `rate_limited`        | 429  | `retry_after_ms` 待つ                                                               |
| `unavailable`         | 503  | 一時的。同じ要求を `retry_after_ms` 後に再送してよい                                |
| `internal`            | 500  | それ以外                                                                            |

- **再送**: 端末は通信の失敗・`unavailable` で**同じ本文**を新しい認証ヘッダーで再送してよい。サーバの各手順は冪等にする
  （同じ登録の同じ手順・同じリースの同じ完了には、保存済みの結果を返す）。条件を変えるときは新しい登録 ID・新しいリースで
  始める（`δ`・`ε` の固定、`crypto-spike.md` の本番要件）。

API の一覧:

| メソッドとパス                         | 誰が                     | 本文 → 応答                                      |
| -------------------------------------- | ------------------------ | ------------------------------------------------ |
| `GET /v1/server`                       | 誰でも（認証なし）       | → `ServerInfo`                                   |
| `POST /v1/accounts`                    | 新しい端末（鍵は未登録） | `CreateAccountRequest` → `CreateAccountResponse` |
| `GET /v1/devices`                      | 端末                     | → `DeviceList`                                   |
| `POST /v1/devices/{device_key}/revoke` | 端末                     | `{}` → `RevokeDeviceResponse`                    |
| `PUT` / `DELETE /v1/devices/self/push` | 端末                     | `PutPushSubscription` → 204                      |
| `GET /v1/devices/self/enrollments`     | 新しい端末（D2）         | → `PendingEnrollments`                           |
| `POST /v1/enrollments`                 | 端末（D1・最初の端末）   | `StartEnrollmentRequest` → `EnrollmentTicket`    |
| `POST /v1/enrollments/{id}/messages`   | 端末                     | `EnrollmentMessage` → `EnrollmentReply`          |
| `GET /v1/enrollments/{id}/new-device`  | 新しい端末（D2）         | → `NewDeviceBundle`                              |
| `POST /v1/jobs/{job_id}/claim`         | 端末                     | `JobClaimRequest` → `JobClaim`                   |
| `POST /v1/jobs/{job_id}/steps`         | リースを持つ端末         | `JobStep` → `JobStepReply`                       |
| `POST /v1/jobs/{job_id}/complete`      | リースを持つ端末         | `JobCompletion` → `JobCompleted`                 |
| `POST /v1/jobs/{job_id}/release`       | リースを持つ端末         | `JobRelease` → 204                               |
| `GET /relay`（WebSocket）              | Nostr クライアント       | NIP-01（kind 24133 のみ）                        |

### 4.2 アカウント作成と最初の鍵

```mermaid
sequenceDiagram
  autonumber
  participant D as 端末（WebApp + rime-wasm）
  participant S as rime-server
  D->>S: GET /v1/server
  S-->>D: ServerInfo（registration、vapid_public_key、relay_url、server_time）
  Note over D: 端末鍵を生成して IndexedDB へ
  D->>S: POST /v1/accounts（端末鍵で署名、invite_code）
  S-->>D: account_id（REGISTRATION の判定と招待コードの消費は同じトランザクション）
  loop A（user）と B（signer）
    D->>S: POST /v1/enrollments {kind: dkg, purpose}
    S-->>D: EnrollmentTicket（enrollment_id）
    D->>S: messages {dkg_round1}
    S-->>D: {dkg_round1: server_package}
    D->>S: messages {dkg_round2}（秘密）
    S-->>D: {dkg_round2: server_package}（秘密）
    Note over D,S: 双方 part3。サーバは pending（U1-c）
    D->>S: messages {storage_challenge}
    S-->>D: {storage_challenge}
    Note over D: store_and_respond_async（IndexedDB に書き、読み戻した値だけで回答）
    D->>S: messages {storage_check}
    Note over S: activate → 保存のトランザクション → mark_stored
    S-->>D: {active: pair_id}
  end
  Note over D: navigator.storage.persist()、復旧キットの作成を促す
```

nsec の取り込みは A の DKG の代わりに `{kind: import}` → `import_nsec` → `import_shares` → 保存確認。B は常に DKG。
取り込みの前に `nsec-import.md` 2 章の注意書きを出す。サーバは同じ A の二重登録を拒否する（A はサーバ全体で一意。
迷って決めたこと、9 章）。

### 4.3 Web Push の購読

- 端末は有効化の後に `PushManager.subscribe({ userVisibleOnly: true, applicationServerKey: vapid_public_key })` し、
  `PUT /v1/devices/self/push`。サーバは端末鍵ごとに購読を一つ持つ（置き換え）。購読が 404/410 になったら消す
  （`PushOutcome::Gone`）。端末は起動のたびに購読を確かめ、変わっていれば送り直す。
- 送る中身（`PushMessage`）は起こすための目印だけ（`job`・`enrollment`・`revoked`）。秘密も、端末がそのまま実行する
  内容も入れない。端末は必ず認証付きの API で取りに行く。
- `job` は TTL = 締め切りまで、Urgency `high`、Topic はジョブごと。iOS の Safari は push ごとに通知の表示を求める
  （表示しない push が続くと購読が止まる）ので、Service Worker は毎回通知を出す（自動署名でも「署名しました」等）。
  iOS での細部は iPhone 確認ページのワーカーの結果に従う。

### 4.4 NIP-46 の要求の処理（ジョブ、リースと fence）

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
  R->>S: RelayHub → Inbox（署名検証・重複排除済み）
  Note over S: ジョブを作る（job_id = H(account, event.id)）、締め切り = 今 + 120 秒
  S->>P: PushMessage{job}（アカウントの全ブラウザ端末へ）
  P-->>D1: push
  P-->>D2: push
  D1->>S: POST /jobs/{id}/claim
  Note over S: リース（fence = 1、30 秒）。D1 の組で<br/>B の ECDH 部分点、B と A の nonce を作り永続化
  S-->>D1: JobClaim
  D2->>S: POST /jobs/{id}/claim
  S-->>D2: 409 conflict（retry_after_ms = リースの残り）
  Note over D1: 要求イベントの検証 → 協調 ECDH（DLEQ 検証）→ 復号<br/>→ メソッドの解釈 → 権限判断（自動 / 利用者に確認）
  opt 利用者の確認待ち
    D1->>S: steps {renew_lease}
    S-->>D1: 延長したリース
  end
  opt nip04_* / nip44_*（A で相手 Q と）
    D1->>S: steps {ecdh_partial, peer: Q}
    S-->>D1: A の部分点（DLEQ 付き、ジョブにつき相手は一つ）
  end
  opt sign_event
    D1->>S: steps {sign_user_event, event, 端末の commitment と持ち分}
    Note over S: A の nonce を消してから自分の持ち分を作り、集約・検証
    S-->>D1: 署名済みイベント
  end
  Note over D1: 応答 JSON を作り NIP-44（B）で暗号化、B の持ち分で署名
  D1->>S: POST /jobs/{id}/complete
  Note over S: fence を照合、B の nonce を消して署名・集約・検証、ジョブを完了に
  S-->>D1: JobCompleted{event_id}
  S->>R: RelayHub.publish（内蔵 + そのクライアントの Relay）
  R->>C: 応答
```

リースと fence:

- ジョブの状態: `queued` → `leased(fence n)` → `completed` | `expired` | `cancelled`。永続化する（複数の HTTP 要求、
  再起動をまたぐ）。
- `claim`: `queued` か、リースが切れていれば新しいリース（`fence` を 1 増やす、既定 30 秒）。そのとき前のリースの nonce を
  消し、要求した端末の組で新しい B の ECDH 部分点と nonce（B 用と A 用を一つずつ）を作る。他の端末の有効なリースが
  あれば `conflict`（`retry_after_ms` = 残り）。締め切り（既定 120 秒）を過ぎたら `job_closed`。
- `steps`・`complete`・`release` は `(lease_id, fence)` が現在のもので、期限内のときだけ受け付ける。違えば
  `lease_lost`（端末はそのジョブの結果を捨てる。署名済みの A のイベントを持っていても送らない）。
- `renew_lease` は締め切りまで延長できる（利用者の確認待ち）。
- nonce: 署名の持ち分を作る**前に**、保存層から条件付きで取り出して消す（`fence` と状態を条件にした一つの
  トランザクション）。`sign_user_event` と `complete` はジョブにつき一回で、同じリースからの再送には保存した結果
  （署名済みイベント、`event_id`）を返す。
- `ecdh_partial` はジョブにつき相手一つ、端末の A の現役の組に対してだけ。レート制限と記録（オラクル対策）。
- 複数端末: 先に claim した端末が勝つ。リースが切れたら（端末が落ちた、通信が切れた）他の端末が claim でき、古い端末の
  後からの送信は fence で拒否される。端末が処理できないとき（権限の設定がない等）は `release` で返す。
- 端末側の重複排除: NIP-46 の要求 `id` をクライアントごとに覚え、同じ `id` の再送には同じ応答を作る（クライアントの再送で
  別のジョブになるため）。
- 応答の宛先: サーバは要求を読めないので、クライアントの Relay の一覧（`connect` の時の指定、`switch_relays`）は端末が
  `JobCompletion.session` で知らせる。サーバは一覧を（B の鍵とクライアントの公開鍵ごとに）保存し、`RelayHub::watch` に
  反映する。知らせが一度もないクライアントには、要求が届いた Relay に返す。

### 4.5 端末の追加（ペアリング、端末間の E2E 経路）

```mermaid
sequenceDiagram
  autonumber
  participant D2 as 新しい端末 D2
  participant D1 as 既存の端末 D1
  participant S as rime-server
  Note over D2: 端末鍵 k2 と pairing_secret p（32 バイト）を生成
  D2-->>D1: QR: rime-pair: + PairingInvite{server, device_key: K2, pairing_secret: p}（サーバを通らない）
  Note over D1: server が自分と同じか確認、利用者が追加を承認
  loop A と B
    D1->>S: POST /v1/enrollments {reshare, purpose, source_pair, new_device_key: K2, known_shares_digest}
    Note over S: 一覧をダイジェストと照合、reshare_commit（ε を先に拘束）
    S-->>D1: EnrollmentTicket{start: reshare{group_key, server_commitment, known_device_shares}}
    Note over D1: 一覧を自分の控えと照合（欠けていれば中止）、ctx を組み立て reshare_device_start
    D1->>S: messages {reshare_contribution: for_server（δ、秘密）, sealed_for_new_device}
    Note over D1: SealedBox = seal(k1 → K2, p, enrollment_id, ForNewDevice)
    Note over S: reshare_respond → pending、ServerToNewDevice
    S-->>D1: {accepted: pair_id}
  end
  D2->>S: GET /v1/devices/self/enrollments（k2 で署名）
  S-->>D2: PendingEnrollments
  loop A と B
    D2->>S: GET /v1/enrollments/{id}/new-device
    S-->>D2: NewDeviceBundle{sealed_from_source, from_server（ε・S'、秘密）}
    Note over D2: open（p で送り主を認証）→ ctx を確認（new_device_key = K2、enrollment_id）<br/>→ reshare_new_device_finish → 保存確認（4.2 と同じ）
  end
  Note over D2: 画面に「npub… のアカウントに追加されました」、push 購読
```

- `pairing_secret` は QR だけで渡るので、それで封をした箱を作れるのは QR を読んだ端末（D1）だけ。サーバは箱を読めず、
  別の箱にすり替えられない。D2 の鍵と登録 ID は D1 に QR で、`δ` はサーバに、`ε` は D2 にだけ渡る（`crypto-spike.md`
  4 章の前提 (a)(b)）。
- QR の有効期限は 10 分（D2 が `pairing_secret` を捨てる）。登録の期限は 15 分（`EnrollmentTicket.expires_at`）。
- サーバは K2 を「この登録の範囲だけ」の未登録端末として受け付ける（`GET /v1/devices/self/enrollments`、その登録 ID の
  `new-device` と `messages` の保存確認、push の購読）。両方の組が active になったら通常の端末にする。
- 一覧（既知の端末検証点）: D1 は `DeviceList` から作り、**自分がこれまでに見た検証点の控え（IndexedDB の
  `known_shares`、追記だけ）を欠かさず含む**ことを確かめる。サーバの台帳だけに頼らないための当面の策で、端末が署名する
  台帳は後の段階。
- 復旧キットの作成も同じ流れで、D2 の役を**別オリジンの専用ページ**（`kit.` のオリジン）で行う（`crypto-spike.md` 8 章）。
  保存確認の `AsyncShareStore` は「キットのファイルを書き出す → 利用者に読み込み直してもらう」で実装すると、実際の
  保存媒体からの読み戻しになる。

### 4.6 失効

```mermaid
sequenceDiagram
  autonumber
  participant D as 端末（操作する側）
  participant S as rime-server
  participant X as 失効させる端末
  D->>S: POST /v1/devices/{X の鍵}/revoke
  Note over S: 一つのトランザクションで: X の組を revoked（Registry）、ServerEnrollment::revoke、<br/>サーバ持ち分・その組の登録の δ・ε・pending を削除、X をソースとする未完了の登録を取り消し、<br/>X のリースを閉じる、X の端末鍵と push 購読を無効に
  S-->>D: RevokeDeviceResponse{revoked_pairs}
  S-->>X: PushMessage{revoked}（届けば X は持ち分を消す。届かなくても署名はもうできない）
```

- 子の組には連鎖しない（`crypto-spike.md` 5 章）。まとめて止めるときは端末ごとに失効させる。
- 失効は現役の端末ならどれからでもできる（自分自身も）。盗まれた端末が他の端末を失効させると使えなくなる（鍵は
  盗まれない）。復旧キットで戻せる。
- ログ・再試行キュー・バックアップに残る値の期限は保存層の文書で決める（`crypto-spike.md` の「削除」）。

### 4.7 復旧（全端末を失ったとき）

```mermaid
sequenceDiagram
  autonumber
  participant N as 新しいブラウザ
  participant K as キットのページ（別オリジン）
  participant S as rime-server
  N->>K: キットのファイルを読み込む（端末鍵 kk、A と B のキット持ち分）
  Note over K,N: K が D1（キットの組がソース、kk で認証）、N が D2（4.5 と同じ。QR の代わりに<br/>同じ端末の中で PairingInvite を渡す）
  K->>S: reshare（A と B）
  N->>S: 保存確認 → active
  N->>S: POST /v1/devices/{kk}/revoke（推奨: 使ったキットの組を失効）
  Note over N: 新しい復旧キットを作る（4.5 の最後）
```

キットも失っていれば復旧できない（サーバは半分しか持たない）。キットの読み込みは用途・公開鍵に加えて、サーバの
`DeviceList` でキットの組が現役か、どのアカウントのものかを照合する（古い世代・失効済みのキットを拒否する）。

## 5. 端末側の NIP-46 処理（U5 と U8 の境目）

- 流れ（Service Worker でも画面でも同じ部品、`apps/web/src/lib/signer/`）: push → `claim` → 要求イベントの検証
  （`id`・署名・`p` タグ = B・`pubkey` = クライアント）→ `ecdh_complete`（B）→ `nip44::decrypt_nip46` →
  `rime_core::nip46` で解釈 → **権限判断**（`apps/web/src/lib/policy/`）→ 必要な `steps` → 応答を作って `complete`。
- 権限判断の入口（U8 が実装、U7 が設定画面）:

  ```ts
  type Decision = { kind: "allow" } | { kind: "deny"; reason: string } | { kind: "ask" };
  decide(client: ClientRecord, request: Nip46Method): Decision;
  ```

  `ask` のとき Service Worker は通知を出してリースを延長し、利用者が通知から開いた確認ページ（iPhone 確認ページ）で
  決める。締め切りを過ぎたら何も送らない（`release`）。

- 必須の規則: 未知のクライアントの `connect` は `ask`（0 章のなりすまし対策）。`connect` の `secret` は端末が bunker URI
  を作るときに生成して覚える（サーバは知らない）。A で kind 24133 は署名しない（コアが拒否）。
- NIP-04 の復号の失敗は種類を区別せず一つのエラー応答にする（パディングオラクル対策）。
- 10 メソッドの一覧と各メソッドで使う手順:

| メソッド                          | サーバへの追加の手順   | 備考                                  |
| --------------------------------- | ---------------------- | ------------------------------------- |
| `connect`                         | なし                   | secret の照合と承認、`session.relays` |
| `get_public_key`                  | なし                   | A を返す                              |
| `ping`                            | なし                   |                                       |
| `sign_event`                      | `sign_user_event`      | 署名済みイベントを結果に              |
| `nip44_encrypt` / `nip44_decrypt` | `ecdh_partial`（相手） | A の `_rpc` API                       |
| `nip04_encrypt` / `nip04_decrypt` | `ecdh_partial`（相手） | A の NIP-04                           |
| `switch_relays`                   | なし                   | `session.relays`                      |
| その他・将来のメソッド            | —                      | `error` 応答（unsupported）           |

（NIP-46 の版によるメソッドの増減は U5 が確定させ、この表を更新する。）

## 6. サーバ内部の境目（内蔵 Relay・外部 Relay と NIP-46 ジョブ経路）

`crates/rime-server/src/ports.rs` に置いた:

- `RelayHub`（内蔵 Relay と外部 Relay のプールの両方を後ろに持つ。U6 が実装）
  - `watch(Watch { signer_key, external_relays, since })` / `unwatch(signer_key)`
  - `publish(event, targets) -> oneshot::Receiver<Vec<PublishOutcome>>`
- `Inbox`（`mpsc::Receiver<Inbound>`、有界）: ハブが kind 24133・`id` と署名の検証済み・監視中の B 宛て・イベント
  ID で重複排除済みのイベントを、届いた Relay（`RelayRef::BuiltIn` / `External(url)`）付きで渡す。満杯なら新しいものを
  捨てて数える（Relay を止めない）。
- `PushSender`（U4 が実装）: `send(device_key, PushMessage) -> oneshot::Receiver<PushOutcome>`。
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
  EX->>HUB: EVENT
  HUB->>J: Inbound（検証・重複排除済み）
  J->>J: ジョブを保存
  J->>PS: send(各端末, PushMessage::Job)
  API->>J: claim / steps / complete（保存層経由）
  J->>HUB: publish(応答, [BuiltIn, External…])
  HUB->>WS: 購読者へ配る
  HUB->>EX: EVENT
```

- 内蔵 Relay は kind 24133 だけを受け付け、保存せずライブ配信だけをする（PR #3、`docs/relay.md`）。クライアントは
  要求を送る前に応答を購読するので足りる。`relay_url` は `ServerInfo` に出し、bunker URI の既定の Relay にする。
- 外部 Relay にもつなぐ: bunker URI に外部 Relay を含めた場合や、クライアントが `connect` で別の Relay を指定した場合。
  外部 Relay の一覧は端末が決めて（`SessionUpdate`）、ジョブ経路が `watch` に反映する。
- 内蔵 Relay・外部 Relay どちらから来たかで処理は変えない（応答の宛先の既定にだけ使う）。
- PR #3（内蔵 Relay）との関係: #3 の `relay::SignerKeys`（B の検索）と `mpsc::Sender<RelayRequest>`（B 宛ての検証済み
  イベント）は、`RelayHub` の内蔵 Relay の半分にあたる。U6 は `RelayHub` の実装の中で、`watch`/`unwatch` を
  `SignerKeys` の登録に、`RelayRequest` を `Inbound`（`rime_api::NostrEvent` に変換、`RelayRef::BuiltIn`）に、
  `publish` の `BuiltIn` を内蔵 Relay の配信につなぎ、外部 Relay のプールを足す。NIP-46 のジョブ経路（U5）は
  `ports.rs` の型だけを見る。

## 7. 登録の有効・無効（`REGISTRATION`）

- `REGISTRATION=invite|open|closed`（`crates/rime-server/src/config.rs` の `registration`、未設定は `invite`。
  大文字や空白を含む値は起動エラー）。`ServerInfo.registration` で端末に知らせる。
- `config::admits(mode, invite_ok)` が `POST /v1/accounts` の可否を決める。招待コードの消費はアカウント作成と同じ
  トランザクション（U3）。招待コードの発行は管理者用のコマンド（`rime-server invite create`、U3）で、WebApp には
  出さない。
- 既存アカウントへの端末の追加・復旧はこの設定の対象外（`closed` でも使える）。

## 8. 作業単位（誰がどのファイルを触るか）

| 単位 | 内容                                                                                        | 触るファイル・モジュール                                                                                          | 依存                |
| ---- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------- |
| U0   | 境目（この PR）。型を変えるときは Rust・TS・フィクスチャを一つの PR で                      | `docs/architecture.md`、`crates/rime-api/**`、`packages/api-types/**`、`crates/rime-server/src/{ports,config}.rs` | —                   |
| U1   | rime-core の次段（2.4 の a〜f）                                                             | `crates/rime-core/src/**`（新規 `wire.rs`・`channel.rs`・`device_key.rs`・`persist.rs`・`nip46.rs`）              | —                   |
| U2   | rime-wasm の束縛（2.3）                                                                     | `crates/rime-wasm/**`                                                                                             | U1                  |
| U3   | サーバの API・認証・保存層・状態機械（登録・ジョブ・リース）・招待コード                    | `crates/rime-server/src/{api,auth,store,jobs}/**`、`main.rs`、`lib.rs` の router                                  | U1、U0              |
| U4   | Web Push（VAPID、RFC 8291、`PushSender` の実装、購読の保存）と端末側の購読                  | `crates/rime-server/src/push/**`、`apps/web/src/lib/push/**`                                                      | U0（U3 の保存層）   |
| U5   | NIP-46: サーバのジョブ経路（`Inbox` → ジョブ → push → 応答の公開）と端末の 10 メソッド      | `crates/rime-server/src/nip46/**`、`crates/rime-core/src/nip46.rs`、`apps/web/src/lib/signer/**`                  | U1、U2、U6 の trait |
| U6   | 内蔵 Relay（NIP-01 の WebSocket、kind 24133 のみ）と外部 Relay のプール = `RelayHub` の実装 | `crates/rime-server/src/relay/**`                                                                                 | U0（ports.rs）      |
| U7   | WebApp の画面（登録、取り込み、端末一覧・追加・失効、権限の設定、確認ページ）               | `apps/web/src/routes/**`、`apps/web/src/lib/ui/**`                                                                | U2、U3 の API       |
| U8   | Service Worker（push → 通知 → 自動署名）と権限判断                                          | `apps/web/src/service-worker/**`、`apps/web/src/lib/policy/**`                                                    | U5 の `signer`      |
| U9   | 端末の保存（IndexedDB の `JsShareStore`、端末鍵、compare-and-delete、`persist()`）          | `apps/web/src/lib/storage/**`                                                                                     | U2                  |
| U10  | 復旧キットのページ（別オリジン）                                                            | `apps/kit/**`（新規）                                                                                             | U2、U9              |

- `crates/rime-server/src/lib.rs` は U3・U4・U5・U6 が `mod` 行を足すので衝突しやすい。各自 1 行の追加に留める。
- `ports.rs` の trait を変えたいときは U0 の範囲として、使う側と実装する側の両方に知らせる。
- `apps/web` の中の分担は `lib/` の下のディレクトリで分ける。画面（U7）は `lib/signer`・`lib/storage`・`lib/push` を
  呼ぶだけにする。

## 9. 迷って決めたこと

| 論点                     | 決めたこと                                                                                   | 理由                                                                                        |
| ------------------------ | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| api-types の作り方       | **手で揃える**（Rust と TS を手書き）＋共有フィクスチャで双方向に検査                        | 生成器（ts-rs 等）の依存と、生成物を Oxfmt/Oxlint pedantic に通す手間を避ける。型は小さい   |
| `rime-core` のメッセージ | API では不透明な base64url。符号化は `rime-core` が持つ（U1-a）                              | 暗号の形式を変えても JSON の型が変わらない。JS が中身を解釈しない                           |
| 端末の認証               | 要求ごとに端末鍵で BIP-340 署名（タグ付きハッシュ）。トークンなし                            | Service Worker が状態なしで動ける。NIP-98 は端末鍵に Nostr のイベントを署名させるので避けた |
| 端末鍵の種類             | secp256k1（WebCrypto の非エクスポート鍵ではない）                                            | 再共有の文脈 `new_device_key` と封筒の ECDH が secp256k1 前提。保存は持ち分と同じ扱い       |
| NIP-46 の解釈            | 端末側（rime-core `nip46` + `apps/web/src/lib/signer`）                                      | サーバは要求を復号できない（0 章）                                                          |
| 1 往復で済ませる範囲     | claim の応答に B の ECDH 部分点と B・A の nonce commitment を入れる                          | `ping` 等は claim → complete の 1 往復。`sign_event` と NIP-04/44 は +1 往復                |
| 複数端末                 | 全端末に push、先に claim した端末にリース（30 秒、締め切り 120 秒）、fence で古い送信を拒否 | 端末の優先順位は持たない（後で足せる）                                                      |
| `REGISTRATION` の既定    | `invite`                                                                                     | セルフホストのサーバが知らないうちに公開されないように                                      |
| A の一意性               | 同じ A（取り込み）はサーバ全体で一つのアカウントだけ                                         | `nsec-import.md` 5 章の未決事項。重複は混乱しか生まない                                     |
| 新端末の登録 ID の知り方 | `GET /v1/devices/self/enrollments`（QR には入れない）                                        | QR は D2 が先に作るので、まだ ID がない                                                     |
| 保存層                   | U3 が決める。推奨は SQLite（WAL、単一プロセス）で、リース・nonce・状態遷移を一つの DB に     | セルフホストが主。複数インスタンスは行ロックのある DB に替える                              |
| ネイティブの非同期 trait | `AsyncShareStore` は `impl Future` を返す trait（`Send` を要求しない）                       | ブラウザの保存は単一スレッド。wasm-bindgen の future は `Send` でない                       |

## 10. 「本番に向けた要件」「次の段階の要件」の対応表

`crypto-spike.md` の「本番に向けた要件」「残る危険」と、`nsec-import.md` の「次にやること」「次の段階の要件（保存層）」
「残る危険」を、どの部品で満たすか。

| 要件（出典）                                                                        | 満たす部品                                                                                                               |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 登録 ID ごとに `ε`・`δ` を永続的に固定、再送は同じメッセージだけ（spike）           | U3（登録の行に `ServerCommitState` を保存、手順の冪等化）、U9（D1 の `enrollments` ストアに `δ` を固定）、4.1 の再送規則 |
| タイムアウト・並行・再送・クラッシュの負例テスト（spike）                           | U3                                                                                                                       |
| 寄与の秘匿は各当事者の一様な乱数（spike）                                           | U1（`OsRng`、wasm は `crypto.getRandomValues`）。コードで証明はできない                                                  |
| 一覧の完全性（認証済みの履歴）（spike）                                             | 当面: D1 の `known_shares` 控え（U9）とサーバの一覧の照合（4.5）。署名付き台帳は後の段階                                 |
| D1・D2 の E2E 認証、サーバによる端末鍵の認証、役割ごとの認可（spike）               | U1-d（封筒）、U1-e と U3（要求の署名、登録範囲だけの新端末）、4.5                                                        |
| 有効化・失効照会・サーバ持ち分の保存を一つのトランザクション（spike）               | U3（`EnrollmentRegistry` の照会をそのトランザクション内で）                                                              |
| 確定失敗時は pending から再開、確定後の応答喪失は `PairId` だけ（spike）            | U3、`EnrollmentReply::Active`                                                                                            |
| 複数インスタンスでの直列化（行ロック・条件付き更新）（spike）                       | U3（SQLite の単一書き込み。複数インスタンスにするとき行ロック）                                                          |
| `ServerEnrollment` の永続表現（spike）                                              | U1-b、U3                                                                                                                 |
| `PreparedActivation`・`storage_bytes` をログや応答に出さない（spike）               | U3（`rime-api` の秘密フィールドの doc、`B64` の `Debug` は長さだけ）                                                     |
| `MAX_KNOWN_SHARES` の上限と警告（spike）                                            | U3（上限に近づいたら `DeviceList` 取得時に警告）、U7（表示）                                                             |
| サービス層のテスト（クラッシュ、DB 失敗、有効化と失効の同時実行、復元）（spike）    | U3                                                                                                                       |
| 長さ・件数の上限をデコード前に（spike）                                             | U3（本文 64 KiB）、U1-a（各デコーダー）                                                                                  |
| 削除（サーバ持ち分・`δ`・`ε`・`r`・pending・ログ・バックアップ）（spike）           | U3（4.6 の失効トランザクション、保持期間の文書）                                                                         |
| 復旧キットの照合（組 ID・世代・失効）（spike）                                      | U10、U3（`DeviceList`）、4.7                                                                                             |
| サーバの署名 nonce の永続化と一回性（spike 危険）                                   | U1-b（結び付けた永続形式）、U3（署名の前に条件付きで取り出して消す、4.4）                                                |
| 協調 ECDH のオラクル（認証・レート制限・記録）（spike 危険）                        | U3（ジョブとリースに結び付け、相手は一つ、レート制限、記録）、4.4                                                        |
| NIP-04 のパディングオラクル（spike 危険）                                           | U5（端末側の復号失敗を一つの応答に）、5 章                                                                               |
| 端末側の持ち分は専用オリジン・CSP（spike 危険）                                     | U7・U8（WebApp のオリジンを秘密用に、LP は別オリジン、CSP）                                                              |
| 復旧キットの信頼境界（別オリジン）（spike 8 章）                                    | U10（`apps/kit`、別オリジン）                                                                                            |
| 通信形式・E2E 経路・要求 ID の照合（spike 次 3）                                    | この PR（JSON の型、4 章）、U1-a・U1-d、U5（NIP-46 の要求 `id`）                                                         |
| rime-wasm に取り込みと保存確認の束縛（nsec 次 1）                                   | U2（2.3、nsec の入口は `importNsec` 一つ）                                                                               |
| IndexedDB の `ShareStore`、非同期版、`persist()`（nsec 次 2）                       | この PR（`AsyncShareStore`・`store_and_respond_async`）、U9                                                              |
| `ForServerImport`・`StorageChallenge`・`StorageCheck` のシリアライズ（nsec 次 3）   | U1-a（バイト列）、この PR（`import_shares`・`storage_challenge`・`storage_check` の運び方）                              |
| チャレンジ nonce の永続化、失敗回数の制限、取り込みの方針（nsec 次 4）              | U1-b、U3（登録 ID ごとのレート制限と上限での取り消し、A の一意性、9 章）                                                 |
| 取り込みの注意書きと入力欄の要件（nsec 次 5）                                       | U7                                                                                                                       |
| 中断した書き込みの掃除、compare-and-delete、壊れた値を自動で消さない（nsec 保存層） | U9（3 章）                                                                                                               |
| 有効な持ち分を消すのは失効の手順だけ（nsec 保存層）                                 | U9、U7（失効の画面）、`PushMessage::Revoked`                                                                             |
| `ForServerImport` の `s` の送信経路（nsec 危険）                                    | TLS ＋ 要求の署名（4.1）。サーバは当事者なので E2E は不要                                                                |
| 保存の永続性（ITP の追い出し）（nsec 危険）                                         | U9（`persist()`）、U7（有効化直後の復旧キット作成）                                                                      |
| DKG の組も保存確認（この PR で見つけた抜け）                                        | U1-c                                                                                                                     |

## 11. 型のずれの検出（api-types）

- Rust: `crates/rime-api`（`deny_unknown_fields`、省略可能なフィールドは `null` でなく省略）。サーバはこれを使う。
- TS: `packages/api-types/src/*.ts`（同じ名前・同じ形）。WebApp と Service Worker はこれを使う。
- フィクスチャ: `packages/api-types/fixtures/*.json`。`<型>.json`、共用体は `<型>.<タグ>.json`、文字列の列挙は
  `<型>.json` に全値の配列。
  - TS（`packages/api-types/test/fixtures.test.ts`）: 型付きの例（`satisfies`。共用体は全バリアント、列挙は全値が
    型で強制される）がフィクスチャと一致し、例のないフィクスチャがないこと。
  - Rust（`crates/rime-api/tests/fixtures.rs`）: 全フィクスチャが名前の型でパースでき（未知のフィールドは拒否）、同じ
    JSON に戻ること。全バリアント・全値にフィクスチャがあること（網羅的な `match` なので、バリアントを足すと一覧を
    直すまでコンパイルが通らない）。チェックしていないフィクスチャがないこと。
- 検出できること: 片側だけのフィールド（必須・省略可能とも、フィクスチャに入っていれば）、片側だけのバリアント・値、
  名前・タグの違い。**規則: フィクスチャは省略可能なフィールドもすべて埋める**（埋めないと、片側だけにある省略可能な
  フィールドは見逃す）。
- 更新: `RIME_UPDATE_FIXTURES=1 pnpm --filter @rime/api-types test` で TS の例から書き直し、`just fix` で整形、
  `cargo test -p rime-api` で Rust 側を確認。
