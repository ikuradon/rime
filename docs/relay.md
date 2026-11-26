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

内蔵・外部 Relay を使う場合は、`ports::inbox` の送り側と `KnownClients` を
`relay::RelayHub::new` に渡し、内蔵 Relay にはそのハブの `router()` を使う。
`watch` は B の購読を追加し、解除時も他の watch が使う購読を維持する。内蔵と外部は
同じ有界キューとリプレイ記録を使う。受け取った `RelayRequest.relay` は最初に受け付けた経路を示す。
内蔵 Relay だけを使う `rime_server::router_with_relay` には B の検索を行う `SignerKeys` と
送り側を渡せる。検索にはいずれもメモリ上のスナップショットを使う。HTTP サーバには
`into_make_service_with_connect_info::<SocketAddr>()` で TCP の接続元を渡す。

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
受付済みの要求の再送には内蔵 Relay が `OK true "duplicate: signer request already accepted"`
を返す。受付済みの時点でキューに入っているので、再送はキューに積まず配信もしない。
B の応答や内部キューを経由しないイベントは同一 ID の再送もライブ配信する。
再起動をまたぐ要求 ID の再送対策、復号とクライアントの認可は NIP-46 処理側が担う。

内部キューは全体で `signer_requests_total_per_second` 件/秒（既定は 1,024 件）の
トークンバケットを共有する。1 秒分のバーストを許し、成功した投入だけがトークンを消費する。
接続が短時間に入れ替わっても同じバケットを使う。

ハブでは全体の頻度の半分を `KnownClients` が既知と答える B と C の組み合わせに予約する。
それぞれの枠は既定で 8 分の 1 を新しく活動するグループに取っておく。共有分を直近に受付の
あったグループで割り、未知の枠は送信元ごと、既知の枠は B ごとに配分する。
既知の各 B の中では C ごとに配分する。既知の送信元の上限は B と送信元の組み合わせで数える。

起動時に、全体の受付頻度と記録の保持時間から全体枠の下限を検査する。時刻が整数秒で
期限の境界を含む分と、蓄えていたトークンのバースト分に、それぞれ 1 秒の余裕を加える。
次の式を満たさない場合は、必要件数を表示して起動を終了する。

```text
signer_replay_capacity >= signer_requests_total_per_second * (signer_request_clock_skew_seconds + signer_request_future_skew_seconds + 2)
```

既定値で必要な枠は 677,888 件。リプレイ記録の期限判定は単調時間で進め、システム時計の
前進も反映する。システム時計が逆行しても、期限切れの ID が再び有効になることはない。

内部キューの継続的な投入頻度は作者ごとに `signer_requests_per_second`、送信元ごとにその 2 倍。
各バケットのバーストは秒間上限の 4 倍で、既定では作者 16 件、送信元 32 件。設定値が 1 のときは
1 秒分のバーストを許す。処理中を含む同時要求数は、未知の作者ごとにキュー容量の 4 分の 1、
送信元ごとに 2 分の 1 が上限。ハブでは未知の要求に使える枠をキュー容量の半分までとし、
既知の作者ごとは 8 分の 1、B ごとは 4 分の 1 が上限（切り捨て、最低 1 件）。
要求の処理が終わったら `RelayRequest` を破棄して枠を返す。
受信キューが満杯または終了している場合は要求を拒否する。過負荷の累計は初回と 2 のべき乗に
達した時点で警告に記録する。

## 外部 Relay

`RelayDestinationPolicy::from_env` は `RIME_RELAY_ALLOW` のカンマ区切りのホスト名または
`*.example.org` のようなパターンを読む。一覧に一致するホストは非公開アドレスへの解決も許可する。
IP リテラルを使う場合は一覧への明示が必要。 `RIME_RELAY_PUBLIC=1` を設定すると、一覧以外の
ホスト名にも、解決したすべてのアドレスが公開ユニキャストの場合に接続できる。
接続直前にも DNS を解決して検査し、検査済みアドレスに接続する。リダイレクトは追わない。

接続先は `wss://` のみで、ユーザー情報とフラグメントは不可。正規化・重複除去後、準備の候補は
最大 8 件、B ごとの外部接続は最大 16 件。ハブ全体の外部接続数は内蔵側とは独立に
`max_connections` で制限し、同じ URL の接続は共有する。

外部から受信した `EVENT` は、Relay が付けるメッセージの外枠を除いたイベント JSON に
`max_message_bytes` を適用する。超過したイベントは破棄して数え、同じ接続上の購読を続ける。
WebSocket 自体にも 1 MiB 以上の読み取り上限を設けており、これを超えた場合は接続を張り直す。
