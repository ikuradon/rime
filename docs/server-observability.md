# 開発・検証用のサーバー観測

| 環境変数            | 既定                 | 設定                                                                                    |
| ------------------- | -------------------- | --------------------------------------------------------------------------------------- |
| `RIME_METRICS`      | 無効                 | `1` で `GET /metrics` 専用リスナーを起動。空欄または `0` で無効。                       |
| `RIME_METRICS_ADDR` | `127.0.0.1:9090`     | メトリクス有効時の待ち受け。IPv4 または IPv6 のループバックアドレスとポートのみを指定。 |
| `RIME_JSON_LOGS`    | 無効（テキストログ） | `1` で標準出力を JSON Lines に変更。空欄または `0` でテキスト。                         |
| `RIME_SENTRY_DSN`   | 未設定（送信無効）   | HTTPS の Sentry DSN。空欄で無効。                                                       |

公開リスナー `RIME_ADDR` に `/metrics` のルートはない。Alloy はサーバーと同じネットワーク名前空間でループバックをスクレイプし、
公開プロキシにはメトリクス専用ポートを登録しない。

実際の設定はサーバープロセスの環境、またはリポジトリ直下の gitignore 済み `.env.observability` に置く。
`.env.example` には変数名のみを収録している。次は Bash でローカルの開発サーバーを起動する例。

```sh
umask 077
set -a
. ./.env.observability
set +a
RIME_METRICS=1 RIME_JSON_LOGS=1 just serve > rime-data/server-observability.jsonl
```

ログファイルの親ディレクトリは事前に作成する。既存の API 設定は [SQLite 保存層の起動設定](server-storage.md#起動) を参照。

## メトリクス

Prometheus text 0.0.4 形式。ヒストグラムには `le` の固定バケットラベル（0.05、0.1、0.25、0.5、
1、2、5、10、30、60、120、300、600、3600、+Inf 秒）と `_sum`、`_count` が付く。

| メトリクス                              | 種類         | 追加ラベル                                   | 計測点                                                                                                                                     |
| --------------------------------------- | ------------ | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `rime_job_push_to_claim_seconds`        | ヒストグラム | なし                                         | ジョブの最初の Web Push POST 開始から、その後最初に確定した lease まで。                                                                   |
| `rime_job_claim_to_publish_seconds`     | ヒストグラム | なし                                         | Push 後の最初の lease から、Relay が受理し outbox の削除が確定するまで。                                                                   |
| `rime_job_push_to_publish_seconds`      | ヒストグラム | なし                                         | ジョブの最初の Web Push POST 開始から最初の公開確認まで。                                                                                  |
| `rime_job_automatic_wait_seconds`       | ヒストグラム | なし                                         | 承認待ちを経ずに完了した shared ジョブの最初の Web Push POST 開始から最初の lease まで。                                                   |
| `rime_job_approval_wait_seconds`        | ヒストグラム | なし                                         | 保存された承認待ちの開始から完了・期限切れ・取り消しまで。再度待ち状態を保存した場合は最後の開始時刻を使う。                               |
| `rime_job_approval_waits_started_total` | カウンター   | なし                                         | 初めて承認待ちに入ったジョブの累計。                                                                                                       |
| `rime_jobs_completed_total`             | カウンター   | `mode="automatic"`、`"approval"`、`"legacy"` | 応答を確定した受信ジョブの累計。shared では承認待ちを経由したかどうかで分類。legacy では端末側の承認を分類できない。                       |
| `rime_job_leases_expired_total`         | カウンター   | なし                                         | 失効した lease を保守・別 claim などで閉じた回数。                                                                                         |
| `rime_relay_connections`                | ゲージ       | `direction="inbound"` または `"outbound"`    | 接続中の内蔵 Relay の WebSocket と外部 Relay への WebSocket の本数。                                                                       |
| `rime_errors_total`                     | カウンター   | `type`                                       | 固定種別は `api_unavailable`、`api_internal`、`job_storage`、`job_publish`、`push_delivery`、`relay_connect`、`server`、`panic`、`other`。 |

Push から公開までの相関はプロセス内で、ジョブ単位・単調時計で測る。最初に専用の HTTP 接続へ
POST を渡した時点を使うため、Push サービスの受理・端末の受信時刻とは異なる。複数端末、再送、
複数 Relay を同じジョブのサンプルに重複計上しない。相関情報は各段階で最大 8192 件、対象は
Push 開始から 90 分未満とする。上限に達した場合と、プロセスをまたいだ場合は相関サンプルを欠くことがある。
ID・入力・ネットワークアドレスはスクレイプに含まれない。

## ログと Sentry の除去

サーバーのログは `RUST_LOG`（既定 `info`）でレベルを選ぶ。既定とメトリクスだけを有効にした場合は、
従来のログ本文、パニックフック、起動エラーの詳細を使う。`RIME_JSON_LOGS=1` または `RIME_SENTRY_DSN` を
設定すると、ログ・パニック・起動エラーの出力に除去を適用する。JSON を選んだ場合の構造化ログを示す。

```json
{
  "timestamp_unix_ms": 1780000000000,
  "level": "INFO",
  "module": "rime_server::observability",
  "line": 271,
  "event": "server_listening",
  "addr": "127.0.0.1:8080"
}
```

除去の有効時は、時刻、レベル、Rust モジュールと行番号、定義済みの `event` または `error_type` に、次の二つを加えて
ログ行を生成する。スパンは出さない。Sentry だけを有効にした場合も、この内容をテキストで出力する。

- `message`: ログの本文。サーバーのログの本文はすべて固定の文で、値を埋め込んだ本文がないことを試験で確かめている。
  URL、アドレス、ホスト名、鍵のような長い語を含む本文は、念のため出さない。
- `fields`: 名前で許可した項目だけ（`observability/fields.rs` の `SHOWN`）。`category`、`count`、`device`、`dropped`、
  `expired_deliveries`、`failures`、`intent`、`job_id`、`job_ids`（先頭 20 件）、`kind`、`reason`、`seconds`、`sqlite_code`、
  `sqlite_extended_code`、`status`、`total`。許可していない名前の項目は隠す。後から増えた項目も同じ。`cidr`（アドレス）と
  `error`（自由な文）は許可していない。許可した項目でも、値が普通の語や数でなければ出さない。

```json
{
  "timestamp_unix_ms": 1780000000000,
  "level": "WARN",
  "module": "rime_server::api::error",
  "line": 17,
  "message": "API storage operation failed",
  "fields": { "category": "sqlite", "sqlite_code": "DiskFull", "sqlite_extended_code": 13 }
}
```

Web Push の配信に失敗するたびに、`push_delivery_failed` を一行出す（再試行の失敗も一行ずつ）。既定のテキストログにも出る。`fields.kind` は次のどれか。
`fields.device` は端末の公開鍵の先頭 8 桁、`fields.job_id` はジョブの通知のときだけ付く。

| `kind`        | 意味                                                                       |
| ------------- | -------------------------------------------------------------------------- |
| `timeout`     | 時間内（順番待ちも含めて全体で 10 秒）に接続できない、または応答がない     |
| `connection`  | 接続できない、または途中で切れた                                           |
| `http_status` | Push サービスが拒否または混雑を返した。`fields.status` にその値            |
| `dns`         | Push サービスの名前を引けない                                              |
| `destination` | 許可していない送信先                                                       |
| `request`     | 送る要求を作れない                                                         |
| `storage`     | 購読の読み取りや送る直前の確認で失敗した。その間に購読が変わった場合も含む |

購読の endpoint と Push サービスのホスト名は出さない。404 と 410 は購読の終了として扱い、失敗には数えない。

起動通知の `addr` は、サーバー自身のリスナーから取得した実際の待ち受けアドレス。テキスト形式では
`rime-server listening addr=127.0.0.1:8080` と出力する。クライアントの接続元 IP や転送ヘッダーは出力しない。
Sentry はアプリケーションの失敗と Rust のパニックを、固定の例外型だけで分類する。パニックフックは
元のパニック文字列を出力しない。ログレベルの設定と Sentry へのエラー送信は独立している。
送信はエラー型ごとに連続する 60 秒で最大 1 件、全型を合わせて連続する 60 秒で最大 6 件。
メトリクスのエラー数は送信制限にかかった分も計上する。

復旧ログの公開が保留に移ると `log_repair_publication_held`、副 DB に試行を記録できないと
`log_repair_attempt_unrecorded` を出す。対応する `rime_errors_total` の型は `log_repair_held` と
`log_repair_unrecorded`。対象アカウント ID はサーバー停止中の `rime-server repair status` のローカル出力で確認する。

Sentry の自動連携と `send_default_pii` は無効。Sentry の独立した Hub を使い、`before_send` は
許可された例外型から新しいイベントを生成する。送出するイベントは SDK が生成する識別子、
時刻、レベルと例外型だけで、ホスト名、リクエスト、ユーザー、任意のタグ、パンくず、
例外メッセージ、スタックなどは捨てる。HTTPS の送信先は `RIME_SENTRY_DSN` から取り、
プロキシ環境変数とリダイレクトは使わない。

端末の持ち分・鍵、`nsec`、復旧キット、nonce、イベントの中身や `content`、
NIP-44/04 の平文や暗号文、bunker URI の secret と券、招待コード、セッショントークン、
Push 購読の endpoint や鍵、クライアントの接続元 IP はメトリクス、除去済みログ、Sentry に含めない。
Alloy のログ収集には `RIME_JSON_LOGS=1` のデーモンの標準出力を使う。既定のローカル診断出力や
招待を作成する管理コマンドの出力はオペレーターが確認する。

## Alloy で Mimir と Loki に送る

Mimir/Loki の書き込み URL と認証情報は Alloy プロセスの環境、または gitignore 済みの
`.env.alloy` に設定する。URL の例は `https://mimir.example.invalid/api/v1/push` と
`https://loki.example.invalid/loki/api/v1/push`。以下は Bearer 認証で、アドレス由来の
`instance` とファイルの絶対パス由来の `filename` を転送ラベルに使わない設定例。

```alloy
prometheus.scrape "rime" {
  targets = [{ "__address__" = "127.0.0.1:9090", "instance" = "rime-dev" }]
  forward_to = [prometheus.relabel.rime.receiver]
}

prometheus.relabel "rime" {
  forward_to = [prometheus.remote_write.mimir.receiver]
  rule {
    source_labels = ["__name__"]
    regex         = "rime_.*"
    action        = "keep"
  }
}

prometheus.remote_write "mimir" {
  endpoint {
    url = sys.env("ALLOY_MIMIR_URL")
    authorization {
      type        = "Bearer"
      credentials = sys.env("ALLOY_MIMIR_BEARER_TOKEN")
    }
  }
}

loki.source.file "rime" {
  targets = [{ "__path__" = "/path/to/rime-data/server-observability.jsonl", "service" = "rime-server" }]
  forward_to = [loki.relabel.rime.receiver]
}

loki.relabel "rime" {
  forward_to = [loki.write.remote.receiver]
  rule {
    regex  = "service"
    action = "labelkeep"
  }
}

loki.write "remote" {
  endpoint {
    url = sys.env("ALLOY_LOKI_URL")
    authorization {
      type        = "Bearer"
      credentials = sys.env("ALLOY_LOKI_BEARER_TOKEN")
    }
  }
}
```

サーバーはメトリクスの HTTP 応答と JSON Lines の標準出力を提供し、Mimir/Loki の
接続と認証は Alloy が担当する。別の互換コレクターでも同じ形式を利用できる。
設定の詳細は [Grafana Alloy のリファレンス](https://grafana.com/docs/alloy/latest/reference/components/) を参照。
