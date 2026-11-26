# 内蔵 NIP-46 Relay

`rime-server` は `/relay` で kind 24133 の WebSocket 中継と NIP-11 の情報を提供する。
開発時の URL は `ws://127.0.0.1:8080/relay`。

```sh
just serve
curl -H 'Accept: application/nostr+json' http://127.0.0.1:8080/relay
```

イベントの ID と署名を検証し、購読中のクライアントへ配信する。イベントは保存せず、
`REQ` に対して `EOSE` を送ってからライブ配信を始める。`limit` は保存済みイベントの
件数にだけ適用されるため、`limit: 0` でもライブ配信を受けられる。

## 設定

`RIME_RELAY_CONFIG` に JSON ファイルのパスを指定する。省略した項目には以下の既定値を使う。

```json
{
  "relay": {
    "policy": "open",
    "max_message_bytes": 65536,
    "max_connections": 128,
    "max_connections_per_ip": 16,
    "messages_per_second": 20,
    "max_pending_events": 256,
    "max_subscriptions": 16,
    "max_filters_per_request": 8,
    "idle_timeout_seconds": 300,
    "initial_command_timeout_seconds": 10,
    "write_timeout_seconds": 5,
    "signer_requests_per_second": 4,
    "signer_request_clock_skew_seconds": 600,
    "signer_replay_capacity": 65536
  },
  "signer_keys": []
}
```

- `open` は ID と署名が有効な kind 24133 を中継する。
- `signers_only` は、単一の `p` タグで登録済みの署名器 B を宛先に指定した要求と、B が署名した
  単一の `p` タグ付き応答を中継する。`signer_keys` に B の 64 桁の hex 公開鍵を列挙する。
  一覧が空なら起動時に警告を記録する。購読は公開で、通信内容の機密性は NIP-46 の暗号化で保護する。
- サイズ上限は WebSocket フレームと、断片化された場合を含むメッセージ全体に適用する。
  同時接続数には Relay 全体と TCP の送信元 IP ごとの上限を適用する。リバースプロキシ経由の
  接続はプロキシの IP で数える。プロキシ側でも利用者ごとの上限を適用し、Relay 側では
  プロキシの IP が使う枠を調整できる。Relay は転送元を示す HTTP ヘッダーを使わない。
- メッセージ頻度と購読数は接続ごと、filter 数は `REQ` ごとに数える。頻度の上限には 1 秒分の
  バーストを許容する。最初の超過メッセージは拒否し、連続して超過すると接続を閉じる。
- 有効な `REQ` または `EVENT` を最初のタイムアウト以内に送る。サーバは 30 秒またはアイドル
  タイムアウトの 3 分の 1 の短い方の間隔で Ping を送る。Ping に対応する Pong も生存の確認に
  使うため、購読後に受信だけするクライアントも接続を維持できる。
- 購読に一致したイベントだけを接続ごとのキューに積む。キューが満杯になった接続には可能なら
  `CLOSED` を送って閉じる。書き込みがタイムアウトした接続も閉じる。同じイベントが複数の
  購読 ID に一致した場合は、購読 ID ごとに 1 件を配信する。

## NIP-46 処理との接続

サーバ内かテストから `rime_server::router_with_relay` に B の検索を行う `SignerKeys` と
有界 `mpsc::Sender<RelayRequest>` を渡せる。検索にはメモリ上の公開鍵一覧を使う。
HTTP サーバには `into_make_service_with_connect_info::<SocketAddr>()` で TCP の接続元を渡す。

B 宛ての検証済みイベントを暗号文のまま渡す。ローカルの B が発行したイベントは応答として
扱い、宛先が別のローカル B でも内部キューに戻さない。現在のバイナリは設定ファイルから
B の固定一覧を読み込む。NIP-46 の受信処理は未接続。

内部キューへの投入には、署名済みの `created_at` の許容幅と、受け付けたイベント ID の
重複検査を適用する。イベント ID は `created_at` に許容幅を足した時刻までメモリに保持し、
記録枠が埋まった場合は期限前の ID を消さずに新着を拒否する。再起動をまたぐ要求 ID の再送対策、
復号とクライアントの認可は NIP-46 処理側が担う。

内部キューへの投入頻度は作者ごとに設定値、TCP 送信元 IP ごとにその 2 倍を上限とする。
処理中を含む同時要求数は作者ごとにキュー容量の 4 分の 1、IP ごとに 2 分の 1 を上限とする
（切り捨て、最低 1 件）。応答処理が終わったら `RelayRequest` を破棄して枠を返す。
受信キューが満杯または終了している場合は要求を拒否する。過負荷の累計は初回と 2 のべき乗に
達した時点で警告に記録する。
