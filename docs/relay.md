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
    "new_connections_per_source_per_second": 4,
    "trusted_proxies": [],
    "forwarded_header": "x_forwarded_for",
    "ipv6_prefix_length": 64,
    "messages_per_second": 20,
    "max_pending_events": 256,
    "max_subscriptions": 16,
    "max_filters_per_request": 8,
    "idle_timeout_seconds": 300,
    "initial_command_timeout_seconds": 10,
    "write_timeout_seconds": 5,
    "signer_requests_per_second": 4,
    "signer_requests_total_per_second": 1024,
    "signer_request_clock_skew_seconds": 600,
    "signer_request_future_skew_seconds": 60,
    "signer_replay_capacity": 1048576,
    "signer_replay_capacity_per_source": 4096
  },
  "signer_keys": []
}
```

- `open` は ID と署名が有効な kind 24133 を中継する。
- `signers_only` は、単一の `p` タグで登録済みの署名器 B を宛先に指定した要求と、B が署名した
  単一の `p` タグ付き応答を中継する。`signer_keys` に B の 64 桁の hex 公開鍵を列挙する。
  一覧が空なら起動時に警告を記録する。購読は公開で、通信内容の機密性は NIP-46 の暗号化で保護する。
- サイズ上限は WebSocket フレームと、断片化された場合を含むメッセージ全体に適用する。
  同時接続数には Relay 全体と送信元ごとの上限を適用する。IPv4 はアドレス単位、IPv6 は
  `ipv6_prefix_length`（0〜128、既定は 64）で指定したプレフィックス単位で数える。
  IPv4-mapped IPv6 アドレスは IPv4 として扱う。新規接続は送信元ごとに
  `new_connections_per_source_per_second` 件/秒までとし、1 秒分のバーストを許す。切断しても
  頻度の記録は残る。送信元の記録は最大 65,536 件で、バケットが満杯に戻った記録を定期的に破棄する。
- メッセージ頻度と購読数は接続ごと、filter 数は `REQ` ごとに数える。頻度の上限には 1 秒分の
  バーストを許容する。最初の超過メッセージは拒否し、連続して超過すると接続を閉じる。
- 有効な `REQ` または `EVENT` を最初のタイムアウト以内に送る。サーバは 30 秒またはアイドル
  タイムアウトの 3 分の 1 の短い方の間隔で Ping を送る。Ping に対応する Pong も生存の確認に
  使うため、購読後に受信だけするクライアントも接続を維持できる。
- 購読に一致したイベントだけを接続ごとのキューに積む。キューが満杯になった接続には可能なら
  `CLOSED` を送って閉じる。書き込みがタイムアウトした接続も閉じる。同じイベントが複数の
  購読 ID に一致した場合は、購読 ID ごとに 1 件を配信する。

## リバースプロキシ

`trusted_proxies` に、管理下のプロキシの IPv4 または IPv6 CIDR を指定する。TCP の接続元が
この一覧に含まれる場合だけ、`forwarded_header` で選んだ `X-Forwarded-For`
（`x_forwarded_for`）または `Forwarded`（`forwarded`）を右からたどり、最初の信頼外の
アドレスを採用する。IPv4-mapped IPv6 の範囲内に収まる CIDR（例 `::ffff:192.0.2.0/120`）は対応する IPv4
CIDR（`192.0.2.0/24`）に変換する。IPv4 の /8 未満、IPv6 の /32 未満の範囲では起動時に警告する。
既定では一覧が空のため、TCP の接続元を使う。選んだヘッダーがない場合、
信頼済みの区間から有効なアドレスを判定できない場合も TCP の接続元を使う。

各プロキシでは選んだヘッダーに実際の接続元を設定する。外部と接する最初のプロキシは
利用者から届いた同名ヘッダーを置き換え、後段のプロキシは接続元を末尾に追加する。
直接クライアントが接続に使うアドレス範囲は `trusted_proxies` から除く。
判定した送信元と IPv6 プレフィックスは WebSocket の接続枠と内部キューの受付枠で共用する。
[RFC 7239](https://www.rfc-editor.org/rfc/rfc7239.html)

## NIP-46 処理との接続

サーバ内かテストから `rime_server::router_with_relay` に B の検索を行う `SignerKeys` と
有界 `mpsc::Sender<RelayRequest>` を渡せる。検索にはメモリ上の公開鍵一覧を使う。
HTTP サーバには `into_make_service_with_connect_info::<SocketAddr>()` で TCP の接続元を渡す。

B 宛ての検証済みイベントを暗号文のまま渡す。ローカルの B が発行したイベントは応答として
扱い、宛先が別のローカル B でも内部キューに戻さない。現在のバイナリは設定ファイルから
B の固定一覧を読み込む。NIP-46 の受信処理は未接続。

内部キューへの投入には、署名済みの `created_at` の許容幅（既定で過去 600 秒、未来 60 秒）と
イベント ID の重複検査を適用する。ID は `created_at` に過去側の許容幅を足した時刻まで
メモリに保持する。記録枠には Relay 全体と送信元ごとの上限があり、いずれかが埋まると
期限前の ID を消さずに新着を拒否する。既定の全体枠は送信元ごとの枠の 256 倍で、記録は
受け付けた要求に応じてメモリに確保する。残りが全体枠の 8 分の 1（切り上げ）以下になると、残りの枠は
記録の少ない送信元を優先する。通常枠を記録中の送信元数に新規送信元 1 つ分を加えた数で
割った件数（切り捨て、最低 1 件）に達している送信元の新着を拒否する。
B の応答や内部キューを経由しないイベントは、
同一 ID の再送もライブ配信する。再起動をまたぐ要求 ID の再送対策、復号とクライアントの
認可は NIP-46 処理側が担う。

内部キューは全体で `signer_requests_total_per_second` 件/秒（既定は 1,024 件）の
トークンバケットを共有する。1 秒分のバーストを許し、成功した投入だけがトークンを消費する。
接続が短時間に入れ替わっても同じバケットを使う。

起動時に、全体の受付頻度と記録の保持時間から全体枠の下限を検査する。時刻が整数秒で
期限の境界を含む分と、蓄えていたトークンのバースト分に、それぞれ 1 秒の余裕を加える。
次の式を満たさない場合は、必要件数を表示して起動を終了する。

```text
signer_replay_capacity >= signer_requests_total_per_second * (signer_request_clock_skew_seconds + signer_request_future_skew_seconds + 2)
```

既定値で必要な枠は 677,888 件。リプレイ記録の期限判定は単調時間で進め、システム時計の
前進も反映する。システム時計が逆行しても、期限切れの ID が再び有効になることはない。

内部キューへの投入頻度は作者ごとに設定値、送信元ごとにその 2 倍を上限とする。
処理中を含む同時要求数は作者ごとにキュー容量の 4 分の 1、送信元ごとに 2 分の 1 を上限とする
（切り捨て、最低 1 件）。応答処理が終わったら `RelayRequest` を破棄して枠を返す。
受信キューが満杯または終了している場合は要求を拒否する。過負荷の累計は初回と 2 のべき乗に
達した時点で警告に記録する。
