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
    "messages_per_second": 20,
    "max_subscriptions": 16,
    "max_filters_per_request": 8,
    "idle_timeout_seconds": 300,
    "write_timeout_seconds": 5
  },
  "signer_keys": []
}
```

- `open` は ID と署名が有効な kind 24133 を中継する。
- `signers_only` は、単一の `p` タグで登録済みの署名器 B を宛先に指定した要求と、B が署名した
  単一の `p` タグ付き応答を中継する。`signer_keys` に B の 64 桁の hex 公開鍵を列挙する。
  購読は公開で、通信内容の機密性は NIP-46 の暗号化で保護する。
- サイズ上限は WebSocket フレームと、断片化された場合を含むメッセージ全体に適用する。
  同時接続数は Relay 全体、メッセージ頻度と購読数は接続ごと、filter 数は `REQ` ごとに数える。
- 頻度の上限には 1 秒分のバーストを許容し、超過時は接続を閉じる。受信が途絶えた接続や、
  書き込みがタイムアウトした接続も閉じる。ライブ配信に追いつけない接続には `CLOSED` を送る。

## NIP-46 処理との接続

サーバ内かテストから `rime_server::router_with_relay` に B の検索を行う `SignerKeys` と
有界 `mpsc::Sender<RelayRequest>` を渡せる。B 宛ての検証済みイベントを暗号文のまま渡し、
B が発行したイベントは宛先側の購読へ配信する。受信側は復号、要求の解釈、クライアントの
認可を行う。受信キューが満杯または終了している場合は、要求を拒否する。
現在のバイナリは設定ファイルから B の固定一覧を読み込む。NIP-46 の受信処理は未接続。
