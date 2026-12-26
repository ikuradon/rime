# iPhone 実機テスト（Rime 本体）: ロック中に Push を受けて署名まで完了するか

`docs/ios-probe.md` の確認用 PWA（`apps/ios-probe`）の次の段階。今度は**使い捨てではなく Rime 本体**（`rime-server` と
`apps/web` の WebApp）を iPhone に入れ、**画面ロック中に Push で起こされた Service Worker が、NIP-46 の
`sign_event` に署名して Nostr クライアントに返すところまで**を確かめる。実機の操作と判定は試験の担当者（このリポジトリの管理者）が行う。

読み手は試験の担当者。この手順だけで、PC の準備から結果の記録まで進められるように書いた。

> **この文書の状態**: WebApp の画面（P9）・Service Worker（P8）・復旧キット（P10b）は `main` にマージ済み。
> 手順 1〜9 の基本の試験は **`main` の `5a44ca2`** の状態を PC で実行して確かめた。次の実機の再テスト（**C6**。BUG-1 と承認待ち）の
> 節と、手順 1・2 の shared ビルド・観測の設定は、**`main` の `e649c4a`**（I3a・I3c・F2・I5・I5b・I4b サーバ・O1・O2 を含む）の
> コードと docs に合わせてあり、コマンドと設定名は同じ `main` で実在を確かめた（iPhone での実行は未実施）。確認ページ・通知・
> 期限の説明は `docs/architecture.md` の 5 章（状態表 v2、U1〜U13）に合わせてある。`main` がさらに進んだら、末尾の
> 「`main` が進んだときに見直す所」を見る。

## 始める前に（試験の担当者の判断が要るもの）

次の 3 つは、この手順の**前提**で、手順の中では行わない。担当者が決め、必要な承認が出てから手順 1 に進む。

1. **iPhone から届く HTTPS の経路**（トンネルなどの外部公開）。どれを使うかを決める。選び方は `docs/ios-probe.md` の
   「iPhone に出す: トンネルの選び方」と同じ（Tailscale Funnel が推奨、アカウントなしなら cloudflared の quick tunnel）。
   - **WebApp・API・内蔵 Relay を 1 つの https オリジンで出す**（この手順の前提）。経路は PC の `127.0.0.1:8090`（手順 2 の
     プロキシ）を向ける。Relay は `wss://<host>/relay` で、同じ経路の WebSocket として届く必要がある。
   - **I6 C6 では、復旧キットを別の HTTPS オリジンで出す。** キットの経路は PC の `127.0.0.1:8091` の静的配信を向ける。
   - **二つの URL は先に決める**。両アプリのビルドとサーバの設定に入れるために、手順 2 のトンネルを先に張ってから手順 1 に戻る。
     旧保存からの更新を試す間は、同じ二つの URL を保つ。複数日にわたる試験では固定 URL の経路を使う。
   - **Rime 本体の API が外から見える**（使い捨ての確認用ではない）。下の「公開される範囲」を読むこと。
2. **本物の Apple の Push サービスを使うこと**。rime-server が `web.push.apple.com` に実際に送る（これがこの試験の
   本題）。PC では実際の Push サービスへ送っていない（下の「PC で確かめた範囲」）。
3. **使い捨てのアカウントで行うこと**。本物の鍵や既存の nsec は使わない。登録では「新しい鍵を作る」を選ぶ（完全な鍵は
   どこにも作られない）。

承認がなければ、手順 1 のビルドとテストまでは PC だけでできるが、手順 2 のトンネルと手順 4 以降は行わない。

### 公開される範囲

トンネルを開いている間、インターネットから `https://<host>/` の WebApp、`/v1/*` の API、`/relay` が見える。
I6 C6 の二つ目のトンネルはキットの静的なビルドを配信する。キットの API 呼出しは WebApp 側の HTTPS オリジンに届く。

- 登録は**招待制**（`REGISTRATION` の既定が `invite`）。招待コードは 24 時間有効で 1 回しか使えない。コードを知らない人は
  アカウントを作れない。`REGISTRATION=open` にしないこと。
- API は端末の署名つきリクエストを要求し、Relay は登録済みの署名鍵宛て以外の要求を受けない設計（`docs/relay.md`）。
- 同一オリジンのプロキシは `127.0.0.1`（loopback）にしか bind しない。ほかのアドレスを指定すると起動しない。
  トンネルだけが入口になる。
- **観測つきの WebApp のビルドは、公開のトンネルに載せない**。観測つきのバンドルには Web 用の DSN が入り、プロキシは認証なしで
  `apps/web/build` の静的ファイルをそのまま返す（招待制は静的ファイルには効かない）。quick tunnel・Funnel のように URL に到達できる
  第三者がいる経路では、観測なしの shared ビルドを使い、`rime-obs.json` も作らない。詳しくは手順 1 の「観測の設定」の最初の分岐。
- 試験が済んだらトンネルとサーバを止め、データを消す（「後片付け」）。

## 確かめること

**次の実機の再テスト（C6）は、手順 5 の次の「C6 再テスト」の節の T0〜T10**（BUG-1 の通知のタップ、承認待ちと復元、冷たい起動の
初回の遅れ、通知が積もらないこと、二台での承認、QR での端末の追加、診断の導線。各項目に、観測で何を見るかを添えてある）。
下の表は、基本の試験（手順 4〜9）の問い。

| #   | 問い                                                                                                                       | 見る所                         |
| --- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| 1   | iPhone の Rime（ホーム画面に追加した PWA）に登録し、通知を許可し、Push の購読をサーバに登録できるか                        | 手順 4                         |
| 2   | 初回の接続（`connect`）を、通知 →確認ページで承認して完了できるか（ロックしていない状態）                                  | 手順 5                         |
| 3   | **ロック中**に `sign_event`（事前に許可した kind 1）が Push で届き、署名され、クライアントに返るか。署名は正しいか。何秒か | 手順 7（本番）                 |
| 4   | 失敗の形（届かない・時間切れ・拒否）を、どの段階か切り分けられるか                                                         | 手順 8、「うまくいかないとき」 |
| 5   | ロック画面の通知が一般の文言だけで、詳細（クライアント名・権限）や `auth_url` が出ないか                                   | 手順 5・7 でロック画面を見る   |

流れ: クライアント（PC のスクリプト）→ 内蔵 Relay（`/relay`）→ rime-server がジョブを作る → Web Push（Apple）→ iPhone の
Service Worker が起きる → 端末の持ち分とサーバの持ち分で署名（2-of-2）→ サーバが署名済みの応答を Relay に出す → クライアント。
**iPhone が Relay に直接つなぐことはない**（Relay への接続はサーバと PC のクライアント）。iPhone が要るのは、HTTPS の
WebApp と API（同一オリジン）と、Apple の Push だけ。

**ロック中の試験は、事前に許可した要求だけを使う。** `sign_event` は、接続のときに許可した kind（この手順では 1）の
署名だけが自動で通る。ロック中に利用者へ確認を求める流れ（`ask`）は、確認ページを開く必要があるので、この試験の対象に
しない（ロックしていないときに `connect` で 1 回だけ通す）。確認が要る要求にはクライアントは最大 120 秒待つ。`auth_url` は
Rime は出さない（この手順の方針）。

## 手順

### 1. ビルドと設定（PC）

**どのコードをビルドするか**: 最新の `main`（C6 の再テストは `e649c4a` 以降。#69 を含む）を使う:

```sh
git fetch origin
git switch --detach origin/main
git merge-base --is-ancestor e649c4a HEAD && echo "main e649c4a included"
git grep -n "NOTICE_ASK" apps/web/src/lib/worker/notice.ts | head -1   # SW の通知が入っている
git grep -n "VITE_RIME_JOB_PROTOCOL" apps/web/src/lib/api/protocol.ts  # shared のビルドの印（C6）
git grep -n "PUBLIC_RIME_OBS_BUILD" apps/web/vite.config.ts            # 観測のビルドの印（C6）
```

以降の手順は、すべてこのリポジトリのルートで行う。結果を報告するときは `git rev-parse --short HEAD` も添える。

```sh
mise install && just install
wasm-pack build crates/rime-wasm --target web --release --locked    # WebApp が使う署名コア
cargo build -p rime-server --locked                                 # 速度を見るなら --release（未確認）
```

手順 2 で確保した二つの HTTPS オリジンを設定する。例は試験担当者の URL に置き換え、末尾の `/` やパスは付けない。

```sh
export RIME_ORIGIN=https://rime-web.example.invalid
export RIME_KIT_ORIGIN=https://rime-kit.example.invalid
export PUBLIC_RIME_WEB_ORIGIN="$RIME_ORIGIN"
export PUBLIC_RIME_KIT_ORIGIN="$RIME_KIT_ORIGIN"
```

WebApp とキットを同じ revision・同じ二つのオリジンでビルドする。**I6 C6 は shared**（`VITE_RIME_JOB_PROTOCOL=2` と
`RIME_JOB_PROTOCOL=shared` の組）。オリジンを変えたら両方をビルドし直す。

```sh
VITE_RIME_JOB_PROTOCOL=2 pnpm --filter @rime/web build
VITE_RIME_JOB_PROTOCOL=2 pnpm --filter @rime/kit build
```

Web の観測を有効にする場合は、WebApp にだけ下の「観測の設定（C6 再テスト）」のビルドを使う。キットは上のコマンドでビルドする。
API 1 の基本の試験（手順 4〜9）を行う場合は、両ビルドを `VITE_RIME_JOB_PROTOCOL=1`、サーバを `RIME_JOB_PROTOCOL=legacy` にそろえる。

サーバの設定。**試行ごとに新しい専用のディレクトリを作る**（既存の試験データのマスター鍵を上書きしない。データは
使い捨ての場所に。`/tmp` は小さいので使わない）。環境変数は `env.sh` に書き出して、あとで同じ設定を読み直せるようにする:

```sh
T=$(mktemp -d "$HOME/rime-iphone-test.XXXXXX") && export T && chmod 700 "$T"
(umask 077; openssl rand -out "$T/master.key" 32)
(umask 077; cat > "$T/env.sh" <<EOF
export RIME_DATA_DIR='$T/data'
export RIME_MASTER_KEY_FILE='$T/master.key'
export RIME_VAPID_PRIVATE_KEY_FILE='$T/vapid.key'
export RIME_ORIGIN='$RIME_ORIGIN'
export RIME_PUBLIC_ORIGIN='$RIME_ORIGIN'
export RIME_KIT_ORIGIN='$RIME_KIT_ORIGIN'
export PUBLIC_RIME_WEB_ORIGIN='$RIME_ORIGIN'
export PUBLIC_RIME_KIT_ORIGIN='$RIME_KIT_ORIGIN'
export RIME_RELAY_URL='wss://${RIME_ORIGIN#https://}/relay'
export RIME_JOB_PROTOCOL='shared'
EOF
)
. "$T/env.sh"
VAPID=$(target/debug/rime-server vapid generate) \
  && echo "export RIME_VAPID_PUBLIC_KEY='$VAPID'" >> "$T/env.sh" && . "$T/env.sh" \
  && echo "VAPID ok"                                  # 失敗したら "VAPID ok" は出ない。先へ進まない
target/debug/rime-server invite create                # 招待コード（24 時間・1 回限り）を控える
```

`vapid generate` は既存の鍵ファイルがあると失敗する（上書きしない）。**手順 1 のこの部分は 1 回だけ**実行する。

**中断して再開するとき**（シェルを閉じた、サーバを止めた、など）: 同じ `$T` をそのまま使い、設定だけ読み直す。
上の `mktemp`・`openssl`・`vapid generate` は**もう実行しない**（マスター鍵やデータが壊れる）:

```sh
export T=$HOME/rime-iphone-test.XXXXXX     # 自分のディレクトリ名に置き換える（ls -d ~/rime-iphone-test.* で分かる）
. "$T/env.sh" && echo "$RIME_ORIGIN"          # 手順 3 の curl が使う。URL が表示されること
```

`RIME_JOB_PROTOCOL=shared` は、サーバと管理コマンド（`invite create` など）に同じ値を渡す。I6 C6 の旧保存の試行では、下の
「I6 C6 の配信と復旧」の手順に従って同じ試験ストアを使う。

招待コードは新しく作る場合だけ `invite create`（サーバを止めた状態で。データディレクトリの排他ロック）。使い切った・期限が切れた
コードは無効。`RIME_PUBLIC_ORIGIN` は https でなければサーバが起動しない（確認済み。`http://127.0.0.1` では拒否される）。

### 観測の設定（C6 再テスト）

C6 では、iPhone の SW とページの計測を Sentry に、サーバのメトリクスを Grafana の Mimir に、サーバの JSON ログを Loki に送る
（開発・検証用。既定ではどれも送らない。詳細は [web-observability.md](web-observability.md)・
[server-observability.md](server-observability.md)）。**値（DSN・URL・トークン）は Luca が用意し、ファイルに置く。この文書・チャット・
PR・コミットに値を書かない**。ファイルは、リポジトリ直下に置く（`.env.*` は gitignore 済みで、置いてよいのは名前だけの `.env.example`）。

**最初の分岐: Web の観測（Sentry。iPhone の SW とページ）を使うか。ここを先に決める。決まるまでの既定は「Web の観測なし」。**

- **既定（経路が未決定、または公開のトンネル）**: **Web の観測なし**。観測つきのビルドを作らない・配らない。`.env.web-observability` は要らない。
  WebApp は、上の「WebApp をビルドする」の shared ビルド（`VITE_RIME_JOB_PROTOCOL=2` だけ）を使い、`rime-obs.json` も作らない。
  **表 B の Sentry の列、T0 の Sentry と `controlled` の確認、TU の Sentry の根拠は、すべて未実施**と記録する（診断の画面と PC の結果が根拠）。
  ビルドの最後の検査（`scripts/check-observability-bundle.mjs`）が、出力に `sentry` と `rime-obs.json` が無いことを確かめる。
- **アクセスを制限した、承認済みの経路**（URL に到達できるのがオーナーの端末と Luca だけで、第三者が取得できない経路）が決まり、承認が出たときだけ、
  観測つきの WebApp のビルドを使える。どの経路が条件を満たすかは、試験の担当者が決める（この文書は特定の経路の保証をしない）。
- **サーバの観測（メトリクスと JSON ログ → Alloy → Mimir・Loki）は、どちらの分岐でも使える**。ループバックだけで、トンネルには出ない。
  Web の観測を使わなくても、準備の条件（`rime-obs.json` など）には影響しない。

| ファイル（リポジトリ直下）                | 名前                                                                                       | 値を決める人                                             | 使う所                     |
| ----------------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------- | -------------------------- |
| `.env.web-observability`                  | `PUBLIC_RIME_OBS_BUILD`（`1`）、`PUBLIC_RIME_OBS_SENTRY_DSN`                               | `PUBLIC_RIME_OBS_BUILD` は固定。DSN（Web 用）は **Luca** | WebApp のビルド            |
| `.env.observability`                      | `RIME_SENTRY_DSN`（サーバ用）。`RIME_METRICS`・`RIME_METRICS_ADDR`・`RIME_JSON_LOGS`       | DSN は **Luca**。ほかは下の起動コマンドが指定する        | rime-server の起動         |
| `.env.alloy`                              | `ALLOY_MIMIR_URL`、`ALLOY_MIMIR_BEARER_TOKEN`、`ALLOY_LOKI_URL`、`ALLOY_LOKI_BEARER_TOKEN` | **Luca**（Grafana の書き込み先と認証）                   | Alloy の起動               |
| ビルド後の `apps/web/build/rime-obs.json` | `{"enabled":true,"environment":"iphone"}`                                                  | 固定（下のコマンドで作る）                               | 実行時のスイッチ（iPhone） |

Luca が設定する欄は、上の表の **サーバ用 DSN と Alloy の 4 つ**（Web 用の DSN は、上の分岐で Web の観測を使うと決まったときだけ。
別のプロジェクトでも同じでもよい）。`.env.web-observability` の行と `rime-obs.json` の行は、その場合だけ使う。Sentry の
プロジェクトは、IP アドレスを保存しない設定（Prevent Storing of IP Addresses）にしておく。

ファイルがそろっているかを、値を表示せずに確かめる:

```sh
for f in .env.observability .env.alloy; do [ -f "$f" ] && echo "$f ok" || echo "$f MISSING"; done
grep -q '^RIME_SENTRY_DSN=.' .env.observability && echo "server dsn set"
grep -q '^ALLOY_MIMIR_URL=.' .env.alloy && grep -q '^ALLOY_LOKI_URL=.' .env.alloy && echo "alloy urls set"
chmod 600 .env.observability .env.alloy
# Web の観測を使うと決まったときだけ（既定では不要）:
[ -f .env.web-observability ] && grep -q '^PUBLIC_RIME_OBS_SENTRY_DSN=.' .env.web-observability && echo "web dsn set" && chmod 600 .env.web-observability
```

観測つきの WebApp をビルドする（上の分岐で Web の観測を使うと決まったときだけ。上の WebApp のビルドの代わり。**shared 用**。`( )` の中だけで読み込み、
ほかのビルドに値を残さない）。`rime-obs.json` を作るまで iPhone は何も送らない:

```sh
( set -a; . ./.env.web-observability; set +a
  VITE_RIME_JOB_PROTOCOL=2 PUBLIC_RIME_WEB_ORIGIN="$RIME_ORIGIN" PUBLIC_RIME_KIT_ORIGIN="$RIME_KIT_ORIGIN" \
    pnpm --filter @rime/web build )
printf '{"enabled":true,"environment":"iphone"}' > apps/web/build/rime-obs.json
ls apps/web/build/rime-obs-files.json    # 観測つきのビルドだけにある
```

TU（legacy。後述）では、Web の観測は使わない（上の shared 固定のコマンドを legacy のサーバと組み合わせない）。
ビルドの出力には DSN が入る。`apps/web/build` は、DSN を知ってよい人（オーナーと Luca）だけに使い、公開のトンネル・公開のサーバには載せない。
同じ `apps/web/build` を、観測なしのビルドに作り直すときは、先に `rm -rf apps/web/build` で消してから、観測なしのビルドを実行する。

サーバの起動と Alloy は手順 2。ログの取り込みのために、サーバの標準出力は `$T/server-observability.jsonl` に書く。
`.env.observability` と `.env.alloy` が無い（サーバの観測も使わない）場合は、手順 2 の「観測なし」のサーバの起動を使う。

### 2. 起動（PC）

ターミナル 1: rime-server（`. "$T/env.sh"` を読んだシェルで）。**観測なし**（基本の試験）:

```sh
target/debug/rime-server              # "rime-server listening addr=127.0.0.1:8080"
```

**観測あり**（C6。メトリクスは `127.0.0.1:9090/metrics`。公開のポートには出ない）。`RIME_JSON_LOGS=1` のログは JSON Lines
（`"event":"server_listening"`）で、`tee` で画面とファイルの両方に出す。**新しいシェルでは、先に `$T` を手順 1 の再開用コマンドで
設定する**（空のままだと `/server-observability.jsonl` に書こうとする）。メトリクスのアドレスは、Alloy と T0 が使う 9090 に**起動コマンドで固定**する
（`.env.observability` に別の値があっても、この指定が勝つ）:

全体を 1 つのサブシェルに入れる。前提の確認や設定ファイルの読み込みに失敗したら、そこで `exit 1` して、サーバを起動しない
（そのまま貼り付けても、失敗の後の行は実行されない）:

```sh
( set -eo pipefail
  export T=$HOME/rime-iphone-test.XXXXXX     # 手順 1 の「中断して再開するとき」と同じ（自分のディレクトリ名に置き換える）
  [ -d "$T" ] && [ -f "$T/env.sh" ] || { echo "STOP: T が違う（$T/env.sh が無い）"; exit 1; }
  [ -f ./.env.observability ] || { echo "STOP: .env.observability が無い"; exit 1; }
  . "$T/env.sh"
  umask 077; set -a; . ./.env.observability; set +a
  RIME_METRICS=1 RIME_METRICS_ADDR=127.0.0.1:9090 RIME_JSON_LOGS=1 \
    target/debug/rime-server | tee "$T/server-observability.jsonl" )
```

ターミナル 2: 同一オリジンのプロキシ。`rime-server` は WebApp の静的ファイルを配らない。`packages/crypto-interop/tools/rime-origin.ts` が
1 つのポートで、`/v1/*`・`/healthz`・`/relay`（`/relay/` と WebSocket を含む）を rime-server へ、それ以外を `apps/web/build` に流す
（存在しない拡張子なしのパス、たとえば `/confirm` は `index.html` に落とす）。`127.0.0.1` だけで待ち受け、`--listen` と `--upstream` は loopback 以外を指定すると起動しない。`/` で始まらない・
`//` や `\` を含むリクエスト先は 400 で拒否する。HTML には `Cache-Control: no-store` を付ける（理由は
[server-storage.md](server-storage.md#アプリのファイルのキャッシュ)）。

```sh
node packages/crypto-interop/tools/rime-origin.ts          # http://127.0.0.1:8090（--listen / --upstream / --root で変えられる）
```

ターミナル 3: WebApp・API・Relay の HTTPS トンネルを `127.0.0.1:8090` に向ける:

```sh
tailscale funnel --bg 8090                       # Tailscale Funnel（初回は管理画面で HTTPS と Funnel を有効にする）
# または
cloudflared tunnel --url http://127.0.0.1:8090   # cloudflared（出た URL が RIME_ORIGIN。先にこれを張ってから手順 1 に戻る）
```

I6 C6 のキットは、別のターミナルで二つ目のトンネルを始める。出た HTTPS オリジンを手順 1 の `RIME_KIT_ORIGIN` に使う。
固定 URL を使う場合も、WebApp とキットには異なる HTTPS オリジンを割り当てる。

```sh
cloudflared tunnel --url http://127.0.0.1:8091
```

手順 1 でビルドした後、さらに別のターミナルでキットを静的配信する。配信対象は `apps/kit/build`。

```sh
python3 -m http.server 8091 --bind 127.0.0.1 --directory apps/kit/build
```

観測を使う場合の別ターミナル（Alloy。リポジトリ外のツールで、この文書は Alloy の起動を確かめていない）: **リポジトリのルートで**、
先に `$T` を設定する（新しいシェルには手順 1 の値が伝わらない。空のままだと `/alloy.alloy` を作ろうとする）。Alloy の設定は
[server-observability.md](server-observability.md) の `alloy` のコードブロックを、ログのパスだけ置き換えて使う。Alloy が
`127.0.0.1:9090` をスクレイプし、`$T/server-observability.jsonl` を読んで Mimir と Loki に送る:

全体を 1 つのサブシェルに入れ、失敗したらそこで止める（設定の生成に失敗した設定ファイルで Alloy を起動しない）:

````sh
( set -eo pipefail
  export T=$HOME/rime-iphone-test.XXXXXX     # 手順 1 の「中断して再開するとき」と同じ（自分のディレクトリ名に置き換える）
  [ -d "$T" ] && [ -f "$T/env.sh" ] || { echo "STOP: T が違う（$T/env.sh が無い）"; exit 1; }
  [ -f ./.env.alloy ] || { echo "STOP: .env.alloy が無い"; exit 1; }
  . "$T/env.sh"
  awk '/^```alloy$/{f=1;next} /^```$/{f=0} f' docs/server-observability.md \
    | sed "s#/path/to/rime-data/server-observability.jsonl#$T/server-observability.jsonl#" > "$T/alloy.alloy"
  [ -s "$T/alloy.alloy" ] || { echo "STOP: alloy.alloy が空"; exit 1; }
  set -a; . ./.env.alloy; set +a
  alloy run "$T/alloy.alloy" )
````

> vite の `preview` ではなく小さなプロキシにした理由: `apps/web/vite.config.ts` のプロキシは `/v1` だけで `/relay`
> がなく、`preview` はトンネルのホスト名を拒否する設定が要る。製品の設定を変えずに済ませるため。

### 3. 経路の確認（PC から。iPhone に触る前）

```sh
curl -s  $RIME_ORIGIN/v1/server                  # JSON。"relay_url" が wss://<host>/relay で、"registration":"invite"
curl -sI $RIME_ORIGIN/ | head -1                 # HTTP/2 200（または 1.1 200）
curl -sI $RIME_ORIGIN/confirm | grep -i '^cache-control'                  # cache-control: no-store
curl -s -i --http1.1 -H 'Upgrade: websocket' -H 'Connection: Upgrade' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' --max-time 3 $RIME_ORIGIN/relay | head -1   # 101 Switching Protocols
```

C6（shared・観測）では、あと 2 つ確かめる（URL は `$RIME_ORIGIN`）:

```sh
curl -s $RIME_ORIGIN/v1/server | grep -o '"api_version":[0-9]*'   # "api_version":2（shared のサーバ）
curl -s $RIME_ORIGIN/rime-obs.json                                 # {"enabled":true,"environment":"iphone"}（Web の観測を使うときだけ。既定では確かめない）
```

4 つとも通ること。**4 つめ（WebSocket。HTTP/2 では Upgrade が使えないので `--http1.1` を付けている）が通らなければ先へ進まない**（トンネルが WebSocket を通さない。クライアントの
`connect` が必ず時間切れになる）。Tailscale Funnel と cloudflared が `/relay` の WebSocket を通すかは**未確認**（実際に
トンネルを張って確かめていない）。

I6 C6 ではキットの HTTPS 配信と、キットのオリジンから WebApp 側の API を使えることも確かめる。下の二つが終了コード 0 になることを確認する。

```sh
curl -fsS -o /dev/null "$RIME_KIT_ORIGIN/"
curl -fsS -o /dev/null -D - -X OPTIONS "$RIME_ORIGIN/v1/server" \
  -H "Origin: $RIME_KIT_ORIGIN" -H 'Access-Control-Request-Method: GET' \
  -H 'Access-Control-Request-Headers: x-rime-protocol' |
  tr -d '\r' | grep -qixF "Access-Control-Allow-Origin: $RIME_KIT_ORIGIN"
```

### 4. iPhone: 追加・登録・通知

1. iPhone（iOS / iPadOS 18.5 以降。対象より古い版では「この iOS では使えません」の案内が出る）の **Safari** で `$RIME_ORIGIN/` を開く（証明書が信頼されること。警告が出たら止める）。
   起動時の検査は Safari または iOS / iPadOS の版が分かるときは 18.5 を下限とする。版が分からないときは
   `Notification.prototype.navigate` の有無で判定し、判定に必要な情報が取れなければ「この iOS では使えません」を表示する。
   対応を確認でき、Safari のタブで Push の機能だけが不足するときは、ホーム画面への追加を案内する。
   ただし Safari のタブでも、キットで復旧するための「端末の復旧」と「端末」の画面だけは開ける。ほかの画面はホーム画面への
   追加を案内する。タブでは SW を登録せず、通知・署名・下のメニューは使えない。
2. 共有ボタン →「ホーム画面に追加」。**ホーム画面のアイコンから**開き直す（Safari のタブのままだと Push は使えない）。
3. 登録: ホームの「はじめて使う」から **アカウントの登録**。**「新しい鍵を作る」**、端末の名前（例 `iphone`）、
   招待コードを入れて「登録する」。
4. 「復旧キットを作って」の案内が出たら、署名だけの試験では「あとで」でよい。I6 C6 では下の「I6 C6 の配信と復旧」に従ってキットを作る。保存データの保護
   （persist）の警告が出ても、そのまま続ける。ただし出た内容は記録する（IndexedDB が消える条件に関わる）。
5. ホームの「通知」の**「通知を有効にする」**を押し、iOS の許可を求められたら許可する（ボタンを押した直後でないと
   許可を求められない）。「通知は有効です」に変われば購読の登録まで済んでいる。

### iPhone だけで復旧キットを作る・使う（t514）

ホーム画面の Rime と Safari のタブを行き来して、キットを一つ作り、そのキットで一度復旧する。試験用のアカウントだけを使う。

1. ホーム画面の Rime で「端末」→「復旧キット」を開く。キットのページのアドレスが全部見えること、キットのページが Rime の
   上に重なって開くリンクが無いことを確かめ、「アドレスをコピー」を押す。
2. Safari に貼り付けて開き、「最初のキットを作る・作り直す」→「コードをコピー」。Rime に戻り、「端末を追加する」で種類を
   「復旧キット」にして貼り付け、「追加する」を押す。
3. 追加のシートを閉じ、一覧の上に「復旧キットを作成中です。」が出ることを確かめる。ホームへ移ってから「端末」に戻り、
   同じ文と「作成中のキットを開く」がまた出ることを確かめる。
4. **やめる。** Safari のタブを閉じる。Rime の「作成中のキットを開く」→「このキットをやめる」で終える。一覧からそのキットが
   消えることを確かめ、手順 1 と 2 をもう一度行う（クリップボードに残っているのは前のコードで、アドレスではない）。すぐに
   新しいコードを追加できること。
5. **作る。** 数分以内に Safari へ戻り、「ファイルの作成へ進む」→「新しいキットを保存」で「ファイル」に保存し、「保存した
   ファイル」で同じファイルを選ぶ。「「端末」のページに戻ってください」と出たら Rime に戻り、「復旧キットが有効になりました」を待つ。
   Safari に戻り、「新しいキットを確認しました。」を確かめる。「権限ログを確認できませんでした」と出たら「権限ログをもう一度
   確認する」を押し、そのことを記録する。
6. **使う。** 端末登録が入っていない Safari のタブでキットのページを開き、手順 5 のファイルを選んで「復旧を開始」を押す。
   「このブラウザを復旧しました。」と、キット側の完了を確かめる。
7. それぞれの画面を離れていた時間、Safari のタブが読み込み直されたか、出た文を記録する。離れていた時間の実測は 2〜4 分まで
   しかない（手元の記録）。それより長く離れたときに続けられるとは、文でも結果でも言わない。

### I6 C6 の配信と復旧

[I6 C6 の製品確認](ios-probe.md#i6-c6-の製品確認オーナー) の 1 と 4 に対応する。試験用の iPhone、もう一台の現役端末と PC の
依頼元を用意し、WebApp 側とキット側の HTTPS オリジンを更新前からそろえる。

1. **旧版の準備。** 試験対象の旧 WebApp・SW・キットと legacy サーバを同じ二つのオリジンで配信する。新しく旧保存を用意する
   場合は手順 1 の API 1 の設定を使う。旧版の配布物を使うときは、その revision のビルド手順で同じオリジンを設定し、
   `/v1/server` が API 1 を返すことを確かめる。既に用意した旧保存を使う場合は、旧 PWA、旧 `$T`、接続済みの PC の依頼元
   とキットのファイルを保つ。quick tunnel を使う場合は二つとも更新が終わるまで起動したままにする。
2. **旧ファイルを保存。** iPhone の Safari でキットを開き（ホーム画面の Rime の復旧キットのシートにあるアドレスをコピーして貼る）、「最初のキットを作る・作り直す」を選ぶ。登録済みの WebApp の
   「端末を追加する」で種類を「復旧キット」にして招待コードを貼る。キット側の「ファイルの作成へ進む」から iPhone の
   「ファイル」に保存し、「保存したファイル」から同じファイルを選ぶ。WebApp の「端末」のページを開いて権限ログの公開を
   待ち、「新しいキットを確認しました。」を確認する。PC の依頼元は手順 5〜6 で署名を検証する。
3. **API 2 に更新。** 入口を閉じて旧ジョブを排出する。試験環境での停止と期限の扱いは [I6 の切替手順](i6-shared-switch.md#1-切替の順序と利用者の再開)
   の 2 に従う。同じ `$T` とマスター鍵・VAPID 鍵を使い、設定の `RIME_JOB_PROTOCOL` を `shared` に更新する。手順 1 の API 2 の
   コマンドでサーバ・WASM・WebApp・キットを更新し、二つの配信を同じオリジンで再開する。手順 3 を通し、旧 PWA のアイコンを
   残したまま開き直す。現に動く SW の版の確認には TU の 4〜5 を使う。元の端末の A/B と PC の既存 C を照合し、C からの署名を
   検証する。更新したキットのページで旧ファイルを選び、「キットを確認しました。」を確認する。ここでは開封まで行う。
4. **失効・復旧・置換。** 通知を購読していない別端末から対象の iPhone を失効させ、PC から次の署名を送り、拒否か時間切れを
   記録する。この試行で通知を受ける署名端末は事前に対象の iPhone だけにしておく。復旧先は、端末登録が入っていない
   iPhone の Safari のタブとする。Safari でキットのオリジンを開き、「復旧キットのファイル」で元ファイルを選び「復旧を開始」を
   押す。WebApp 側に開いた復旧画面の「このブラウザを復旧しました。」とキット側の完了を確認する。復旧画面はそのまま「復旧の続き」に
   進む。「失くした端末はどれですか？」に、復旧先のほかに有効な端末が出て、どれも選ばれていないことを確認し、無ければ
   「新しい復旧キットを作ってください」に進んでいることを記録する。有効な端末が残っていて失効させないときは「失くした端末はない
   （すべて手元にある）」を押す。画面を閉じて開き直したら、同じ段から始まることも記録する。
   タブで WebApp の「端末」（`/devices`）を開き、元キットの失効と復旧先が有効なことを確認する。下のメニューと通知の表示が
   無いこと、案内の「復旧の続きを開く」で続きに戻れることも記録する。
   続けて同じ Safari でキットのオリジンを開き、「復旧済みのブラウザで新しいキットを作成」から置換を始める。iPhone の
   「ファイル」に保存して読み戻し、キット側の確認完了とタブの「端末」に出る新しい世代を記録する。置換はホーム画面アプリの
   追加より先に行う（タブの保存が消えたときに、新しいキットから復旧し直せるようにする）。
   次にホーム画面の Rime を開く。失効したアイコンなら「追加し直してもらう」、無ければ Safari の共有ボタンから追加して
   「この端末を追加してもらう」を選ぶ。「招待コードを作る」→「コピーする」でコードをコピーし、タブの「端末」の
   「端末を追加する」に貼り付けて「追加する」を押す。同じ iPhone で QR は読めず、絵文字の照合は二つの画面を同時に
   使うため、招待コードの貼り付けを使う。ホーム画面アプリはタブとは別の端末として追加する。一覧に別の端末として出るかを
   記録する（iOS でタブとホーム画面アプリの保存が別であることは、実機では未確認）。「復旧の続き」が、置換を
   ホーム画面アプリの追加より先に挙げていることも記録する。
   ホーム画面の Rime で追加の完了を確かめたら、Safari のタブに戻り、「端末を追加」に「端末が追加されました。」が出るまで
   待つ。続けて「復旧の続き」を開く。「このタブを開いたままにしてください」が出ている間は、タブを閉じず、失効もさせない。
   「このタブの端末を失効させてください」に変われば、許可はホーム画面の Rime に渡っている。変わるまでの時間を記録する。ホーム画面の Rime が署名できる前提は、新しい端末の組の公開であり、公開するのはこのタブとは限らない（別の端末が先に
   公開することがある）。この文は追加が済んだことを示すだけで、公開の完了までは示さない。公開されたかは、続く署名の検査で
   確かめる。ホーム画面の Rime で通知を有効にする。同じ C から署名を送ってホーム画面の Rime で許可し、元の公開鍵で A の
   署名を検証する。最後にホーム画面の Rime の
   「端末」からタブの端末を失効させる。タブの「復旧の続き」と「端末」に「このタブの端末は失効しました。」が出ることを記録する。タブでホーム・確認ページ・「アプリ」を開くと、ホーム画面への追加の案内が出ることを
   記録する。

#### C6 の F9 復旧

[F9 の復旧設計](i6-log-repair.md#復旧の順序と確定点)の実機確認。専用の試験ストアを用意し、手順 1 の API 2 の設定で WebApp・SW・
キット・サーバを同じ revision から配信する。iPhone と PC の両方から開ける試験用 HTTPS オリジンを使う。

| 役割            | 用意するもの                                                                                                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S（範囲の作者） | 下のコマンドで開く PC の Chromium。その窓で試験アカウントを新規登録し、試験記録 X〜H の作成に使う                                                                                             |
| T の外の端末    | iPhone のホーム画面へ追加した WebApp。X の前に PC と照合して追加し、X 以降は署名要求を試すとき以外はログへ書き込まない                                                                        |
| K と別の K      | PC の端末一覧から、両方のキットを X より前に作って保存・読み戻す。新しい方を K とし、先に作ったキットは失効予約の期限前に別の K として使う                                                    |
| N               | WebApp に未登録の iPhone の Safari。K から開いた復旧ウィンドウで新規登録される。ホーム画面の WebApp とは別の端末として扱う。Safari のタブでは復旧と「端末」だけが使える。通知・署名は使えない |

1. **PC を開いて準備する。** 試験配布版の checkout で次を実行する。環境変数には今回の試験 WebApp のオリジンを指定する。
   開いた Chromium で新規登録する。iPhone のホーム画面アプリを SAS で追加し、上の「I6 C6 の配信と復旧」の 2 と同じ手順で
   二つのキットファイルを保存・読み戻す。各キットの世代を控え、iPhone 上で署名を許可して PC の依頼元から成功することを確かめる。

   ```sh
   just install
   just build-wasm
   pnpm --filter @rime/web exec playwright install chromium
   RIME_C6_WEB_ORIGIN=https://web.example.test pnpm --filter @rime/web exec node e2e-f9/c6-incident.mjs
   ```

2. **X を作る。** PC の同じ Chromium で端末一覧を開いてメンバーの公開を待つ。ターミナルで `C6` と入力し、X と H の位置を控える。
   書き手は二台のブラウザと二つのキットが公開済みであることを確かめ、その試験アカウントに現行規則の印がある試験記録を 2 件書く。
   準備不足の案内が出たら同じ Chromium を開いたまま準備を終え、`C6` を入力し直す。
   iPhone のホーム画面から開き直して停止の案内を確かめ、次の署名が拒否または時間切れになり、設定変更も止まることを記録する。
3. **別のキットで中止する。** iPhone の Safari で K のファイルを開き、「復旧を始める」から対象確認まで進める。
   失効に同意する前に別窓で別の K を開き、占有中の表示から「この復旧を中止する」を選び、終了の表示を確認する。
   別の K のファイルは後の 4.7 のために保つ。
4. **K が別の K の回を交代する（F3）。** 別窓で別の K のファイルを開き、「復旧を始める」から対象確認まで進め、同意せずに窓を
   開いたままにする。未登録の Safari で K のファイルを開き直し、「復旧を始める」から占有中の表示に進む。「この回を中止して、
   このキットで復旧を始める」を一度だけ押し、「前の回を中止して、このキットで復旧を始めました。」と K の対象確認の表示を確かめる
   （中止を別に押さない）。別の K の開いたままの窓で「中止する」を押して「今は中止できませんでした。」の表示を、二つの同意を
   入れた「一覧の端末とキットを失効させる」でも失効の確認が出ないことを記録する。別窓で別の K のファイルを開き直し、件数だけの
   進行中の表示で、中止と交代のボタンが無いことを確認する。この窓は閉じる。
5. **K から N を復旧する。** 手順 4 の Safari の K の画面で、X と対象一覧が合うことを確かめる。
   試験の作者の PC が一覧に出て、ホーム画面の iPhone と別の K は対象外であることを確認する。二つの同意を入れて失効を確定し、
   「新しいブラウザで続ける」から N の公開の完了を確かめる。Safari の復旧先で PC と使用したキットの失効、N の有効化を確認する。
   別の K の窓が残っていれば「中止する」を押し、公開の後も中止されないことを記録する。
6. **T の外の端末を再開する。** ホーム画面の iPhone を開き直し、元の端末のまま復旧後の端末一覧を確認する。PC からの旧い許可での署名が
   再開しないことを確かめ、改めて許可した後で元の公開鍵の署名を検証する。Safari の N とホーム画面の端末を別々に記録し、Safari で
   通知を購読できない場合は N の通知下での署名を未観測とする。ロック中の署名は下の「7. 本番: ロック中の署名」の条件で行う。
7. **残るキットで 4.7 と置換を行う。** WebApp に未登録の別ブラウザで別の K のファイルを開いて通常の引き継ぎを完了する。
   手順 4 で交代に退いたのはその回だけなので、別の K は回の終了後に 4.7 で使える。
   「復旧済みのブラウザで新しいキットを作成」から新しいファイルを保存して読み戻す。端末一覧の新しい世代と、使用済みのファイルでは
   改めて復旧できないことを記録する。

配布 revision、iOS の版、通知購読の有無と、操作・時刻・結果・表示の匿名化済み記録を控える。鍵、接続 URI、キットの内容、
試験用の公開 URL は控えに含めない。
実機を操作するのはオーナーとし、Chromium の結果と実機で観測した結果をそれぞれ記録する。

### 5. 接続（ロックしていない状態）: bunker URI と初回の承認

**shared のビルド（既定）では、接続の承認はない**（t507）。URI を作る前に範囲（最小・基本・広め）を選び、PC の `connect` は
確認なしで終わる。iPhone には「…がつながりました」の通知が出て、タップするとそのアプリの詳細（「切断」がある）が開く。
手順 4〜5 の確認ページは legacy のビルド（TU）だけ。shared で確認ページを試すときは、「最小」でつないだ後の `sign` を使う。

1. iPhone の Rime で**「接続」**→（shared は範囲を選んで）「bunker URI を作る」→「コピーする」。shared の URI は 10 分で切れる。
2. その URI を PC に渡す（AirDrop、ユニバーサルクリップボード、自分宛てのメモなど）。**URI の `secret` は 1 回しか使えない
   接続用の秘密**。チャットや公開の場に貼らない。**コマンドの引数にも書かない**（シェルの履歴とプロセス一覧に残る。
   probe は引数で渡すとエラーにする）。次のように、画面に出さずに変数へ受けて、標準入力で渡す。
3. PC で（`packages/crypto-interop` で）:

   ```sh
   cd packages/crypto-interop
   read -rs BUNKER                                    # URI を貼り付けて Enter（画面に出ない）
   printf '%s' "$BUNKER" | node tools/nip46-probe.ts connect
   unset BUNKER
   ```

   `connect sent; waiting up to 120 s (a legacy build asks on the iPhone)` と出る。**120 秒以内に**次へ。
   probe の出力に URI・secret・相手由来の文言はそのまま出ない（固定の文言か既知のコードだけ）。失敗したら、
   その URI は使えたか分からないので**捨てて、iPhone で新しく作り直す**。`unset BUNKER` も忘れずに。

4. iPhone に通知が出る。端末が複数ある場合、先に claim した端末に確認の通知が出る。ほかの端末が claim で競合した場合は、
   その端末の一般通知は片付けの対象になる。**先着端末のロック画面（またはバナー）の文言を記録する**（スクリーンショット）。期待:
   タイトル `Rime`、本文は一般の文言だけ（`確認が必要な要求があります。開いて内容を確かめてください` ほか。クライアント名・権限・
   URL は出ない）。（文言の出所: `apps/web/src/lib/worker/notice.ts`）
   iOS の WebKit では永続通知を表示直後に閉じられない。Rime は Push ごとに表示し、約 30 秒を過ぎた後、次の Push や
   アプリを開いたときなどに、片付け対象として記録した通知を閉じる。アプリを前面に出している間も定期的に再試行する。
   再配送で同じジョブに新しい通知が出た場合、古い通知の片付けではその通知を消さない。
   [WebKit の最短表示時間の変更](https://results.webkit.org/commit?id=313831%40main&repository_id=webkit)
5. 先着端末の確認通知をタップする。Rime がすでに開いている場合は、その画面が前面に出て確認ページ（`/confirm`）に移る。
   Rime の画面が開いていない場合は、確認ページが新しく開く。クライアントの鍵・名前（このスクリプトは名乗らないので「名前なし」）・求める内容
   （「申告なし」）が出る。**legacy のビルド**（TU）では「許すこと」で「イベントに署名する」にチェックし、kind に `1` を入れて「承認する」。**shared のビルド**（C6 の T1〜T10）の接続の確認には kind の入力がなく、テンプレートのカード（最小・基本・広め。はじめは「基本」が選ばれている。t508）を選んでから「つなぐ（基本）」などか「拒否」を押す。「最小」を選んで「つなぐ（最小）」で接続すると、kind 1 の自動の署名は付かない（接続の直後の権限は空）。自動の署名が要る試験（T4 の後半・T5）の前には、下の「shared での自動の署名の準備」を行う。

   - **ジョブを処理するのは常に Service Worker だけ**で、確認ページは判断を SW に渡すだけ（ページがジョブを引き継ぐことはない）。
     判断を送ると「判断を送っています…」→「受け付けました。端末が処理を終えるまでお待ちください…」と出る。**これは処理中の
     表示で、成功ではない。** 「完了しました。クライアントに応答しました。」が出て、PC に `connected` が出て初めて成功。
   - **期限**: 確認ページに「あと N 秒で受付が終わります」と出る（ジョブの締め切りは約 120 秒）。ジョブの締め切りを過ぎると
     「この確認の受付は終わりました」と出て、承認は受け付けられない。PC の `connect` は時間切れになるので、手順 5 を最初
     （新しい bunker URI）からやり直す。確認（ask）の待ちだけが先に切れたときは、SW の待ちが終わっただけでジョブは続く
     （通知は残り、ページは「この端末で確認が始まるのを待っています」と表示する）。ほかにも現役のブラウザ端末があれば、
     その端末の通知を確かめるよう案内する。
   - **SW が止められたとき**: サーバがリースの満了（約 30 秒）の後に Push を再配送し、SW が起き直して確認をやり直す。
     確認のやり直しには**最大 30 秒ほどかかる**ことがある。
     やり直されると「端末が確認をやり直しました。もう一度、内容を確かめて判断してください」と出るので、もう一度判断する。

6. PC に `connected in … ms` と `saved client key to …/.probe/nip46-client.json` が出れば完了。**そのあと iPhone で確認ページを閉じる**（「ホームへ」を押し、Rime の `/`（ホーム）を表示した状態にする）。ページが処理に加わることはないが、開始時の状態を毎回そろえるため。

`.probe/nip46-client.json` は PC のクライアント鍵（使い捨て。試験が済んだら消す。`.gitignore` 済み）。接続は 1 回だけでよく、
以降の `sign` はこの鍵で `connect` せずに送る。**`connect` は既存の鍵ファイルがあると何もせずエラーで止まる**（鍵を黙って壊さない。接続をやり直すときは、先に `.probe/nip46-client.json` を消す）。確認通知が出ない場合や、タップしても確認ページが開かない場合は「うまくいかないとき」へ。

### C6 再テスト（BUG-1 と承認待ち。shared ビルド。観測は経路しだい）

#### R1 の追加確認

1. ホームを開いたまま新しい承認要求を送り、通知をタップせず、背景へ移さずに「要求の確認」が開くか確かめる。
   「接続」画面で繰り返し、画面はそのままで「承認待ち」のリンクが出ることを確かめる。
2. フォームの「あと N 秒」が毎秒減ること、受付期限を過ぎたフォームから判断できないことを確かめる。
3. T1〜T3・T4・T6 後半で通知を一件ずつタップする。表示時刻とタップ時刻を UTC で控え、
   各回の直後に `/diagnostics` で「更新」「コピー」を押す。controller と scope・script・`updateViaCache` を比較し、
   `push-received` の `job=` で `claim`・`ask-stored`・`pending`・`decide`・`resume`・`decided` を追う。
   `push-received` は端末時計で SW の push リスナーに入った時刻。PC と端末の UTC 時刻を照合してから差を解釈する。
   `approval-message-*` と `approval-broadcast-*` は合図の送受信、`click-*` は同じ試行 ID で照会や遷移の結果を示す。

通知タップだけを切り分けるときは、手順 1 の shared Web ビルドに `VITE_RIME_NOTIFICATION_PROBE=1` を加える。
検証用ホーム画面アプリの `/diagnostics` で controller が表示された後、「試験通知を出す」を押す。
`probe-shown` が出たら、まず前面のバナーをタップし、次に通知を出し直して背景・ロック中・アプリ終了の各条件でタップする。
各試行の前に `/diagnostics` を開き直す。タップ後に「試験通知から開きました。」が表示されるか確認し、
表示されなければ Rime を開いて診断を更新する。`click` が無い場合は SW リスナー入口の記録が無い。
`click` があれば、`click-clients` の件数と focus・navigate・message・open の結果で失敗箇所を特定する。
通常ビルドには試験通知のコードを入れない。ビルド後の検査で通常ビルドと試験ビルドの成果物を確かめる。

#### R1b の追加確認（予約した Web Push と通知タップ）

検証用のサーバーで `RIME_NOTIFICATION_PROBE=1` を設定し、Web は `VITE_RIME_JOB_PROTOCOL=2` と
`VITE_RIME_NOTIFICATION_PROBE=1` でビルドする。ホーム画面に追加した Rime に端末を登録し、通知を許可する。
`/diagnostics` で controller と予約状態を確認する。送信までの時間は 0・1・5・15 分で、同じ端末の予約は 1 件。
「N 分後に試験通知を送る」で予約し直せば前の配送待ちを置き換え、「予約を取り消す」で配送待ちから除く。
配信側は予定時刻から 5 分間、再起動後も配送を試みる。配送待ちが空になったら、実際の受信は `probe-received` で確認する。
V7 を試す前に V0 を予約し、その予約 ID の `probe-received` が出ることを確かめる。これで検証ビルドの SW が
有効だと確認できる。通常ビルドの SW でも WebKit が V7 の宣言した通知を表示できるため、表示だけで SW の動作を判定しない。

**手順 A（[WebKit bug 268797 の comment 40](https://bugs.webkit.org/show_bug.cgi?id=268797#c40)）。**
V0 を 1 分後に予約し、App スイッチャーで Rime をスワイプして終了する。通知をタップして Rime を起動し、
ホーム画面のアイコンから起動し直さずに、2 回目の V0 を 0 分で予約し、前面のまま届いたバナーをタップする。
時間があれば 1 分後に予約し、背景に移して同じ確認をする。予約 ID ごとに `click` の有無を控える。
通知で起動した後の 2 回目にも `click` が届き、下のアイコン起動時の V0 で届かない場合は、報告の再現パターンと一致する。

**手順 B。** 各回の前に App スイッチャーで Rime を終了し、ホーム画面のアイコンから起動する。
最初にページ版 V0 を前面・背景・ロックで 1 回ずつ試し、新しい基準を控える。
次に V6・V7・V8（push 版とページ版）・V0 の push 版を前面・背景・ロックで試す。push 版の 0 分は予約直後に対象の状態に移し、
5 分は予約してから対象の状態のまま 5 分待つ。ページ版は「試験通知を出す」を押した後に対象の状態に移し、
すぐにタップする回と 5 分待ってタップする回を記録する。タップ後は `/diagnostics` で「更新」「コピー」を押す。
0 分の予約はホームに戻る、ロックする、アプリを終了する前に届くことがある。受信時とタップ時の実際の状態を別々に控える。
意図した状態に移る前に届いた回は、その状態での受信として数えない。受信前に対象の状態を確実に作りたいときは 1 分で予約する。
受信時の状態を確認できなかった回は「不明」と記録する。
予約 ID またはページ表示時の試行 ID で `probe-reserved`、`probe-received`、`probe-showing`、`probe-shown`、`click` を追う。
通知が届かない場合は表示欄に「なし」、タップで遷移しなければ遷移欄に「なし」と記録する。
V6・V6a・V7 の直接遷移は試験用の画面に着いた `probe-landed` でも確かめ、V7 では `probe-declarative-native` も探す。
V7 は SW が処理できないときにブラウザーが宣言の通知を出せるため、SW の記録がなくても、表示と遷移を別々に控える。
[WebKit の Declarative Web Push の説明](https://webkit.org/blog/16535/meet-declarative-web-push/)

**スリープ後。** 同じ端末の予約は 1 件で、遅延の選択肢は 0・1・5・15 分。V7 を 5 分後に予約してロックし、
届いたらタップする。そのあと V6 を 5 分後に予約し、再びロックして通知をタップする。

| 変種 | 出し方                                                                                  |
| ---- | --------------------------------------------------------------------------------------- |
| V6   | push 内で `navigate` に試験用の絶対 URL を指定（Safari 18.5 以降）                      |
| V6a  | 予約した V6 の push に対し、`navigate` に同じオリジンの `/#probe=…` を指定              |
| V7   | mutable の Declarative Web Push。SW が呼ばれたら試験用の絶対 URL を持つ通知で置き換える |
| V8   | 承認通知と同じ options の形で、push 版とページ版を比較                                  |
| V0   | options を渡さず表示。ページからも同じ条件で表示できる                                  |
| V4   | 承認通知と同じ options の形で表示。タグと遷移先の値は試験用                             |
| V5   | push 受信から 1・3・5 秒待って V0 を表示                                                |
| V1   | V0 に `requireInteraction: true`                                                        |
| V2   | 同じ tag で続けて 2 回表示                                                              |
| V3   | options なしの表示を `close()` し、tag 付きの通知を 1 件出す                            |

各変種で次の表を使い、可能なら終了状態、V4・V5・V1〜V3 も追加する。端末と iOS 版、起動方法、表示・タップ時刻は
UTC で残す。画面の遷移と `click` は独立して記録する。

| 変種・出し方 | 予定の状態 | 受信時の状態 | タップ時の状態 | 待ち時間 | ID  | 予約／受信／表示／タップの UTC | 表示件数／音の回数 | `click` | 画面の遷移 |
| ------------ | ---------- | ------------ | -------------- | -------- | --- | ------------------------------ | ------------------ | ------- | ---------- |
|              | 前面       |              |                | 0 分     |     |                                |                    |         |            |
|              | 前面       |              |                | 5 分     |     |                                |                    |         |            |
|              | 背景       |              |                | 0 分     |     |                                |                    |         |            |
|              | 背景       |              |                | 5 分     |     |                                |                    |         |            |
|              | ロック     |              |                | 0 分     |     |                                |                    |         |            |
|              | ロック     |              |                | 5 分     |     |                                |                    |         |            |
|              | 終了       |              |                | 0 分     |     |                                |                    |         |            |
|              | 終了       |              |                | 5 分     |     |                                |                    |         |            |

**2 件・音 2 回の調査。** 通知センターを消してから本物の承認要求を一件送り、同じジョブの最初の
`push-received` から `claim` までの差をミリ秒で控える。再配送をまたいで対応が一意に取れなければ「欠け」と記録する。
`notice-general`、`notice-approval`、`notice-close-pending`、`notice-temporary` を表示順に記録する。
別に V5 を各秒数で試し、`probe-received` から `probe-showing`／`probe-shown` までの差、表示・音・タップの結果を
比べて、端末がどの遅れまで許容したかを記録する。

#### F2 で一般通知が残る間隔の確認

1. 上の Web とサーバーの検証ビルドを使う。iPhone の通知センターから既存の Rime の通知を消し、空の状態を撮影する。
   `/diagnostics` で「F2（1 秒）」「F2（5 秒）」「F2（10 秒）」を一つずつ選び、各回 1 分後に送る。
   各回の前に通知センターを空にし、予約 ID を控えて通知センターの録画を始める。
   サーバーでの予約は V3 で、予約した端末の SW がその ID に対応する F2 を実行する。
2. 一般通知の表示直後、選んだ間隔での close 直後、試験の終了時の件数を控える。
   画面を切り替えずに録画し、各段階の件数が分かるフレームを写真として残す。通知はタップしない。
   短い間隔で表示直後の画面が撮れなかった場合はその段階を「未観測」と記録する。
3. `/diagnostics` で「更新」「コピー」を押し、同じ予約 ID の `probe-received`（`variant=F2`・`F2_5`・`F2_10`）、`probe-shown`、`probe-close`、
   `probe-count-shown`、`probe-count-closed`、`probe-count-end` の UTC と件数を控える。件数は試験用 tag を
   指定した `getNotifications()` の結果で、行に `count=` が無ければ列挙に失敗している。
   `probe-close` は close を呼べたことを示す。`probe-count-end` は close 直後の列挙から 500 ms 後に取る。
   close を呼べなかった回は判定に使わない。通知センターの件数と SW の列挙結果が違う場合は両方を残す。
4. `probe-shown` から `probe-close` までの実際の差と、試験の終了時に同じ一般通知が通知センターに残ったかを各回で記録する。
   残った最も長い間隔と、0 件になった最も短い間隔から、close が効き始める間隔の見当をつける。
   いずれかの間隔で 0 件になれば、製品でも outcome の遅れなどで close が同程度に遅い回に F2 が起こりうる。

各変種は一般通知を 1 件だけ表示し、close 後に承認通知を出さない。製品で一般通知の表示から close までにかかる時間は、
outcome の到着と通知の再列挙に依存し、コードから見積もると約 0.1〜10.5 秒
（`shared-worker.ts:142–144`・`:1199`、`notification-cleanup.ts:436–444`）。1・5・10 秒はその範囲の標本点。
2026-12-01 の iPhone PWA（`2f1c071`）では、表示の約 1.03・5.10・10.10 秒後に close を呼んでも効かず、
通知センターと SW の列挙に一般の通知が 1 件残った。試した間隔では F2 の 0 件にならなかった。
本物の承認の試行では、ロック画面に一般・承認・一時通知が合わせて 3〜4 件並んだ回があった。L56 の評価は別に行う。
範囲全体を判定するときは上限付近を含む未観測の間隔も確認する。

#### R1c のロック画面の確認

1. 検証ビルドで診断画面を開き、V6a を 1 分後に予約する。アプリを終了してからホーム画面のアイコンで開き直し、
   `/` を表示したまま画面をロックする。通知が届いたらロック画面でタップする。診断画面に着き、予約 ID と一致する
   `probe-received variant=V6A` と `probe-landed variant=V6A landing=load` または `landing=hashchange` を記録する。
   `landing=hashchange` は同じ文書で検知した場合で、復帰時に `pageshow` が先に来た場合も含む。
2. 別のルート（例 `/clients`）を表示して同じ試験を行う。両方の開始画面で、通知件数と `click` の有無、
   着地の種類、アドレスからアンカーが消えていることを控える。
3. 本物の承認通知を版 1・版 2 でそれぞれ試す。アイコンから起動してアプリを開いたまま画面をロックし、
   端末を起こさずに別の端末から要求を送る。ロック画面で通知をタップし、対象の確認に着くことを確かめる。
   同じ確認を表示した状態で再度通知をタップし、保存済みの承認待ち、期限、判断結果が反映されることを確かめる。
4. ロックして 5 分以上経ってから別の端末で新しい要求を送り、元の要求の期限が切れる前にタップして確認に着くことを
   確かめる。この条件で V6a を試すときは 5 分後の予約を使う。各回の表示件数、音の回数、着地と `click` を控える。
5. 自動結果・静かな一時通知（終わった要求）をロック画面からタップしてホームへ、一般の通知（結果がまだ分からない要求）を
   タップして確認ページへ着くことを確かめる。
   承認待ちがある場合はホームの案内から確認を開ける。
6. iOS / iPadOS 18.5 で Safari のタブから開くとホーム画面への追加を案内し、アイコンから開くと起動することを
   確かめる。18.5 未満の端末では更新の案内を確認する。

##### R1d の切り分け（E1/O1 と E2）

- 各回の前に通知センターを空にする。開始画面を同じ手順で開き、一度に一件だけ要求を送る。
  開始画面は `/`・`/connect`・別のルート（例 `/clients`）。それぞれ前面バナー、ロック画面、背面からの復帰で試す。
  アイコンで起動してからの試行と、アプリ終了後に通知から起動する試行を分ける。
  まず V6a、次に版 1・版 2 の本物の詳細付き承認通知で条件をそろえる。
- 一回ごとに、版とビルド、開始ルートの種類、タップ前の状態、押した通知の種類（詳細付き承認、一般、一時、自動）、
  到着・タップの UTC、件数と音、遷移先の画面を控える。診断は早めに更新し、controller／scope、書き込み失敗件数、
  V6a の `probe-received`・`probe-landed`、通常の `push-windows`・`notification-issued` を控える。
  `notificationclick` が来た回は `click`・`click-windows`・`notification-tapped` と後続の行も採る。
  画面の移動とクリック配送は別々に記録する。
- `approval-anchor-accepted`／`approval-anchor-rejected` の `source=load|hashchange|pageshow`、
  `route` と拒否理由を見る。`route` はアンカーを読んだ文書のパスの種類で、文書をまたいだ場合は手元の開始画面の記録と照合する。
  `confirmation-route-committed source=native` と `approval-landed source=native` で native のルート確定を確認する。
  `approval-landed source=return` は、OS がアドレスを届けず、前面に戻ったページが自分で開いた着地（t541）。
  `confirmation-route-requested` は `source=banner|automatic|worker|return` を照合し、`confirmation-route-failed` があれば
  その後に確認の文書が開いたかも記録する。通常のタイトルや本文、URL、キー、資格情報は控えず、試行 ID、通知の個体 ID、
  ジョブ ID、時刻で突き合わせる。
- E2 は版 2 の再接続を一件送り、判断して確認ページを前面のままにする。画面の短い補足文と
  `confirmation-stage` の `submitted`・`accepted`・`completed` の UTC を採る。
  同じジョブの `confirmation-outcome-started`／`confirmation-outcome` の state・HTTP の種類・timeout、
  `confirmation-mailbox-started`／`confirmation-mailbox` と `confirmation-ledger-started`／`confirmation-ledger` の
  成否と所要時間（ms）、`confirmation-refresh-suppressed` の件数を控える。
  同じ照会結果が続いた行は先頭が最初の UTC、`lastAt` が最後の UTC、`count` が回数、`durationMs` が最後の所要時間で、処理中の照会は開始行が見える。
  `completed` を観測した後に読み取りの開始行だけが残る場合は、その読み取りの完了を別に調べる。
  `completed` が観測されなければ同じジョブの `resume`・`choice-accepted`・`pending-cleared` と照合する。
  PC の接続表示も UTC を控え、同じ操作の結果か確認する。リングは直近 128 件なので、再現の直後に記録を保存する。

##### R1d-2 の診断（発見と案内の時刻、SW の実行の場）

計画は `docs/r1d2-plan.md`（PR #151）。この節の行は診断 PR で入り、短い周期の読み直しと帯の枠は本体 PR で入る。
診断 PR だけの版では、発見の契機は今の合図・復帰・シートの閉じ確定・照合の見直しに限られる。

- 各回の前に通知センターを空にし、V6a と本物の承認必須ジョブを別々に一件ずつ送る。まず `/`・`/clients`・接続シートで
  ボタンや OS 通知を押さずに前面のまま待つ。次に背面とロック（アイコン復帰、詳細付き通知を押して復帰、冷起動）を分ける。
  V6a は URL と `click` の観測に、本物のジョブは着地の所要時間に使う（V6a は承認待ちを作らないので帯の所要時間は測れない）。
- リングは直近 128 件なので、各試行の直後に `/diagnostics` で「更新」「コピー」を押して保存する。
- 行の意味（すべて UTC。行は変化のときだけ書かれ、空の読み直しや同じ件数の描き直しでは増えない）:

| 行                                                                                                 | 読み方                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending job=… fence=… result=ready run=…`                                                         | SW が承認待ちを共有の箱に置いたトランザクションの完了の直後（commit）。`result=submitted` は判断済みの行の更新。先行する `ask-stored` は保留の記録                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `push-windows … run=…`                                                                             | その push を処理した SW のグローバルの ID。`controlled`・`uncontrolled` は窓の数                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `approval-message-clients`・`approval-message-ok/failed`・`approval-broadcast-ok/failed` の `run=` | 合図の配送をした SW のグローバル                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `click … run=…`                                                                                    | `notificationclick` のハンドラの先頭で書く一行（通常・試験とも一行だけ）。無い回は「click 未観測」とし、ハンドラが動かなかったとは断定しない（書き込みの失敗やリングの上書きでも欠ける）。診断の書き込み失敗件数と録画のタップの時刻を控える                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `approval-page-visibility doc=… trigger=load\|visibilitychange\|pageshow state=…`                  | 文書の最初の状態（`load`、`durationMs` は文書の開始からの ms）、visible/hidden の変化、BFCache からの復帰                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `approval-watch-started doc=… state=…`                                                             | 見張りの起動（アカウントの準備ができた時刻）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `approval-found job=… fence=… trigger=…`                                                           | その前面区間で、期限内の `ready` の job・fence を初めて読んだ時刻と契機（`start`・`timer`・`visible`・`pageshow`・`signal`・`controllerchange`・`release`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `approval-surface-shown surface=banner\|sheet count=… job=… fence=…`                               | 操作できるバナー・シートの帯が前面で描かれた時刻（件数か先頭が変わったとき、面の切替、前面への復帰）。確かめの窓やシートに覆われている間は出ない                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `approval-surface-hidden surface=…`                                                                | その面が消えた・覆われた                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `confirmation-route-requested source=banner surface=banner\|sheet`                                 | バナー・帯のリンクを押した時刻。ルートの確定は `confirmation-route-committed`、フォームは `confirmation-stage result=ready`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `approval-worker-run doc=… trigger=… run=… result=…`                                               | ページが SW への tick に載せて問い合わせた実行の場の ID（診断だけのメッセージは送らない。期待する SW が得られず tick を送らない回、または答えの時に controller が無い回は `result=uncontrolled`。問い合わせのチャネルを作れない回や、問い合わせ付きの tick の送信が例外になった回は `result=failed` で、その後に元の tick だけを送り直す。送り直しも例外なら tick は送られていない。答えの時に controller が別の SW なら `result=replaced`）。`job=` の付いた行は発見の後の最初の起こし（今は照合の見直しの約 5 秒後の `trigger=timer`、復帰が先なら `visible` など）に相乗りした問い合わせ。`result=timeout`・`replaced`・`uncontrolled`・`failed` はその回を判定保留にする |

- 所要時間は次の差で出す。欠けた行は「未判定」と書く。
  commit → 発見（`pending` → `approval-found`）、visible → 発見（`approval-page-visibility state=visible` →
  `approval-found`。冷起動は `approval-watch-started` までも併記）、発見 → バナー・帯（`approval-surface-shown`）、
  起点 → ホームの route 確定（`confirmation-route-committed`）、リンク押下 → route 確定 → フォームの `ready`。
- **OS 通知のタップの時刻**は、`click` の行があればその UTC を使う。無ければ「click 未観測」と書き、画面の録画の時刻を使って
  出どころ（`click`／録画）と、その時点の診断の書き込み失敗件数を欄に書く。タップから visible までは、その時刻と `approval-page-visibility state=visible` の差。
- 実行の場の ID の読み方:

| 結果                                                                                      | 読み方                                                                    |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `push-windows` と、その後の `approval-worker-run` の `run` が同じで窓が 0                 | 同じ SW のグローバルの push で `matchAll` が空だった                      |
| push を挟む前後の `approval-worker-run` が同じ `run` で、`push-windows` の `run` だけ違う | その間の push を別の SW のグローバルが処理した証拠。OS のプロセスは未確認 |
| 前後の `run` が変わるか、比べる行が欠ける                                                 | 再起動・交換・診断の欠けを含むので、その回は判定保留                      |

| 実機の記録欄 | 控える内容                                                                                                                                                                                           |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 試行の条件   | アプリと SW の rev、端末・OS の正確な版、トンネルの種類、起動方法、開始画面とシート・確かめの窓の状態、前面/背面/ロック、通知の種類                                                                  |
| 照合の欄     | job・fence、`doc`、push・click・配送と controller の答えの `run`、窓の数、合図の受信、先頭の `click` の行、書き込み失敗件数                                                                          |
| 時刻（UTC）  | OS 通知の到着・タップ（出どころ）、`ask-stored`、`pending`（commit）、visible、見張りの起動、発見とその契機、バナー・帯の初回表示と面、リンクの押下、route の要求・確定と source、フォームの `ready` |
| 所要時間     | 上の差。結果は 11/30・12/01 と条件をそろえて比べる                                                                                                                                                   |

#### R2 の追加確認

1. 従来の `notificationclick` 経路を使う環境で、ホームから自動で確認へ移るか「承認待ち」のリンクで確認を開く。
   フォームを表示したまま同じジョブの古い通知をタップし、
   確認の URL とフォームを保つことを確かめる。診断は同じ click 試行に `click-focus` があり、`click-navigate` と
   `click-open` がない。別のジョブの通知では対象の確認に移ることも確かめる。
   確認を開いた状態で Rime を背景に移して同じ試験を行い、前面復帰で同じフォームが再読み込みされないことを確かめる。
2. T1・T3・T5(3) で、通知センターを消去してから接続要求を一件だけ送り、通知の件数・出た順序・UTC 時刻を控える。
   5 秒以内に結果が分からない場合は「要求を処理しています。開くと状況を確認できます」か「要求を受け取りました。開くと状況を確認できます」。詳細が有効なら接続の承認案内で「接続」を確認する。
   診断ではジョブ ID ごとに `push-received` の回数と `notice-general`・`notice-approval` の回数を数える。
   この二つと `notice-automatic` は同一ジョブ tag、`notice-temporary` はその一時 tag の表示要求。
   一般・一時の表示行は `push-received` と同じ試行 ID で、`notice-lookup-ok count=N` は照会で見えた通知個体数。
   `notice-lookup-timeout`・`notice-lookup-failed`・`notice-storage-timeout`・`notice-storage-failed` は
   一時 tag に進んだ理由を示す。表示要求が拒否された場合は同じ試行 ID で `notification-failed` が出る。
   照会で一件しか見えず、端末では複数件見える場合は、同じジョブ ID の行と通知センターの件数を対にして記録する。
3. T4 後半・T5(1) の自動署名では、既定の自動通知オフで一時的に一般通知が出る。表示から 31 秒以上経ったあと Rime を
   前面に出し、一般通知が片付くことを確かめる。自動通知をオンにした試験プロファイルでは、結果確定後に
   `notice-automatic` が出て、「自動処理しました」の表示になることを確かめる。現行 UI に設定操作はない。
   オンでの確認は使い捨ての試験環境で行う。登録後、Mac の Safari の Web Inspector で iPhone の Rime に接続して、
   コンソールで次を実行する。Web Inspector が使えなければオンの確認は未判定とする。

   ```js
   const request = indexedDB.open("rime");
   request.onsuccess = () => {
     const db = request.result;
     const tx = db.transaction("meta", "readwrite");
     tx.objectStore("meta").put({ details: true, automatic: true }, "notification_settings");
     tx.oncomplete = () => db.close();
   };
   ```

対象は `main` の `e649c4a` 以降。前回（2026-11-27、`main` の `086e1b8`、iPhone 17 Pro Max・iOS 27.3、cloudflared の quick tunnel、
本物の Apple Push）は、BUG-1（起動中の PWA で通知をタップしても確認ページに移らず、診断に click の行もない）が FAIL、冷たい起動は
タップ後に少し待ってフォームが出たが最初の試行は判断できず再配送で回復、ロック画面に通知が積もり、診断ページへの導線が弱かった。
その後 `main` に入ったもの（I3a の承認待ち、I3c の通知の耐久化、F2、診断への導線、QR の読み取り・表示、サーバとアプリの観測）が
実機で効くかを確かめる。**一人で実行する**ことを前提に、PC の準備 → iPhone の操作 → 後片付けの順に並べてある。観測の宛先
（Sentry・Grafana）の設定と結果を読むのは Luca。

**準備（この順に。実行しないと確かめられない）**:

0. **先に 2 つ判断する**（どちらも、あとの手順を変える）。
   (a) **Web の観測を使うか**: 手順 1 の「観測の設定」の最初の分岐のとおり。**今回は使わない**（オーナーの決定: 今までの quick tunnel で、Web の観測（Sentry）なしの shared ビルドを配る。サーバの観測は loopback の Alloy で使う）。使わないときは、
   `.env.web-observability`・`rime-obs.json`・`controlled`・表 B の Sentry の列はすべて未実施で、以降の準備の条件にしない。
   (b) **TU（既存の PWA の更新の確認）の対象か**: 前回の PWA が**同じオリジン**に残り、前回の `$T` も残っているときだけ対象（下の TU）。
   対象なら **TU を先に最後まで行って止め**（旧環境）、そのあと旧い試験の状態を片付けてから、下の 1〜 に進む。対象でなければ未実施と記録して 1 へ。
1. 手順 1 の「shared ビルド」まで済ませる（`VITE_RIME_JOB_PROTOCOL=2` のビルド、`RIME_JOB_PROTOCOL=shared` のサーバ、新しい `$T`。
   TU を行った場合は、`apps/web/build` を `rm -rf apps/web/build` で消してからビルドする。legacy と shared の選択は SW のバンドルにも入る）。
   Web の観測を使う場合だけ、手順 1 の観測つきのビルドを使う。`git rev-parse --short HEAD` と、最初の試行の前の UTC 時刻
   （`date -u +%FT%TZ`）を控える。
2. 手順 2 で起動する（サーバ・プロキシ・トンネル。サーバの観測を使うなら Alloy も）。手順 3 の経路の確認を通す（`api_version` が 2。
   `rime-obs.json` が出るのは Web の観測を使うときだけ）。
3. 手順 4（PWA を、ホーム画面のアイコンから登録・通知を有効に）。TU を行った場合、同一オリジンでは**旧 PWA を削除してから**新しい PWA を入れる
   （別オリジンなら新しい PWA をそのまま追加する）。登録のあと、**T0（疎通）**を確かめる。
4. T1〜T10 は**この順に**行う（T4 が成功した接続を T5 で使うため。T7 は二台目がなければ T8 の後でもよい。T10 は最後）。
   **shared では接続の承認がない**（t507。手順 5 の始め）: 先に「最小」を選んで作った URI（はじめに選ばれているのは「基本」。t508）で一度つなぎ、下の表の T1〜T7 で「`connect` を送って
   承認する」と書いた所は、**そのまま `sign`（kind 1）を送って「今回だけ」を押す**と読み替える（最小では kind 1 に確認が要る）。
   表の「新しい URI」と「鍵を消す」は不要。T10 は URI を作るときに範囲を選び、接続に確認が出ないことを確かめる。
   **shared での自動の署名の準備**（T4 の `sign` の前に一度、試験用のクライアントにだけ）: ロックしないで `sign` を 1 回送り、確認ページで kind 1 の署名に「今後自動」を押す（`SharedConfirmation` のボタン）。これで以後の kind 1 の `sign` が自動になる。準備の `sign` は T4 の計測に含めず、計測は準備の後に Rime を終了してから送る `sign` で行う。準備ができなければ T4 の後半と T5 の自動署名の項目は未実施と記録する。
   **各 `connect` の直前の約束**: (a) PC の `packages/crypto-interop/.probe/nip46-client.json` が残っていれば消す（`connect` は既存の
   鍵ファイルがあると何もせず止まる。消すのは**接続をやり直す回だけ**で、T5 の `sign` の前には消さない）。(b) iPhone で新しい
   bunker URI を作る（手順 5 の 1〜2）。(c) PC は手順 5 の 3 のコマンド（`cd packages/crypto-interop`、`read -rs BUNKER`、
   `printf '%s' "$BUNKER" | node tools/nip46-probe.ts connect`、`unset BUNKER`）をそのまま使う。使った URI・時間切れの URI は捨てる。

shared では（署名の）承認待ちの期限が既定 300 秒（`RIME_JOB_APPROVAL_TIMEOUT_SECONDS`。確認ページの「あと N 秒」が正）。ただし PC の
`connect` の待ちは最大 120 秒なので、120 秒を過ぎたら新しい URI でやり直す。ほかの前提・読み方は手順 5〜9 のとおり。

**同じジョブの通知（T1・T3・T5）**。試行ごとに診断で `push-received` と最初の `notice-*` を対応づけ、通知センターを表示直後と
31 秒以上たった後に見る。通常は同じジョブに結びつく通知は 1 件。予算内で承認待ちが確定した場合は、最初から承認案内が出る。
自動がオンなら結果、オフなら静かな一時通知だけが出る。一般通知が先に出た回は、承認案内がもう 1 件並ぶ（iPhone は通知を置き換えない）。

- `notice-close-pending`、`notice-lookup-timeout`、`notice-lookup-failed` の回数と表示件数を記録する。照会の時間切れと失敗は別々に数え、
  それぞれ共通通知の表示時刻と照合する。表示の保留は `notice-display-timeout`、可視通知の成功なしは `notice-push-unshown` を控える。早期に閉じられない場合や
  照会が不明な場合は、一時的に最大 2 件まで。31 秒以降の最初の掃除で、承認がまだ必要なジョブの案内が 1 件に戻ることを確認する。
- 同じジョブの確認ページを前面に開いたまま、または承認案内が表示済みの端末に自己宛て案内が届く条件で試す。承認案内は増えず、
  「確認が必要な要求があります。開いて内容を確かめてください」という共通通知が一時的に並ぶことがある。この共通通知を押すと
  その要求の確認ページが開くことを確かめる。確認ページの前面と、同じ fence の承認案内が表示済みの再 push は
  別々に試し、共通通知の表示件数、音が鳴った回数、振動した回数を記録する。どちらも共通通知の音・振動は 0 回を期待する。
  照会不明や先行表示の保留で共通通知が出た回は別に数え、OS の既定の音・振動で知らせることを確かめる。試験時の消音・集中モードと
  Rime の通知設定も控える。ロック画面・通知センター・バナーでの文言と承認案内との並び方を記録する。
  前面でない場合も試し、承認案内を表示できることを確認する。
- `notice-cleanup-close` の時刻と個体の試行 ID を見て、31 秒以降の最初の掃除で旧個体または共通通知が消えるか確かめる。
  放置中、次の push、画面を前面に戻す、のどの操作の直後に消えたかを記録する。close の記録と実際に消えた件数を照合する。
- 旧 SW が同じジョブの一般通知と承認案内を表示している状態で、同一オリジンの配信を更新する。PWA を消さず、新しい SW が制御した直後に
  同じジョブの push が届いたら、ジョブに結びつく通知が 3 件にならないことを確認する。照会不明が起きた回は共通通知と診断を控え、
  一覧が戻り空き枠を確認できた最初の起床で、未表示の現行 fence の案内が出るか確かめる。旧版の通知や再配送を作れない場合は未判定と記録する。

**TU: 既存の PWA の更新（#69。条件つき。旧環境で、shared より先に最後まで）**。#69 で SW の登録の経路が変わった（SvelteKit の自動登録をやめ、
機能の検査の後、load の後に `layout` が明示的に登録する。`apps/web/src/routes/+layout.svelte`）。前回の試験でホーム画面に追加した PWA が、
新しい SW に更新され、通知の許可・購読・署名がそのまま動くかを確かめる。**Web の観測なしに固定する**（TU では `rime-obs.json` も観測つきビルドも使わない）。

1. **適格性（最初に）**: 前回と**同じオリジン**（固定 URL）で、前回の `$T`（アカウントのデータ）と旧 PWA が残っていること。
   quick tunnel は起動のたびに URL が変わり、前回の PWA は別のオリジンなので更新の経路にならない。満たさなければ **TU は未実施**と記録して、
   上の準備 1 へ進む（新規に登録した PWA の疎通は T0 で見る）。
2. **旧環境で更新の前を記録する**: iPhone で旧 PWA をホーム画面のアイコンから開き、ホームの通知の欄が「通知は有効です」であること、
   「端末」の自分の行が有効であることを記録する。PC で、旧ビルドが `apps/web/build` に残っていれば、**新しいビルドで上書きする前に**
   `sha256sum apps/web/build/service-worker.js | tee "$T/sw-before.sha256"`（`$T` は旧）を控える（無ければ「更新前は未取得」）。
3. **同じオリジン・旧 `$T` で、legacy の新しいビルドとサーバを起動**: 先に、手順 1 の『どのコードをビルドするか』の切り替え（`git switch --detach origin/main` と確認）と、
   依存と Wasm の準備（`mise install && just install`、`wasm-pack build crates/rime-wasm --target web --release --locked`）**だけ**を行う
   （Wasm を作らないと WebApp の署名に使うバインディングがない）。新しいサーバのデータ（新しい `$T`）と shared のビルドは作らない（TU の後）。
   そのうえで旧 `$T/env.sh` を読み、前回と同じ `RIME_ORIGIN` を復元する（`. "$T/env.sh"; echo "$RIME_ORIGIN"`）。
   未指定の既定は shared。TU の旧データには `RIME_JOB_PROTOCOL=legacy` を明示し、同じオリジンの WebApp・SW とキットを
   `VITE_RIME_JOB_PROTOCOL=1` でビルドする。キットのオリジンも前回と同じ値を使う。

   ```sh
   cargo build -p rime-server --locked
   export PUBLIC_RIME_KIT_ORIGIN="$RIME_KIT_ORIGIN"
   VITE_RIME_JOB_PROTOCOL=1 PUBLIC_RIME_WEB_ORIGIN=$RIME_ORIGIN pnpm --filter @rime/web build
   VITE_RIME_JOB_PROTOCOL=1 PUBLIC_RIME_WEB_ORIGIN=$RIME_ORIGIN pnpm --filter @rime/kit build
   ( . "$T/env.sh"; RIME_JOB_PROTOCOL=legacy target/debug/rime-server )   # $T は旧
   ```

   手順 2 のプロキシとトンネルを同じオリジンで起動し、手順 3 の経路の確認を通す。`curl -s $RIME_ORIGIN/v1/server | grep -o '"api_version":[0-9]*'` が
   **`"api_version":1`**（legacy）であること。`curl -s $RIME_ORIGIN/service-worker.js | sha256sum` が更新前の控えと違うことは、**配信物が変わった**ことだけを示す。

4. **iPhone で更新させる**: Rime を App スイッチャーで終了し、ホーム画面のアイコンから開き直す（1〜2 回）。新しい SW は `skipWaiting`・`clients.claim` を呼ぶが、
   **開き直しただけでは、新しい SW のインストールが済んだとは確定しない**（iOS が更新を確かめる時機は未確認）。
5. **版の判定と疎通を、別々に記録する**。
   - **版**: 新しい SW が動いていると判定できるのは、Mac の Safari の Web Inspector などで、**現に動いている SW のソース／ビルドを確認できたとき**だけ。
     できなければ「**版は未確認**」と記録する。PC のハッシュは配信物の差、`page.start` の `controlled` は任意の SW が制御しているかどうか、
     `sw.boot` は #69 より前の O2 ビルドにもあるので、いずれも版の証拠にしない。
   - **疎通**: ホームの通知の欄が「通知は有効です」のまま（「通知を有効にする」が出ない）、設定 → 通知 → Rime が許可のまま。そのうえで push が届くか:
     PC に `.probe/nip46-client.json` が残っていればそのまま `sign`（手順 6 と同じ）。**前回の PC の鍵が無ければ、再接続の `connect`（手順 5）の承認が
     最初の push を使う**ので、「更新後の最初の push ＝ `connect`」「署名 ＝ 次の push」と**分けて**記録する。通知の有無、`signature VALID`、所要 ms を控える。
6. **うまくいかないとき**（順に）: (1) Rime を App スイッチャーで終了し、ホーム画面のアイコンから開き直す。(2) ホームの通知の欄が
   「通知は有効です」でなければ「通知を有効にする」を押す（購読のやり直し。手順 4 の 5）。(3) それでも動かなければ、ホーム画面の
   Rime のアイコンを削除して Safari から入れ直す。**アイコンを消すとこの端末の鍵（IndexedDB）も消える**ので、同じアカウントには
   戻れない。手順 4 から新しい招待コードで登録し直し、購読も作り直す。状態（どの段階で失敗したか、診断の値）を先に記録する。
7. **TU を記録して、shared の試験へ切り替える**: 旧 PWA と旧い試験の状態（鍵・アカウント）を、同じオリジンのまま新しい `$T` の shared に
   使い回さない。**接続の失効は旧環境（サーバ・プロキシ・トンネル）が動いている間に行う**（止めた後では失効できない）。次のどちらかにする。
   (a) **別のオリジン**（新しい URL）: 失効が要る接続があれば先に失効してから、旧環境のサーバ・プロキシ・トンネルを止める。新しい PWA を入れ、
   新しい `$T` で準備 1 以降へ進む。
   (b) **同じオリジン**: 次の順に行う。(1) TU の結果を記録する。(2) 旧環境が動いている間に「後片付け」の 1（接続の失効）を行う。
   (3) PC の `.probe/` の鍵を消す（「後片付け」の 2）。(4) 旧環境のサーバ・プロキシ・トンネルを止める。(5) 旧 `$T` を消し（「後片付け」の 3）、
   旧 PWA のアイコンを削除する。(6) 新しい `$T`・新しい PWA・shared のビルド（`rm -rf apps/web/build` のあと）で準備 1 以降へ進む。

**A. 操作と合格のしるし**（上から順に行う）

| ID  | 確かめること                                                         | 操作（iPhone と PC）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 合格のしるし                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| T0  | 疎通（先にこれだけ）                                                 | 登録のあと、Rime のホーム → iOS のホーム画面 → Rime の順に開き直す。通常の API・Relay の経路の確認（手順 3）はいつも行う。**サーバの観測を使うときだけ**、PC で `curl -s http://127.0.0.1:9090/metrics \| grep -c '^rime_'`（アドレスは手順 2 で 9090 に固定した）                                                                                                                                                                                                                                                                                                         | 手順 3 の経路の確認が通る。サーバの観測を使うときは、件数が 0 でない（系列がまだ少ないときは T5 のあとに再実行。**未確認**）。**サーバの観測を使わないときは、メトリクスと表 B のサーバの観測は未実施と記録する**（失敗と判定しない）。観測のビルドのときは、観測の側（表 B）にも届く。**観測なしのビルドのときは Sentry は未実施**                                                                                                                                                              |
| T1  | **BUG-1** 前面で通知 → 確認ページ                                    | URI を作り、Rime を**前面**（ホームを表示）にして、PC で `connect`。バナーが出たらタップ（出ずに移ったらそのまま）。確認ページで「最小」のカードを選び、「つなぐ（最小）」を押す                                                                                                                                                                                                                                                                                                                                                                                           | 確認ページ（`/confirm`）が開き、「接続」の画面のままにならない。フォームと「あと N 秒」が出る。承認で PC に `connected`                                                                                                                                                                                                                                                                                                                                                                          |
| T2  | **BUG-1** 背景（iOS のホーム画面）で通知 → 確認ページ                | PC の `.probe/nip46-client.json` を消し、新しい URI を作って、Rime を終了せずに iOS のホーム画面へ戻し、PC で `connect`。通知をタップして承認                                                                                                                                                                                                                                                                                                                                                                                                                              | 前の画面から確認ページに移る（T1 と同じ）                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| T3  | **BUG-1** ロック中の通知 → 確認ページ                                | 同じく新しい URI を作り、サイドボタンでロックして、PC で `connect`。**ロック画面の通知をタップ**（Face ID / パスコードで開く）して承認                                                                                                                                                                                                                                                                                                                                                                                                                                     | 解除後に Rime が確認ページで開く。ロック画面の文言は一般のものだけ（`確認が必要な要求があります。開いて内容を確かめてください`）。スクリーンショット                                                                                                                                                                                                                                                                                                                                             |
| T4  | **冷たい起動の初回の遅れ**                                           | 新しい URI を作ったあと、Rime を App スイッチャーで終了 → PC で `connect` → 通知をタップ → フォーム →「最小」のカードを選んで「つなぐ（最小）」→ `connected` が出て鍵が保存されたことを確かめる。**次に、準備 4 の「shared での自動の署名の準備」**（ロックしないで `sign` を 1 回、確認ページで kind 1 に「今後自動」）を済ませる（この `sign` は計測しない）。**そのあと、Rime をもう一度 App スイッチャーで終了してから** 計測の `sign`（ロックしない）を 1 回。T4 が失敗したら、鍵を消して新しい URI で T4 をやり直す                                                  | 最初の試行でフォームが出て判断できる（「端末が確認をやり直しました」が出ない）。タップ → フォーム、承認 → 完了の秒数と、`sign` の `N ms` を控える。**T5 の自動署名の項目（(1)）は、T4 と自動の署名の準備が成功したときだけ行う**。準備ができなければ T5 の (1) は未実施と記録し、T5 の (2)(3)（競合・同期の通知、古い承認通知の終端）は行う                                                                                                                                                      |
| T5  | **通知が積もらない**（I3c。31 秒後の片付け、古い通知の終端）         | T4 の接続のまま、(1) ロックして `sign --delay 15` を 2〜3 回（自動署名の通知）。(2) 二台目があれば、iPhone のロック中に二台目で端末の追加や同時の承認を行い、競合・同期の通知（「アカウントの更新があります」など）を起こす。結果が出たら、**ロック画面に出た最後の通知の時刻（スクリーンショットで控える）から 31 秒以上**待って Rime を前面に出す。前面に出す直前と直後の通知センターの件数を記録する。(3) 最後に、古い承認通知: 鍵を消して新しい URI で `connect`（承認通知が出る）→ **判断せずに**ロックしたまま受付期限（既定 300 秒）を過ぎるまで置く → 通知をタップ | 前面に出したあと、一時の通知（署名の要求・アカウントの更新）が消える（前回は 4 件が積もった。片付けの基準は通知ごとの表示から 31 秒）。古い承認通知は、サーバの結果に応じて「承認しました」「拒否しました」「期限切れ」「終了しました」のどれかを出す。**再現できない項目（二台目がなく競合・同期の通知が出ない、利用者による通知の消去、古い通知の終端）は「未判定」と記録する**。自動署名の通知だけでは、承認通知の終端は確かめられない。設定 → 通知 → Rime のロック画面のプレビューも確かめる |
| T6  | **承認待ちと復元**（I3a・I3c）                                       | 新しい URI で `connect`。フォームが出たら**判断せずに** Rime を App スイッチャーで終了 → PC に応答が届いていないことを確かめる → 受付期限内に前面で開き直す → 承認。続けて、新しい URI で「最小」のカードを選び、「つなぐ（最小）」で接続し、`sign` を送る                                                                                                                                                                                                                                                                                                                 | 開き直したフォームが戻り、承認後に「承認しました」と PC の `connected`。`sign` も確認が出て、承認後に `signature VALID`                                                                                                                                                                                                                                                                                                                                                                          |
| T7  | **二台での承認**（二台目があれば。任意）                             | 二台目（別の iPhone、または T8 で追加した PC の端末）で通知を有効にできている状態で `connect`。片方で承認する。**二台目がまだなければ T8 を先に行い**、追加した端末で通知を有効にできたときだけ T7 を行う（有効にできなければ未実施）                                                                                                                                                                                                                                                                                                                                      | もう片方も同じ判断を採用して「承認しました」になる。PC の `connected` は 1 回                                                                                                                                                                                                                                                                                                                                                                                                                    |
| T8  | **QR での端末の追加**（I5・I5b）                                     | PC のブラウザで `$RIME_ORIGIN/join` を開き（新しい端末の役。「招待コードを作る」）、QR を出す。iPhone の Rime の「端末」→「端末を追加する」→「QR を読み取る」でカメラの許可 → 読み取り → 名前 → 追加。下の「QR の確認項目」も見る                                                                                                                                                                                                                                                                                                                                          | 招待コードの欄に入り、追加が通る。許可を拒否したときは理由と貼り付けへの案内が出る                                                                                                                                                                                                                                                                                                                                                                                                               |
| T9  | **診断の導線**                                                       | PWA（URL バーなし）のホームの「通知」の欄の「通知の診断」を押す。「更新」「コピー」を押す                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | URL を打たずに `/diagnostics` が開き、直近 128 件が UTC で出る。コピーに鍵・本文・bunker URI は含まれない                                                                                                                                                                                                                                                                                                                                                                                        |
| T10 | **実クライアント nokakoi**（オーナーの決定。試験用のアカウントだけ） | 新しい bunker URI を作り、PC か iPhone のブラウザで公開の Web クライアント nokakoi を開いて、その URI で接続する（Rime の確認ページで承認）。接続できたら、試験用の投稿を 1 回だけ署名させる（本文は試験用の文字列だけ。投稿を送ると公開のリレーに流れうる）。本人のアカウント・本物の鍵は使わない。結果は接続と署名を分けて記録する                                                                                                                                                                                                                                       | nokakoi が接続済みになり、投稿に署名できる。Rime の側の通知・確認ページの流れは T1〜T6 と同じ。終わったら nokakoi の側の接続を消し、「後片付け」の 1 で Rime の接続も失効させる                                                                                                                                                                                                                                                                                                                  |

**B. 観測で何を見るか**（宛先の設定と読み方は Luca。イベントの定義は [web-observability.md](web-observability.md)、メトリクスは [server-observability.md](server-observability.md)）

| ID  | Sentry のイベント・段階（`environment:iphone`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Grafana のメトリクス・Loki・診断                                                                                                                                                                                                                                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| T0  | **Web の観測を使うときだけ**: `sw.boot`（`ready_ms`）と `page.start`（`display` が `standalone`、`controlled`）が届く。既定（Web の観測なし）では**未実施**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Mimir に `rime_relay_connections` ほか `rime_` の系列。Loki の `{service="rime-server"}` に `event` が `server_listening` の行                                                                                                                                                                                                       |
| T1  | `push.received`（`kind` が `job`、`cold` が false）→ `click.received` → `click.timeline`（`outcome` が `ok`、`steps` が `click>click-focus>click-navigate>click-message>click-done`）→ `page.confirm_shown`（`via_message`）。タップなしで移ったときは click 系が出ないことがある（合格）。**`click.received` が無いことだけでは、タップが SW に届かなかったとは断定しない**（送信の失敗・頻度の上限・初期化前のバッファでも欠ける）。主な根拠は診断の `click` 系の行（SW が自分の端末に書く）。`click.timeline` の `steps` が途中で止まっていれば、その段階が原因の候補                                                                                                                                                                          | 診断（`/diagnostics`）の `click` → `click-focus` → `click-navigate` → `click-message` → `click-done`。**`click` の行が無ければ、タップが SW に届いていない候補**（前回の BUG-1 の形）                                                                                                                                                |
| T2  | T1 と同じ。`page.confirm_shown` の `via_message` が true なら、SW のクリックの遷移の合図を受けて開いた                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 診断は T1 と同じ                                                                                                                                                                                                                                                                                                                     |
| T3  | T1 と同じ                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 診断は T1 と同じ                                                                                                                                                                                                                                                                                                                     |
| T4  | `push.received`（`cold` が true、`since_boot_ms`）、`sw.boot`（`ready_ms`）、`job.claimed`（`push_to_claim_ms`）、`job.approval_requested`（`push_to_ask_ms`）、`job.progress` の `stage` が `signing`・`signed`（`push_to_stage_ms`）、`job.timeline`（`sign_ms`、`complete_ms`、`claim_to_end_ms`、`push_to_end_ms`、`lease_renews`）。**claim〜signed ＝ 同じ `attempt` の `job.claimed` の `push_to_claim_ms` と `job.progress`（`stage` が `signed`）の `push_to_stage_ms` の差**。`attempt` が違う組は引かない（再配送・再開は別の試行）。承認後の再開側の claim〜signed と、最初の push の claim は区別する（再開側は `trigger` が `resume`）。同じ `attempt` の組が見つからないとき（重なりによる欠け）は、時間を出さず「欠け」と記録する | `rime_job_push_to_claim_seconds`、`rime_job_claim_to_publish_seconds`、`rime_job_push_to_publish_seconds`、自動署名は `rime_job_automatic_wait_seconds`。再配送が出たら `rime_job_leases_expired_total` が増え、Sentry の `push.received` が同じ時間帯に複数ある。診断は `push` → `claim` → `ask` → `pending` → `decide` → `decided` |
| T5  | `job.timeline` の `notification_failed`（true の回は通知の表示が失敗）・`mailbox_failed`、`sw.error`・`page.error` が無いこと。通知センターの件数は目視し、片付けの呼び出しは端末の診断で照合                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 診断の `notification-failed`・`mailbox-failed`・`notice-cleanup-close` の行                                                                                                                                                                                                                                                          |
| T6  | `job.claimed`、`job.approval_requested`、`job.timeline`（`outcome` が `deferred`）、開き直し後 `job.progress`（`stage` が `resumed` → `signing` → `signed`）、`job.timeline`（`trigger` が `resume`、`outcome` が `decided`、`mode` が `approval`、`approval_wait_ms`）が**揃うこと**を見る。shared では、承認待ちに入ると最初の `job.timeline` が `deferred` で閉じ、通知を出したときの `job.approval_requested` は**別の `attempt`** で出ることがある。**イベントの到着順は合格の条件にしない**（`attempt` と `trigger` で組にする）                                                                                                                                                                                                            | `rime_job_approval_waits_started_total` +1、`rime_job_approval_wait_seconds`、`rime_jobs_completed_total{mode="approval"}` +1。診断は `ask` → `pending` → `resume` → `decide` → `decided`                                                                                                                                            |
| T7  | 先着でない端末の `job.timeline`（`outcome` が `released`・`duplicate`・`held` など）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `rime_jobs_completed_total` が 1 つのジョブにつき 1 しか増えない。診断は後着の端末の `released`                                                                                                                                                                                                                                      |
| T8  | 専用のイベントはない。`page.error` が無いことは、カメラ・module worker・CSP が成功した証明にはならない（拾えない失敗がある）。**画面の結果が根拠**。必要なら、Mac の Safari の Web Inspector で console の CSP 違反を見る（用意できなければ「console は未確認」と記録）                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | なし                                                                                                                                                                                                                                                                                                                                 |
| T9  | 専用のイベントはない                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 診断に `click` 系と `resume`・`replayed` の行が T1〜T6 の分だけ並ぶ                                                                                                                                                                                                                                                                  |

サーバの Sentry には、失敗（`rime_errors_total` の種別）のときだけ届く。**届かないのが正常**。再配送などで同じジョブの push が
重なると、段階の分類と所要時間の一部（`sign_ms` など）が欠けうる（[web-observability.md](web-observability.md) の「依存と制約」）。
重なりが見えたら、その時刻とジョブの前後を記録に残す。

**QR の確認項目（T8）**: I5（カメラ。PR #54）と I5b（招待の QR。PR #57）の実機の項目。**本番ビルドで行う**（手順 1 のビルド。dev サーバではない。
本番の CSP がかかる）。PC で用意できない項目（`nostrconnect://` の QR など）は、できなかった理由を記録する（未実施）。

1. `/join` の QR が鮮明で、周囲の余白が白い（システムのライト・ダークの両方）。
2. iPhone の PWA で、カメラの許可のダイアログが出て、背面カメラの映像が出る。Safari のタブでも同様（ホーム画面から開いた PWA が本題）。
3. 実際の招待コード（長い）の QR が、通常の距離で読める。部屋が暗い・画面の反射があるときも試す。画面を回す・拡大しても壊れない。
4. module worker が起動する（読み取りが動けばよい）。console に CSP 違反が無いことは、Web Inspector が使えるときだけ確かめる（使えなければ未確認）。
5. 許可を**拒否**したとき、理由と貼り付けへの案内が出る。
6. 許可のダイアログが出ている間に画面を移る・タブを切り替える・ロックする → 許可のあとに映像が始まらず、インジケータが消える。
7. **読み取り後・取り消し後・ホーム画面へ戻った後**に、カメラのインジケータが消える。
8. ほかのアプリがカメラを使っている間のエラーの表示。ロック・背景からの復帰後に読み取りが失敗扱いになり貼り付けへ案内されること。
9. QR を読み取っただけでは追加が走らない（「追加」を押すまで要求が出ない）。
10. BarcodeDetector が無くても、**招待の QR と `nostrconnect://` の QR の両方**を読める。`nostrconnect://` の QR は、QR を出せる Nostr クライアントが
    あるときだけ（「接続」のページの「QR を読み取る」）。無ければ、その旨を記録して未実施。
11. 10 分後に QR とコードが消え、「作り直す」で新しい読める QR が出る。

**SAS の確認項目（絵文字での照合、カメラなしの端末の追加）**: I4d-3（PR #104）と I4d-3+（PR #106。失敗の文言）の実機の項目。
**本番ビルドで行う**（QR と同じ）。端末の役は次のとおり（設計 4.5.2 の D1・D2）。

- **D1（追加する側）**: 登録済みの iPhone の Rime（ホーム画面の PWA が本題。Safari のタブでも同様）。「端末」の
  「端末を追加する」（「心当たりのある端末だけ追加してください」の注意の下）で、照合コードを入力する。
- **D2（追加される側）**: 2 台目の端末か PC のブラウザで `$RIME_ORIGIN/join`（「この端末を追加してもらう」）を開く。
  照合コードを作って表示する。**まだ登録していないブラウザのプロファイル**を使う（登録済みなら「この端末はすでに登録されています。」と
  出て進めない。T8 で PC のブラウザを追加したなら別のプロファイル）。PC の Chromium なら、試験ごとに
  `--user-data-dir="$(mktemp -d)"` で新しいプロファイルを作れる。
- 両方とも同じ `$RIME_ORIGIN`（https のホスト名のオリジン）で開く。**IPv6 のリテラルのオリジン（`https://[…]`）は、Web の
  端末の追加の対象外**（設計 4.5.2。HTTP の認証が受け付けない）。トンネルの URL はホスト名なので当たらない。試験はしない。

**始める前に（試行の上限）**。照合の開始は、ブラウザのプロファイルとオリジンごとに**直近 24 時間で 3 回まで**。
D1 の最初の取得が [SAS-C 8.2](sas-code.md#82-d1-の枠の返し方c2設計の約束の変更) の条件で終わり、同じリースで
取引が確定したときだけ「この照合では、1 日の照合の回数を使っていません。」が出る。中止した回や絵文字まで進んだ回は枠を使う。
iPhone は試験の後もこのアカウントの端末なので、下の 1・4 で 2 回を使い、残りの 1 回は 5（期限切れ）か、やり直しに取っておく。

**同じ D2 の照合コードの数**（D2 の鍵は、ブラウザのプロファイルごとに 1 つ）。中継と端末で、別々に数える。

- **中継**: 同じ D2 の鍵の受け渡し場所は、**作成から 10 分（600 秒）の間、2 件まで**。中止したもの・相手が来なかったものも、
  10 分の期限までは数える。3 件目の作成には 429 を返し、D2 は「中継が照合コードの作成を制限しました。」で照合を終える（再送しない）。
- **端末（D2 の Web）**: 照合コードの作成を送る**直前に、印を記録**する（応答が届かなくても印は残る）。同じオリジン・同じ D2 の鍵の印が
  **直近 12 分**（中継の 10 分に、署名の時刻のずれの窓 2 分を足したもの）に 2 件あれば、3 回目を通信と 24 時間の回数の前に止め、
  「この端末に最近の照合コードの作成を試みた記録が 2 件以上あります。…」と出す。印を記録する前に止まった試行は 12 分の件数に
  数えない（開始の記録を済ませていれば 24 時間の回数は使う）。印の後、送る前の検査や中断で止まった試行は、作成を送っていなくても
  印が残り、12 分の件数に数える。

1. **片方だけの「同じ」では追加されない**（不一致の扱い）。D2（PC）の `/join` で「カメラを使わず絵文字で照合する」→
   「照合コードを作っています…」→ 照合コードの枠（8 桁の数字、4 + 4）と「相手の端末の応答を待っています…」が出る。iPhone の「端末」→
   「端末を追加する」で、「照合コード（8 桁の数字）」の枠にその 8 桁を**手で**入力する。そろうと「絵文字で照合する」を押せる。
   「絵文字で照合する」→「照合の準備中です。」→ 両方の画面に**同じ 7 個の絵文字**（「1番目・…」の番号、日本語と英語の名前つき）と
   「2 つの画面を並べて、7 個の絵文字が同じ順で同じか、1 つずつ確かめてください。」が出る。**iPhone で「7 個とも同じ順で同じ」**を
   押す →「この端末では「同じ」を選びました。相手の端末の確認を待っています…」。**PC では「違う・中止」**を押す。
2. 1 の後、iPhone の「照合画面を閉じる」→ 同じ照合コードをもう一度入力して「絵文字で照合する」→「使用済みの照合コードです。
   新しい端末でコードを作り直してください。」が出る（照合を始めず、24 時間の回数も使わない）。
3. **同じ D2 の 3 つ目は作られない**。**1 で PC が中止した直後に**（1 の照合コードを作ってから 12 分以内に）続けて行う。PC で
   「照合画面を閉じる」→「カメラを使わず絵文字で照合する」→ 照合コードが出たら「中止する」（2 つ目）→「照合画面を閉じる」→
   もう一度「カメラを使わず絵文字で照合する」。iPhone は使わない（回数を使わない）。1 で中止の知らせが届かず 10 分待った、途中で
   中断した、などで 1 の作成から 12 分を過ぎると、1 つ目の印が窓から外れて 3 つ目が作られる（D2 の 24 時間の 3 回目を使う）。
   そのときは 3 を「未実施（窓を過ぎた）」と記録し、作られた 3 つ目は「中止する」で終える。
4. **一致したときだけ追加される**。iPhone で 2 の画面の「照合画面を閉じる」を押し、照合コードの欄に戻す。PC で**新しいプロファイル**
   （D2 の鍵が変わるので 3 の数に当たらない）の `/join` を開き、1 と同じに照合コードを作る。iPhone の「端末を追加する」で「名前」
   （例: `sas-test`）を入れ、「種類」は「ブラウザ」のまま、照合コードを入力して「絵文字で照合する」。両方の 7 個を 1 つずつ見比べ、
   **両方で**「7 個とも同じ順で同じ」を押す。
5. （時間があれば）**期限切れでは追加されない**。iPhone で 4 の成功の文に焦点があることを確かめ、「閉じる」を押す。
   一覧の上の成功の文が一つと、新しい端末があることを確かめ、追加のシートを開き直す。新しいプロファイルの D2 で
   1 と同じに絵文字まで進め、どちらも押さずに
   10 分待つ。iPhone の 3 回目を使う。
6. （5 の後、iPhone の 3 回を使い切ったときだけ）iPhone で 5 の画面の「照合画面を閉じる」を押し、まだ使っていない照合コード（新しいプロファイルの D2 で作ったもの）を入力して
   「絵文字で照合する」→ 回数の上限の表示を確かめる。

**SAS-C C2 のマージ前にオーナーが行う実機確認**（[UI-S5 8.6](ui-s5-plan.md) の 1 と 5）。検証用の同じ HTTPS
オリジンの本番ビルドを、登録済み iPhone のホーム画面から開く。相手は未登録の PC プロファイルで `/join` を開く。
実機の多数の回は 24 時間の枠を使うので、必要な場合は別の検証用オリジンと登録済み端末を使うか、枠の回復を待つ。

1. 準備中、相手の応答待ち、絵文字の「同じ」の前と後、照合済みの各段階で、新しい試行を用意して「×」とシート内の
   「中止する」または「閉じる…」を一回ずつ確かめる。準備中・照合済みなど短い段階には検証環境で対象の応答を一時的に遅らせる。
   確かめの窓の題と文、決めた後の一覧の文、PC 側の表示を段階と操作ごとに記録する。閉じた後の文は UI-S5 2.4・2.5 の表と照らす。
2. 別の試行で、両端末で 7 個を確かめて「同じ」を押す。iPhone のシートの成功文が見え、読まれる位置に焦点があること、
   「閉じる」でシートが閉じて一覧の上に成功文が一つだけ残ること、PC の完了と追加先のアカウントが見えることを確認する。
   端末の一覧を含め画面を撮る。照合コード、アカウント識別子、認証情報は写真から外す。
3. 照合コードの入力も同じ iPhone で確認する。8 個の枠で数字のキーパッド、前後の空白・区切り・全角を含む貼り付け、先頭の 0、
   選択範囲の削除、キーボードを出したままボタンに届くことを確かめる。VoiceOver で欄一つのラベル、説明、エラーと、
   8 桁がそろったときの一文を聞く。`one-time-code` の候補が出た場合、選ぶだけでは試行が始まらないことを確かめる。
   別サービスの候補が紛らわしい場合は、候補の値を記録せず、候補をどう見分けられたかを残す。
4. PC に出た 8 桁と一字違う 8 桁を入力して、中継で試行を確認できなかった文と、回数を使っていない補足を確認する。
   PC のコードを正しく入力して絵文字へ進めることを確かめる。残りの項目は [SAS-C 10.4](sas-code.md) に沿って確認する。

**合格のしるし**:

| 項目 | 合格のしるし                                                                                                                                                                                                                                                                                                                                                                                            |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | PC に「この端末で中止しました。」、iPhone に「中継で相手側の中止通知を受け取りました。」（中止の知らせは届かないことがある。届かなければ iPhone は「相手の端末の確認を待っています…」のまま、10 分で「10 分が過ぎました。最初からやり直してください。」か「中継の受け渡しが終わりました（時間切れ、または見つかりません）。」）。iPhone の一覧に端末が増えない（「追加中」も出ない）。PC は追加されない |
| 2    | 「使用済みの照合コードです。…」が出て、絵文字の画面に進まない                                                                                                                                                                                                                                                                                                                                           |
| 3    | 3 つ目は照合コードが出ず、「この端末に最近の照合コードの作成を試みた記録が 2 件以上あります。約 N 分待ってから照合コードを作るか、照合画面を閉じて QR の招待コードで追加してください。」が出る                                                                                                                                                                                                          |
| 4    | 両方で「この端末で絵文字の照合を確認しました。端末の追加を続けています…」のあと、iPhone の上に「端末が追加されました。」、一覧に 4 の名前で「ブラウザ・有効」の行が増える。PC に「追加されました。この端末でも署名の要求を受けられます。」と「どのアカウントに加わったか」が出る。これがそろわずに終わった回は合格にしない（下の「片方でも登録に進んだしるし」の「確認できていない」）                  |
| 5    | 両方に「10 分が過ぎました。最初からやり直してください。」か、片方に「中継の受け渡しが終わりました（時間切れ、または見つかりません）。」。どちらも追加されない                                                                                                                                                                                                                                           |
| 6    | 「このブラウザでの照合は 24 時間に 3 回までです。時間をおいてお試しください。」が出て、絵文字の画面に進まない                                                                                                                                                                                                                                                                                           |

**照合の成立の前と後で、判定を分ける**。照合の成立は**端末ごと**に決まる。その端末で「同じ」を押し、相手の確認も検証できたら、
その端末は「この端末で絵文字の照合を確認しました。端末の追加を続けています…」を出して、登録に進む。相手の端末は、まだ照合中の
ことがある（たとえば iPhone が PC の確認を先に受け取ってから「同じ」を押すと、iPhone は登録に進むが、iPhone の確認が PC に届く前に
送信が滞れば、PC は照合中のまま 10 分で終わりうる）。

- **両方とも成立の前**に終わった回は、**どちらの端末も追加されない**のが合格。どちらの端末にも「この端末で絵文字の照合を確認しました。…」が
  出ず、iPhone の一覧に増えない（「追加中」も出ない）ことを見る。1・2・3・5・6、絵文字の画面で「違う・中止」「中止する」を押した回、
  10 分を過ぎた回、中止の知らせを受けた回がふつうこれに当たる。PC は「この端末を追加してもらう」のまま。
- **片方でも登録に進んだしるし**（どちらかの端末の「この端末で絵文字の照合を確認しました。…」、iPhone の一覧の「追加中」）があれば、
  4 の合格のしるし（iPhone の「端末が追加されました。」と一覧の「ブラウザ・有効」、PC の「追加されました。…」）がそろったときだけ合格。
  そろわずに終わった回（成立の後に「中止する」を押した、「追加の結果を確認できませんでした。新しい照合コードでやり直してください。」・
  「この端末で追加の待機を中止しました。」で終わった、**片側だけが成立して相手は失敗や 10 分で終わった**、など）は、**合格にも不合格にも
  せず「確認できていない」と記録する**。サーバで登録が確定している場合があり、画面からは追加されたかが分からない。**両方の端末**の
  最後の表示を書き写し、iPhone の「端末」を開き直した一覧と、PC の `/join` を開き直した表示を見て、その時の状態（増えたか、
  「追加中」「有効」か）を書き添える。

途中で終わった回は「照合画面を閉じる」でやり直す（新しい照合コードを作る）。

**失敗の表示の読み方**（照合の画面の赤い文。PR #106 で、端末が確かめたことだけを言うように分けた）:

| 分類                               | 画面の文言（先頭）                                                                                                                                                                                                                                                                                                                                                                                                                                               | 読み方                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 送っていない（端末の中で止まった） | 「この端末で照合の準備を終えられませんでした。」、「この端末で次の通信を準備できませんでした。照合を終了しました。」                                                                                                                                                                                                                                                                                                                                             | 照合コードの作成（前者）や次の通信（後者）を送る前に、署名・記録・検査が失敗した。中継の状態ではない                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 送ったが確認できない               | 「照合コードの作成を中継が受け付けたかどうかを確認できませんでした。」、「照合コードの作成を完了できませんでした。」、「中継とのやり取りの結果を確認できませんでした。照合を終了しました。」                                                                                                                                                                                                                                                                     | 3 つで分かることが違う。(1)「受け付けたかどうかを確認できませんでした」: 作成の印を記録した後、時間切れ・読めない応答・例外で終わった。作成が送られたか、中継に受け付けられたかは分からない（送られていない場合もある。同じ試行の前の作成がこの状態のまま、後の署名・記録・時計合わせで止まったときも、この文言になる）。中継に受け渡し場所が残っているかもしれない。(2)「作成を完了できませんでした」: 作成には中継が 401 と応答した（届いたことは確か）が、その後の時計合わせか、送り直す前の処理で例外になった。どちらかは区別できない。(3)「やり取りの結果を確認できませんでした」: 作成の後の要求（相手の値の読み取り・自分の値の送信）が、時間切れ・読めない応答・例外で終わった。(1)・(2) は端末の印が残るので、12 分の 2 つに数える。待つか QR の招待コードで追加する |
| 中継の拒否                         | 「中継に受け付けられませんでした。」、「中継の受け渡しが終わりました（時間切れ、または見つかりません）。」                                                                                                                                                                                                                                                                                                                                                       | 中継が読める応答で断った（404 は受け渡しの終わり・存在しない）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 中継の作成の制限（429）            | 「中継が照合コードの作成を制限しました。」                                                                                                                                                                                                                                                                                                                                                                                                                       | 照合コードの作成が 429 を受けて**その場で終わった**（再送しない）。中継の数に当たった。中継は、同じ D2 の鍵の 10 分に 2 件のほか、同じ送り元（IPv6 は /64 の単位）の 8 件と、全体の 256 枠でも 429 を返す。全体の枠は、有効な受け渡し場所と、期限切れの直後（約 2 分）に残す SID の記録（同じ照合コードの作り直しを防ぐもの）を合わせて数えるので、有効な場所が 256 件より少なくても当たることがある。端末の印（同じ鍵の 12 分に 2 件）が見るのは最初のものだけなので、同じ PC で新しいプロファイルを続けて使うと、送り元の数に当たることがある。時間をおくか QR の招待コードで追加する                                                                                                                                                                                       |
| 不一致                             | 「照合に失敗しました。途中の値が合いませんでした。」                                                                                                                                                                                                                                                                                                                                                                                                             | 相手の値の検証が端末で失敗した。通常の操作では出ない。出たら時刻と両方の画面を記録して報告する（同じ照合コードを別の端末でも入力していないかも書く）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 時計合わせの失敗                   | 「この端末と中継の時刻合わせを完了できませんでした。照合を終了しました。」                                                                                                                                                                                                                                                                                                                                                                                       | 時計合わせの要求（`GET /v1/server`）の通信が失敗した。受け渡し場所の状態ではない                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 照合を完了できなかった             | 「この端末で照合を完了できませんでした。登録には進んでいません。」                                                                                                                                                                                                                                                                                                                                                                                               | この端末の確認・完了の処理の例外。相手の値が違うとは言っていない                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 中止・期限                         | 「この端末で中止しました。」、「中継で相手側の中止通知を受け取りました。」、「10 分が過ぎました。」、「この試行は閉じられました。」                                                                                                                                                                                                                                                                                                                              | 自分か相手の中止、各端末の 10 分、別のタブ・再読み込みで閉じた                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 始める前に止まった                 | 「このブラウザでの照合は 24 時間に 3 回までです。」、「使用済みの照合コードです。」、「この端末に最近の照合コードの作成を試みた記録が 2 件以上あります。」、「試行の記録より端末の時計が戻っています。日時を確認してください。」、「この端末で、別の追加や登録の準備がまだ終わっていません。終わってから、もう一度お試しください。終わらないときは、アプリを終了して開き直してください。」、「このブラウザでは端末を安全に追加するための機能が利用できません。」 | 照合の通信の前に止まった。最後の 2 つは、別の追加や登録（別のタブか、この画面の前の追加）が終わるのを待つ（終わらないときはアプリを終了して開き直す）、対応するブラウザで開く                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

この表の失敗は、**その表示を出した端末**が照合の成立の前に止まったことを言う。相手の端末のことは言わない。相手の端末も成立の前に
終わり（「この端末で絵文字の照合を確認しました。…」が出ていない）、iPhone の一覧に「追加中」も出ていなければ、端末は追加されない
（iPhone の一覧に増えず、PC は「この端末を追加してもらう」のまま）。その場合に追加されていたら、**重大**として時刻と両方の画面を記録して
報告する。相手の端末が成立していた回は、上の「確認できていない」の扱い。

**SAS の記録するもの**: 1〜6 の各回について、試験の番号、revision、UTC の時刻（照合コードを作った・絵文字が出た・押した・結果が出た。
秒まで）、どちらの端末で何を押したか、画面の文言（そのまま書き写す）、iPhone の一覧の結果（増えたか、名前と「有効」など）、
iOS のバージョンと PWA か Safari のタブか、D2 の端末・ブラウザとそのバージョン。7 個の絵文字が両方で同じだったか（違ったら**重大**）。
**照合コード（8 桁）・鍵は記録と写真に入れない**。写真は絵文字の画面と結果の画面にとどめ、照合コードの欄と、PC の「どのアカウントに
加わったか」の値は写さないか隠す。照合コードをチャットや共有メモで渡さない（手で入力する）。

**PC のループバック再試験**。リポジトリのルートで、Node、Chromium または Chrome、手順 1 のビルド依存を用意する。
合成 Push を使うため、実機での Apple Push と通知タップは別途確認する。WebApp はローカル検証用のオリジンでビルドし、
試験の版と `VITE_RIME_JOB_PROTOCOL` をそろえる。

```sh
export PUBLIC_RIME_WEB_ORIGIN=https://localhost:8443
VITE_RIME_JOB_PROTOCOL=1 just build &&
  node scripts/chromium-handoff.mjs &&
  VITE_RIME_JOB_PROTOCOL=2 pnpm --filter @rime/web build &&
  node scripts/chromium-handoff.mjs --shared --scenario cold &&
  node scripts/chromium-handoff.mjs --shared --scenario foreground &&
  node scripts/chromium-handoff.mjs --shared --scenario restore
```

`--chromium /path/to/chromium` で実行ファイルを指定できる。既定は PATH 上の `chromium`。通常はブラウザのサンドボックスを使う。
サンドボックスを確保できない隔離済みの検証環境でのみ、必要に応じて `--no-sandbox` を付ける。
Unix ソケットのパスが長すぎる環境では `TMPDIR=/tmp` で実行する。

- 版 1 は、閉じた WebApp に合成 Push を届けて確認ページを開き、ログ追記を保留した状態で判断の受理を確かめて SW を停止する。
  リース満了後の再配送で同じ画面から再承認し、クライアントの接続、判断記録、1 回の complete、両試行の診断を検証する。
- 版 2 の `cold` は、SW を停止した後に通知の `#approve` 付き URL で開く動作を再現する。`foreground` はホームからの遷移と、
  確認中の再配送で静かな一時通知が 1 件だけ表示されることを検証する。`restore` は背景で停止していたホームを前面に戻す。
  各モードで「つなぐ（基本）」から進み、クライアントの接続、判断と応答履歴の記録、1 回の complete を確かめる。

使い捨ての鍵、サーバーデータ、Chromium プロファイルは実行後に消える。

BUG-1 と承認待ちの再テストだけを行う場合は、T4〜T5 のあとに条件 A・D を補う。I6 C6 のロック中の署名は手順 7 の条件 A・B を行う。

### 6. ベースライン: ロックしていない署名

iPhone を、**Rime のホーム（`/`）を表示した状態から、iOS のホーム画面に戻した**状態にする（確認ページ `/confirm` は閉じてある）。
画面は点けたままでよい。PC から:

```sh
node tools/nip46-probe.ts sign
```

期待: `response received after N ms`、`signature VALID (verified with nostr-tools)`、`content unchanged`、終了コード 0。
**最初の署名の公開鍵は、検証・本文・タグがすべて通ったあとにだけ記録され**、以降の署名はこの鍵と照合される
（`same as the first signature`）。違う鍵なら終了コード 3。この N が、ロックなしの基準値。
Rime の画面には、アカウントの公開鍵を表示する所が見当たらない（`5a44ca2`）ので、画面との照合はできない。公開鍵が分かる
別の手段があれば `--expect-pubkey <64 桁 hex>` で渡すと、それと一致したときだけ合格になる。（`main` でも見当たらない。表示が入ったら、ここで画面の値と照合する）

iPhone には shared では「要求を自動処理しました」か「要求を処理しています。開くと状況を確認できます」か「要求を受け取りました。開くと状況を確認できます」、legacy では「署名の要求があります」の一般通知が出ることがある。署名が終わった後も、最短の表示時間と次の片付けの契機までは残りうる。**通知の出方は観測として記録するだけで、
合否には使わない**（合否は PC の結果）。

画面を点けて Rime を開いた状態でも 1 回試す（参考。ロック中の試験の代わりにはならない）。

### 7. 本番: ロック中の署名

PC で、送信を遅らせて実行する（この間に iPhone をロックする）:

```sh
node tools/nip46-probe.ts sign --delay 15 --timeout 90
```

- **開始時の状態を毎回そろえる**: Rime のホーム（`/`）を表示 → iOS のホーム画面に戻す → 確認ページ `/confirm` が
  開いていないことを確かめる。その状態から、カウントダウンの間に**サイドボタンでロック**する（Face ID / パスコードは通さない）。
  確認ページが開いたままだと状態が毎回変わるので、開始時の状態をそろえる（処理するのは常に SW）。
- **PC に結果が出る（または時間切れになる）まで、iPhone に触らない・ロックを解除しない。**
- 見るもの: PC の出力（署名が届いたか、`VALID` か、何 ms か）、iPhone のロック画面に通知が出たか（文言は一般のものだけか。
  `auth_url` やクライアント名が出ていないか）。
- 結果が出たあとにロックを解除して、記録する（表は手順 9）。**解除後に届いた応答は、ロック中の結果として数えない。**

**条件を変えて繰り返す**（順に。結果が出るたびに記録）:

| #   | 条件                                                                          | 目的                                                                    |
| --- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| A   | ロックしてすぐ（15 秒）。上のコマンド（開始時の状態は上のとおり）             | 基本の合否                                                              |
| B   | ロックして **5 分以上**置いてから（`--delay 330` など）                       | しばらくロックした iPhone でも起きるか                                  |
| C   | iPhone を**再起動し、一度もロックを解除しないで**送る（アプリは開いていない） | 再起動後は端末のデータ保護で読めない可能性が最も高い（失敗してよい）    |
| D   | 許可していない kind: `sign --kind 7 --delay 15` を、ロック中に                | ロック中の SW が許可の範囲を守るか（署名ではなく `kind_not_permitted`） |
| E   | 権限を外した直後（下の説明）                                                  | ロック中の SW が**最新の権限**で判断するか（古い権限で署名しないか）    |

D の期待: `FAILED: kind_not_permitted`（署名は返らない）。時間切れではなく、**ロック中の端末が拒否の応答を返した**
ことを示す。E は、Rime の「クライアント」で、このクライアントの権限を「公開鍵を教える」だけにして（署名の許可を外して）
から、iPhone をロックし、`sign --delay 15`。期待: `FAILED: method_not_permitted`（署名は返らない）。試験のあと、
「クライアント」で権限を設定し直す（または手順 5 をやり直す）。

### 8. 結果の読み方

**合否は PC の結果（終了コードと出力）で決める。** iPhone の通知の有無・消失は、観測として記録するだけで、合否や
失敗の段階の根拠にしない（理由は「うまくいかないとき」）。

| PC の表示                                                                           | 意味                                                                                                                                        |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `signature VALID`、終了コード 0                                                     | **合格**: ロック中の Push → SW → 署名 → 応答までが通った。`response received after N ms` が所要時間（クライアントが送ってから受け取るまで） |
| `signature INVALID` / `DIFFERENT from the expected key` / `content CHANGED`         | 署名は届いたが不正（署名・鍵・本文・タグのどれかが期待と違う）。終了コード 3。**重大**。`id` と `pubkey` を控えて報告する                   |
| `FAILED: kind_not_permitted`・`method_not_permitted`・`not_connected`・`blocked` 等 | 端末が**拒否の応答**を返した（SW は動いている）。D・E では期待どおり。ほかの条件で出たら、権限が古い・消えた（接続からやり直す）            |
| `FAILED: nostr-tools/nip46: timeout after …ms waiting for "sign_event"`             | 応答が来なかった。原因は 1 つに決められない（「うまくいかないとき」の候補を、観測と合わせて絞る）                                           |
| `FAILED: the relay did not answer the subscription…`                                | PC から Relay の購読が確立しない（トンネルの WebSocket、`--relay` の指定、サーバが落ちている）                                              |
| `FAILED: unexpected error (details withheld)`                                       | 上のどれでもない失敗。詳細は秘密を出さないため表示しない。サーバ・トンネル・iPhone の状態を確かめて再実行する                               |

終了コード: 0 = 署名を受け取り検証できた、2 = 引数の誤り・既存の鍵ファイル・入力の誤り、3 = 署名は届いたが検証に失敗、
4 = 時間切れ・拒否・接続の失敗。

### 9. 記録するもの

各条件（ベースライン、A〜E）について、次を表にして記録に残す。

| 条件 | ロックの実際（継続したか） | PC の結果（終了コード・`FAILED` の文言） | 所要 ms | ロック画面の通知（有無・文言・スクショ） | 備考（iOS のバージョン、解除後の画面の様子） |
| ---- | -------------------------- | ---------------------------------------- | ------- | ---------------------------------------- | -------------------------------------------- |

**C6 再テストの記録**（T0〜T10 の各試験について。T10 は表 A の行のとおり接続と署名を分けて記録する。表 A・B は「C6 再テスト」の節）。観測の側から探せるように、次を残す:

| 項目                 | 控え方                                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 試験 ID と revision  | `T1` など。`git rev-parse --short HEAD`                                                                                                                            |
| 時刻（UTC）          | PC から `connect`・`sign` を送った時刻、通知が出た時刻、タップ、フォーム表示、承認、完了（`date -u +%T`、または PC の出力）。秒まで                                |
| PC の結果            | 終了コード、`connected in … ms` または `response received after N ms`、`FAILED:` の文言                                                                            |
| 診断の画面の値       | `/diagnostics` の「更新」→「コピー」の全文（直近 128 件、UTC、試行 ID）。**時間切れの直後、再試行の前に**採る。試行 ID と、`lease-renew ×N` の回数もそのまま       |
| 画面の様子           | ロック画面・確認ページ（「承認しました」など）のスクリーンショット。ロックが続いたか（人の確認）                                                                   |
| Sentry のイベント ID | イベントの詳細の画面の上部の **Event ID**（32 桁の 16 進）を、試験 ID と時刻（UTC）に並べて控える。`environment:iphone`、イベント名（`click.timeline` など）で探す |
| Grafana のメトリクス | メトリクス名と、見た期間（UTC）、値（件数・ヒストグラムの分位）。`rime_job_*` は試験の前後の差を読む                                                               |
| Loki                 | `{service="rime-server"}` の `event` と、同じ時間帯の行の時刻                                                                                                      |

観測のイベントは、診断の試行 ID と一致するかが**未確認**なので、時刻（UTC）で対応づける。**観測の値（DSN・URL・トークン）、
bunker URI、招待コード、SAS の照合コード（8 桁）は記録に写さない**。Sentry・Grafana の画面を写すときも、URL と DSN を隠す。読む側（Luca）は、この表の
UTC を基準に、Sentry は `environment:iphone` と時刻とイベント名で、Grafana は `instance="rime-dev"` の `rime_` の系列で絞る。

ロックが継続したかは、人の確認が唯一の根拠（SW からは画面のロックを判定できない。`docs/ios-probe.md` と同じ）。**触って
しまった回は、ロック中の結果として数えない。** iOS のバージョンと、iPhone の機種も書く。

## うまくいかないとき

**まず、ロックが原因かどうかを分ける。** ロックしていない状態（手順 6）で `sign` が通らないなら、ロックの問題ではない。
経路（手順 3）、購読（手順 4-5）、権限（手順 5-5）を見直す。

**通知の有無・消失から、Push の到達や署名の成否を断定しない。** Service Worker は通知を出すのに失敗しても処理を続け、
締め切りを過ぎた Push でも通知を試み、締め切りやサーバ側のジョブ終了（他の端末の完了など）でも通知を消す
（`apps/web/src/lib/worker/handler.ts`、`ending.ts`）。通知が消えても署名や応答の公開が済んだとは限らず、出なくても
Push が届かなかったとは限らない。

時間切れ・届かないとき、観測を記録し、次の**候補**を順に確かめる（1 つに絞れなくてよい。PC の結果だけが合否）:

| 観測                                        | 考えられること（候補）と次に見る所                                                                                                                                                                                                                                       |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ロック画面に通知が出ない                    | Push が届いていない（通知の許可: 設定 → 通知 → Rime、ホーム画面のアイコンから登録したか、購読 = ホームの「通知は有効です」、トンネル停止、購読の失効。iOS は通知を出さない Push が続くと購読を失効させる → アイコンを消して手順 4 から）。通知だけ出なかった可能性もある |
| 通知が出て、そのまま残る                    | 最短の表示時間を過ぎた後に Rime を前面に出しても通知が残る場合は、通知が出た時刻と確認ページの文言を記録する。署名処理の成否は PC 側で確認する                                                                                                                           |
| 通知が出て、そのあと消えた（PC は時間切れ） | 署名が済んだ・締め切りに達した・サーバ側でジョブが終わった、のどれでも消える。PC に応答が届かないなら、サーバから Relay への応答の公開や、PC の購読（Relay の経路）も候補。締め切りを `--timeout 150` で延ばして再実行し、応答が遅いだけかを見る                         |
| 何の通知も出ず、PC は時間切れ               | 上の「出ない」と同じ候補に加えて、PC の要求がサーバに届いていない（Relay・トンネル）。手順 3 を再実行し、画面を点けた状態の `sign` が通るかを見る                                                                                                                        |

- **サーバのログ**: 既定の `INFO` ではほぼ無言（起動の 1 行だけ。確認済み）。`RUST_LOG=rime_server=debug` で詳しくなるはず
  （**未確認**）。
- **PWA の画面**: ホームの通知の状態（「通知は有効です」か）、「端末」の自分の行（有効か）、「クライアント」（このクライアントが
  接続済みで、権限がどうなっているか）。確認ページ `/confirm?…` を通知から開いたときの文言（「この確認の受付は終わりました」、
  「この要求は見つかりません」、「すでに判断されています」など）。
- **PC のクライアント**: `FAILED:` の文言（上の表）。ジョブの締め切りは要求から約 120 秒。
- **Relay の経路だけ疑うとき**: iPhone を点灯して Rime を開いた状態で `sign` が通れば、Relay・購読・署名は動いている。
- 古い権限で拒否された（`method_not_permitted` など）が、本当は許可したはず、のとき: 「クライアント」で権限を確かめ、
  設定し直すか、接続からやり直す。

## 後片付け

**この順に行う**（接続の失効の画面は、PWA とサーバが動いている間にしか使えない）。

1. **接続を失効させる**（サーバと PWA を消す前に）: T10 で nokakoi を使ったなら、nokakoi の側でログアウトだけでなく、保存された試験用のアカウントを一覧から削除する。試験で作った接続（クライアント）を WebApp の「クライアント」から削除して失効させる。
   記録に必要な観測の値（Sentry の Event ID・Grafana の値）と診断のコピーは、この前に控え終える。
2. PC のクライアント鍵: `packages/crypto-interop/.probe/`（`nip46-client.json` にクライアント秘密鍵が入る）を消す。`.probe/` は
   `.gitignore` 済みだが、無視されたファイルも `git stash -u` や作業ツリーのコピー・バックアップには含まれる。失効させる前の
   状態を stash・バックアップ・共有フォルダに残さず、残してしまったら接続の失効を先に済ませる。再試験では新しい鍵を作る。
3. PC: サーバ・プロキシ・キットの配信・二つのトンネル・Alloy を止める（Ctrl-C。Funnel は `tailscale funnel --https=443 off`）。
   両方の公開 URL が使えなくなったことを確かめる。`$T`（`master.key`・`vapid.key`・データ・`env.sh`・
   `server-observability.jsonl`・`alloy.alloy`）を消す。
4. **観測の設定**（C6）: リポジトリ直下の `.env.web-observability`・`.env.observability`・`.env.alloy` を消す（DSN とトークンの置き場）。
   DSN が埋め込まれた `apps/web/build/` も消す（`rime-obs.json` だけ消すと、再ビルドなしで送信を止められるが、**効くのは SW が起動し直したとき
   とページを開き直したときから**。稼働中は送り続ける）。シェルに読み込んだ値があれば `unset` する（`. ./.env.*` を `( )` の外で読んだ場合）。
   Sentry・Mimir・Loki に残ったデータの扱いは Luca が決める。
5. iPhone: ホーム画面の Rime のアイコンを消す（SW も消える）。SAS の確認で D2 に使った PC のブラウザのプロファイル（`--user-data-dir` の
   ディレクトリ）も消す（追加された端末の持ち分が入る）。設定 → 通知に残ったら消す。自動ロックを変えたなら元に戻す。
6. 招待コード・SAS の照合コード・bunker URI・クライアント鍵をどこにも残さない（チャット・メモ・クリップボード履歴・シェルの履歴）。

## PC で確かめたこと・確かめていないこと

PC（Linux、Chromium 158 の `--headless`、`--host-resolver-rules` と自己署名証明書でダミーの https ホストに向けた）で、
**`main` の `5a44ca2` にこの PR を載せたもの**に対して確かめた。**外部へのトンネルは
張っていない。本物の Push サービスへも送っていない。**

確認した（コマンドと結果）:

- 手順 1 のサーバ設定のコマンドをそのまま実行: 新しい `mktemp -d` のディレクトリ、`env.sh` の読み込み、`vapid generate` の
  成功（失敗する条件 = 環境変数を設定せずに実行すると rc=1 で `VAPID ok` が出ない）、`invite create`（64 桁のコード）。
  `RIME_PUBLIC_ORIGIN` が http だと起動しないこと。
- `packages/crypto-interop/tools/rime-origin.ts` で、`/`・`/confirm`・`/service-worker.js`・`/manifest.webmanifest` が 200（正しい Content-Type）、
  `/v1/server`・`/healthz` が rime-server へ通ること、存在しない `*.js` が 404、`%2e%2e` で外のファイルが読めないこと、
  `/relay` の WebSocket が `--http1.1` の curl で 101 になること。`--listen 0.0.0.0:…`・`--upstream 10.0.0.1:…` は起動しない。
  `//evil`・`http://evil/x`・`/%zz`・`/a\b` は 400、`//x` の Upgrade も 400 で、プロセスは落ちない。
- Chromium で `https://<ダミー>:8443/register`（上のプロキシの前に TLS を置いたもの）を開き、招待コードと「新しい鍵を作る」で
  **登録が完了**したこと（`main` の `5a44ca2`）。「接続」で bunker URI が作れること。
- `tools/nip46-probe.ts connect`（URI は標準入力）: Relay（`--relay ws://127.0.0.1:8090/relay` でプロキシ経由）に購読し、
  `connect` を送り、確認ページで「イベントに署名する」kind 1 を承認すると `connected in … ms`（約 11 秒、うち約 4 秒は試験側の待ち）。
  鍵ファイルは 0600。URI を引数に渡すとエラー、既存の鍵ファイルがあるとエラー（鍵は壊れない）、`bunker://` でない入力は
  エラー（いずれも終了コード 2）。
- `tools/nip46-probe.ts sign`: 許可した kind 1 は `VALID`・`unchanged`・終了コード 0（約 4.5〜4.9 秒、うち約 4 秒は試験側の待ち）。
  許可していない kind 7 は `FAILED: kind_not_permitted`・終了コード 4。鍵ファイルは 0600。`--expect-pubkey` に違う鍵を
  渡すと `DIFFERENT from the expected key`・終了コード 3、`wss://` 以外・クエリ付きの Relay URL は拒否（終了コード 2）、
  Relay に届かなくてもライブラリのログは出ず固定文言だけ（以上は `6ffd527` の時点で確認。`main` では connect・sign・kind 7 を
  再実行した）。署名が不正な応答の分類（終了コード 3）と、並行した connect の排他保存は、コードのみで実行していない。
- 上の Push は、実際の Push サービスの代わりに、Chrome の DevTools の `ServiceWorker.deliverPushMessage` で
  Service Worker に直接渡した（ペイロードはサーバが送るものと同じ `{type: "job", job_id, account_id, deadline}`）。
  つまり「SW が push を受けて処理する」ところは PC で通った。**Push サービス（Apple）を経由する部分は通っていない。**
- `pnpm run check`: 終了コード 0（このブランチで実行済み）。**`just check` の Rust 側（`just check-rust`）、`just build`、CI は
  実行していない**（Rust・製品コードは変更していないが、通ったとは言わない）。

**未確認（実機が要る・外部公開が要る）**:

- iPhone での登録・通知の許可・ホーム画面の PWA（Safari / iOS）。画面の見え方・文言。
- Apple の Push 経由の配信、ロック中に SW が起きること、ロック中に IndexedDB が読めること、ロック中の署名の所要時間。
- Tailscale Funnel / cloudflared が `/relay` の WebSocket と `wss://` を通すこと。トンネル越しの Relay への接続。
- サーバの `--release` ビルド、`RUST_LOG=rime_server=debug` の出力。
- 手順 7 の E（権限を外した後の拒否）の `method_not_permitted`（コードを読んだだけ。D の `kind_not_permitted` は `main` で実行して確認）。
- 手順 5 の「確認（ask）の待ちだけが先に切れたとき」「SW が止められたときの再配送」の画面の挙動（コードと状態表 v2 を読んだだけ。PC では実行していない）。
- 復旧キットの作成（P10b）。
- SAS（絵文字での照合）の実機の確認（「SAS の確認項目」）。文言と手順は `c0c36df` のコードと照らしただけで、この文書のために SAS を実行していない。
- Firefox・Android は対象外。

## `main` が進んだときに見直す所

画面・通知の文言は `main` の `5a44ca2` に、C6 再テストの節・観測の設定は `e649c4a` に、SAS の確認項目は `c0c36df` に合わせてある
（P8・P9・P10b・I4d-3・I4d-3+ はマージ済みで、【確定待ち】の印はない）。`main` が進んだら、次を実物と見比べる。

- **SAS（I4d-3 の PR #104、I4d-3+ の PR #106）**: 「SAS の確認項目」の操作・文言は、`apps/web/src/routes/devices/+page.svelte`
  （「照合コード（カメラなし）」の欄）、`apps/web/src/routes/join/+page.svelte`（「カメラを使わず絵文字で照合する」）、
  `apps/web/src/lib/ui/components/SasSession.svelte`（始める前に止まったときの文言）・`SasComparison.svelte`（絵文字の画面と失敗の文言）と
  見比べる。失敗の分類（`apps/web/src/lib/pairing/sas-driver.ts` の `AbortReason`）や試行の上限（`apps/web/src/lib/storage/sas-trials.ts`。
  24 時間に 3 回、同じ D2 の 12 分に 2 つ）が変わったら、読み方の表と「始める前に」を直す。IPv6 のリテラルのオリジンに対応したら
  （設計 4.5.2）、対象外の注を外す。自分の確認・完了の処理の失敗が「照合を完了できませんでした」にまとめて出る件（PR #106 の
  既知の制限）が分かれたら、表の行を分ける。
- Safari のタブで開ける画面（`apps/web/src/lib/platform/requirements.ts` の `SAFARI_TAB_ROUTES`。現在は「端末の復旧」と
  「端末」）や「端末」の画面のタブ向けの案内（`SAFARI_TAB_NOTICE`）、「復旧の続き」（`RecoverySteps.svelte`）が変わったら、手順 4 の 1、「I6 C6 の配信と復旧」の 4
  と「C6 の F9 復旧」の表の N の行を合わせる。
- iOS / iPadOS 18.5 の最低版は手順 4 に反映済み。最低版（`apps/web/src/lib/platform/requirements.ts` の `MIN_IOS`）や
  必要な機能の検査が変わったら、手順 4 の版の記述と「この iOS では使えません」の画面の説明を合わせる。C6 の iPhone（iOS 27.3）は満たす。
- C6 再テストの節: 通知・診断・確認ページの文言（`承認しました`・`拒否しました`・`期限切れ`・`終了しました`、`SharedConfirmation.svelte`）、観測のイベント名と
  フィールド（`apps/web/src/lib/observability/schema.ts`）、メトリクス名（`docs/server-observability.md` の表）、
  `.env.example` の名前。観測の既知の制約（段階の計測の重なり）が直ったら、T4 の読み方を更新する。

- 手順 4・5: 登録・ホーム・接続・確認ページの文言（`apps/web/src/routes/`）。
- 手順 5・7: ロック画面の通知の文言（`apps/web/src/lib/worker/notice.ts` の `NOTICE_*` と `JOB_NOTICES`。現在: `要求を受け取りました。開くと状況を確認できます`、`要求を処理しています。開くと状況を確認できます`、`要求を自動処理しました`、`Rime が要求を自動で断りました`、`短い時間の上限に達したため、この要求を後に回しました`、`判断を受け付けました。短い時間の上限に達したため、処理を後に回しました`、`署名の要求があります`、
  `確認が必要な要求があります。開いて内容を確かめてください`、`アカウントの更新があります`）。
- 確認ページ・SW の遷移と期限（`docs/architecture.md` の 5 章、状態表 v2）。
- 手順 1: `apps/web/vite.config.ts` の CSP（ハッシュ、`fs.allow`）。静的ホスト側で CSP を HTTP ヘッダーにも付ける指示が
  コメントにある（`frame-ancestors 'none'`）。プロキシは `frame-ancestors 'none'` だけ付けている。本番の配信の整備で
  変わるなら、プロキシも合わせる。
- 手順 6: 画面にアカウントの公開鍵が出るようになったら、`--expect-pubkey` で照合する。
