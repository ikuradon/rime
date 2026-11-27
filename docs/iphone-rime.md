# iPhone 実機テスト（Rime 本体）: ロック中に Push を受けて署名まで完了するか

`docs/ios-probe.md` の確認用 PWA（`apps/ios-probe`）の次の段階。今度は**使い捨てではなく Rime 本体**（`rime-server` と
`apps/web` の WebApp）を iPhone に入れ、**画面ロック中に Push で起こされた Service Worker が、NIP-46 の
`sign_event` に署名して Nostr クライアントに返すところまで**を確かめる。実機の操作と判定はオーナーが行う。

読み手はオーナー。この手順だけで、PC の準備から結果の記録まで進められるように書いた。

> **この文書の状態（P8・P9 のマージ待ち）**: WebApp の画面（P9、PR #35）と Service Worker（P8、PR #37）は
> まだ `main` に入っていない。この手順は、**PR #37 の head `6ffd527`**（PR #35 の head `9bc3d99` を含む）に `main`
> （`e86484f`）を載せた状態を読み、実行して書いた。PR #37 はこのあとさらに修正中（状態表に追記 L19:
> ask の期限がジョブの締め切りより早いときは `released`、ジョブの締め切りだけが `closed{expired}`）なので、
> 画面の文言・通知の文言・期限の説明など、変わりうる所には **【確定待ち】** の印を付けた。マージされたら、
> 印の所を実物に合わせて直す。印のない所（rime-server の起動、同一オリジンのプロキシ、PC のクライアント）は PR に依存しない。

## 始める前に（オーナーの判断が要るもの）

次の 3 つは、この手順の**前提**で、手順の中では行わない。オーナーが Luca 経由で決め、承認が出てから手順 1 に進む。

1. **iPhone から届く HTTPS の経路**（トンネルなどの外部公開）。どれを使うかを決める。選び方は `docs/ios-probe.md` の
   「iPhone に出す: トンネルの選び方」と同じ（Tailscale Funnel が推奨、アカウントなしなら cloudflared の quick tunnel）。
   - **WebApp・API・内蔵 Relay を 1 つの https オリジンで出す**（Luca の決定）。経路は PC の `127.0.0.1:8090`（手順 2 の
     プロキシ）を向ける。Relay は `wss://<host>/relay` で、同じ経路の WebSocket として届く必要がある。
   - **URL は先に決める**。WebApp のビルドとサーバの設定に URL（オリジン）を埋めるため。URL が変わる経路
     （cloudflared の quick tunnel）は、**トンネルを先に張ってから** URL を確かめて、ビルドとサーバを起動する。やり直すたびに
     アカウント・購読・ホーム画面のアイコンもやり直しになる。固定 URL（Tailscale Funnel）なら試験を繰り返せる。
   - **Rime 本体の API が外から見える**（使い捨ての確認用ではない）。下の「公開される範囲」を読むこと。
2. **本物の Apple の Push サービスを使うこと**。rime-server が `web.push.apple.com` に実際に送る（これがこの試験の
   本題）。PC では実際の Push サービスへ送っていない（下の「PC で確かめた範囲」）。
3. **使い捨てのアカウントで行うこと**。本物の鍵や既存の nsec は使わない。登録では「新しい鍵を作る」を選ぶ（完全な鍵は
   どこにも作られない）。

承認がなければ、手順 1 のビルドとテストまでは PC だけでできるが、手順 2 のトンネルと手順 4 以降は行わない。

### 公開される範囲

トンネルを開いている間、インターネットから `https://<host>/` の WebApp、`/v1/*` の API、`/relay` が見える。

- 登録は**招待制**（`REGISTRATION` の既定が `invite`）。招待コードは 24 時間有効で 1 回しか使えない。コードを知らない人は
  アカウントを作れない。`REGISTRATION=open` にしないこと。
- API は端末の署名つきリクエストを要求し、Relay は登録済みの署名鍵宛て以外の要求を受けない設計（`docs/relay.md`）。
- 同一オリジンのプロキシは `127.0.0.1`（loopback）にしか bind しない。ほかのアドレスを指定すると起動しない。
  トンネルだけが入口になる。
- 試験が済んだらトンネルとサーバを止め、データを消す（「後片付け」）。

## 確かめること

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
Rime は出さない（オーナーの決定）。

## 手順

### 1. ビルドと設定（PC）

**どのコードをビルドするか**（PR #37・#35 が `main` に入るまで）。PR #37 の head に、この PR（手順書と補助）を載せた
作業ツリーを別に作る。`main` に入ったあとは、最新の `main` でよい（この小節は不要）:

```sh
git fetch origin
git worktree add ~/rime-iphone-src -b iphone-test origin/ikuradon/rime-p8-sw
cd ~/rime-iphone-src
git merge --no-edit origin/ikuradon/rime-q2-iphone
git log --oneline -1 origin/ikuradon/rime-p8-sw     # 6ffd527 以降（PR #37 が更新されていれば先に進んでいる）
git merge-base --is-ancestor 9bc3d99 HEAD && echo "P9 included"
git grep -n "NOTICE_ASK" apps/web/src/lib/worker/notice.ts | head -1   # P8 の SW が入っている
```

以降の手順は、すべてこの作業ツリーのルートで行う。結果を報告するときは `git rev-parse --short HEAD` も添える。

```sh
mise install && just install
wasm-pack build crates/rime-wasm --target web --release --locked    # WebApp が使う署名コア
cargo build -p rime-server --locked                                 # 速度を見るなら --release（未確認）
```

トンネルの URL（オリジン）を決めて、環境変数に入れる。**自分の URL に置き換える**（`<` `>` を残すとシェルの構文エラーになる）。
末尾に `/` を付けない。https だけ:

```sh
export RIME_ORIGIN=https://pc.tail1234.ts.net     # 例。自分のトンネルの URL に置き換える
case $RIME_ORIGIN in https://*/*|https://) echo "NG: 末尾の / やパスを付けない" ;; https://?*) echo OK ;; *) echo "NG: https で始める" ;; esac
```

WebApp をビルドする（このオリジンが WebApp に埋め込まれる。後から変えたらビルドし直す）:

```sh
PUBLIC_RIME_WEB_ORIGIN=$RIME_ORIGIN pnpm --filter @rime/web build   # apps/web/build ができる
```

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
export RIME_RELAY_URL='wss://${RIME_ORIGIN#https://}/relay'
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

招待コードは新しく作る場合だけ `invite create`（サーバを止めた状態で。データディレクトリの排他ロック）。使い切った・期限が切れた
コードは無効。`RIME_PUBLIC_ORIGIN` は https でなければサーバが起動しない（確認済み。`http://127.0.0.1` では拒否される）。

### 2. 起動（PC。ターミナル 3 つ）

ターミナル 1: rime-server（`. "$T/env.sh"` を読んだシェルで）:

```sh
target/debug/rime-server              # "rime-server listening addr=127.0.0.1:8080"
```

ターミナル 2: 同一オリジンのプロキシ。`rime-server` は WebApp の静的ファイルを配らない。`packages/crypto-interop/tools/rime-origin.ts` が
1 つのポートで、`/v1/*`・`/healthz`・`/relay`（WebSocket を含む）を rime-server へ、それ以外を `apps/web/build` に流す
（存在しない拡張子なしのパス、たとえば `/confirm` は `index.html` に落とす）。`127.0.0.1` だけで待ち受け、`--listen` と `--upstream` は loopback 以外を指定すると起動しない。`/` で始まらない・
`//` や `\` を含むリクエスト先は 400 で拒否する。

```sh
node packages/crypto-interop/tools/rime-origin.ts          # http://127.0.0.1:8090（--listen / --upstream / --root で変えられる）
```

ターミナル 3: トンネル。**手順 1 で決めた URL に合う方**を、`127.0.0.1:8090` に向ける:

```sh
tailscale funnel --bg 8090                       # Tailscale Funnel（初回は管理画面で HTTPS と Funnel を有効にする）
# または
cloudflared tunnel --url http://127.0.0.1:8090   # cloudflared（出た URL が RIME_ORIGIN。先にこれを張ってから手順 1 に戻る）
```

> vite の `preview` ではなく小さなプロキシにした理由: `apps/web/vite.config.ts` のプロキシは `/v1` だけで `/relay`
> がなく、`preview` はトンネルのホスト名を拒否する設定が要る。製品の設定を変えずに済ませるため。

### 3. 経路の確認（PC から。iPhone に触る前）

```sh
curl -s  $RIME_ORIGIN/v1/server                  # JSON。"relay_url" が wss://<host>/relay で、"registration":"invite"
curl -sI $RIME_ORIGIN/ | head -1                 # HTTP/2 200（または 1.1 200）
curl -s -i --http1.1 -H 'Upgrade: websocket' -H 'Connection: Upgrade' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' --max-time 3 $RIME_ORIGIN/relay | head -1   # 101 Switching Protocols
```

3 つとも通ること。**3 つめ（WebSocket。HTTP/2 では Upgrade が使えないので `--http1.1` を付けている）が通らなければ先へ進まない**（トンネルが WebSocket を通さない。クライアントの
`connect` が必ず時間切れになる）。Tailscale Funnel と cloudflared が `/relay` の WebSocket を通すかは**未確認**（実際に
トンネルを張って確かめていない）。

### 4. iPhone: 追加・登録・通知

1. iPhone（iOS 16.4 以降）の **Safari** で `$RIME_ORIGIN/` を開く（証明書が信頼されること。警告が出たら止める）。
2. 共有ボタン →「ホーム画面に追加」。**ホーム画面のアイコンから**開き直す（Safari のタブのままだと Push は使えない）。
3. 登録: ホームの「はじめて使う」から **アカウントの登録**。**「新しい鍵を作る」**、端末の名前（例 `iphone`）、
   招待コードを入れて「登録する」。【確定待ち: 画面の文言】
4. 「復旧キットを作って」の案内が出たら、この試験では**「あとで」**でよい（使い捨てのアカウント）。保存データの保護
   （persist）の警告が出ても、そのまま続ける。ただし出た内容は記録する（IndexedDB が消える条件に関わる）。
5. ホームの「通知」の**「通知を有効にする」**を押し、iOS の許可を求められたら許可する（ボタンを押した直後でないと
   許可を求められない）。「通知は有効です」に変われば購読の登録まで済んでいる。【確定待ち: 画面の文言】

### 5. 接続（ロックしていない状態）: bunker URI と初回の承認

1. iPhone の Rime で**「接続」**→「bunker URI を作る」→「コピーする」。【確定待ち】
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

   `connect sent; approve on the iPhone confirmation page (waits up to 120 s)` と出る。**120 秒以内に**次へ。
   probe の出力に URI・secret・相手由来の文言はそのまま出ない（固定の文言か既知のコードだけ）。失敗したら、
   その URI は使えたか分からないので**捨てて、iPhone で新しく作り直す**。`unset BUNKER` も忘れずに。

4. iPhone に通知が出る。**ロック画面（またはバナー）の文言を記録する**（スクリーンショット）。期待:
   タイトル `Rime`、本文は一般の文言だけ（`確認が必要な要求があります。開いて内容を確かめてください` ほか。クライアント名・権限・
   URL は出ない）。【確定待ち: 文言は `apps/web/src/lib/worker/notice.ts`】
5. 通知を開く（確認ページ `/confirm`）。クライアントの鍵・名前（このスクリプトは名乗らないので「名前なし」）・求める内容
   （「申告なし」）が出る。**「許すこと」で「イベントに署名する」にチェックし、kind に `1` を入れて「承認する」**。
   【確定待ち: 画面の文言】
   - **期限**: 確認の受付には時間制限がある（確認ページに「あと N 秒」と出る。クライアントも最大 120 秒で諦める）。
     期限を過ぎると「この確認の受付は終わりました」と出て、承認は受け付けられない。そのときは PC の `connect` が
     時間切れになるので、手順 5 を最初（新しい bunker URI）からやり直す。【確定待ち（状態表 L19）: 確認（ask）の待ちが
     ジョブの締め切りより先に切れたときは、通知は残り（Service Worker の待ちが終わっただけで、ジョブは続く）、
     開いた確認ページが引き継げる。ジョブの締め切りに達したときだけ「受付は終わりました」になり、通知も消える。
     期限後に届いた承認は受け付けられない】
6. PC に `connected in … ms` と `saved client key to …/.probe/nip46-client.json` が出れば完了。**そのあと iPhone で確認ページを閉じる**（「ホームへ」を押し、Rime の `/`（ホーム）を表示した状態にする）。確認ページが開いたままだと、あとの署名をページが引き継いで、ロック中の Service Worker の試験にならない。

`.probe/nip46-client.json` は PC のクライアント鍵（使い捨て。試験が済んだら消す。`.gitignore` 済み）。接続は 1 回だけでよく、
以降の `sign` はこの鍵で `connect` せずに送る。**`connect` は既存の鍵ファイルがあると何もせずエラーで止まる**（鍵を黙って壊さない。接続をやり直すときは、先に `.probe/nip46-client.json` を消す）。通知が出ない・確認ページに「要求が見つからない」と出るときは「うまくいかないとき」へ。

### 6. ベースライン: ロックしていない署名

iPhone を、**Rime のホーム（`/`）を表示した状態から、iOS のホーム画面に戻した**状態にする（確認ページ `/confirm` は閉じてある）。
画面は点けたままでよい。PC から:

```sh
node tools/nip46-probe.ts sign
```

期待: `response received after N ms`、`signature VALID (verified with nostr-tools)`、`content unchanged`、終了コード 0。
**最初の署名の公開鍵は、検証・本文・タグがすべて通ったあとにだけ記録され**、以降の署名はこの鍵と照合される
（`same as the first signature`）。違う鍵なら終了コード 3。この N が、ロックなしの基準値。
Rime の画面には、アカウントの公開鍵を表示する所が見当たらない（`6ffd527`）ので、画面との照合はできない。公開鍵が分かる
別の手段があれば `--expect-pubkey <64 桁 hex>` で渡すと、それと一致したときだけ合格になる。【確定待ち: P9 に公開鍵の表示が
入ったら、ここで画面の値と照合する】

iPhone には「署名の要求があります」の通知が出て、署名が終わると消えることが多い。**通知の出方は観測として記録するだけで、
合否には使わない**（合否は PC の結果）。【確定待ち】

画面を点けて Rime を開いた状態でも 1 回試す（参考。ページが処理に加わりうるので、ロック中の試験の代わりにはならない）。

### 7. 本番: ロック中の署名

PC で、送信を遅らせて実行する（この間に iPhone をロックする）:

```sh
node tools/nip46-probe.ts sign --delay 15 --timeout 90
```

- **開始時の状態を毎回そろえる**: Rime のホーム（`/`）を表示 → iOS のホーム画面に戻す → 確認ページ `/confirm` が
  開いていないことを確かめる。その状態から、カウントダウンの間に**サイドボタンでロック**する（Face ID / パスコードは通さない）。
  確認ページが開いていると、ページが処理を引き継ぎうるので、ロック中の Service Worker の試験にならない。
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

各条件（ベースライン、A〜E）について、次を表にして Luca に渡す。

| 条件 | ロックの実際（継続したか） | PC の結果（終了コード・`FAILED` の文言） | 所要 ms | ロック画面の通知（有無・文言・スクショ） | 備考（iOS のバージョン、解除後の画面の様子） |
| ---- | -------------------------- | ---------------------------------------- | ------- | ---------------------------------------- | -------------------------------------------- |

ロックが継続したかは、人の確認が唯一の根拠（SW からは画面のロックを判定できない。`docs/ios-probe.md` と同じ）。**触って
しまった回は、ロック中の結果として数えない。** iOS のバージョンと、iPhone の機種も書く。

## うまくいかないとき

**まず、ロックが原因かどうかを分ける。** ロックしていない状態（手順 6）で `sign` が通らないなら、ロックの問題ではない。
経路（手順 3）、購読（手順 4-5）、権限（手順 5-5）を見直す。

**通知の有無・消失から、Push の到達や署名の成否を断定しない。** Service Worker は通知を出すのに失敗しても処理を続け、
締め切りを過ぎた Push でも通知を試み、締め切りやサーバ側のジョブ終了（他の端末の完了など）でも通知を消す
（`apps/web/src/lib/worker/handler.ts`、`ending.ts`）。通知が消えても署名や応答の公開が済んだとは限らず、出なくても
Push が届かなかったとは限らない。【確定待ち: PR #37 の再修正で変わりうる】

時間切れ・届かないとき、観測を記録し、次の**候補**を順に確かめる（1 つに絞れなくてよい。PC の結果だけが合否）:

| 観測                                        | 考えられること（候補）と次に見る所                                                                                                                                                                                                                                       |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ロック画面に通知が出ない                    | Push が届いていない（通知の許可: 設定 → 通知 → Rime、ホーム画面のアイコンから登録したか、購読 = ホームの「通知は有効です」、トンネル停止、購読の失効。iOS は通知を出さない Push が続くと購読を失効させる → アイコンを消して手順 4 から）。通知だけ出なかった可能性もある |
| 通知が出て、そのまま残る                    | Service Worker が起きた可能性がある。そのあとの処理（IndexedDB・権限の更新・時間）が終わらなかったか、通知の片付けが走らなかった。ロック解除後に通知から確認ページを開いたときの文言を記録する                                                                           |
| 通知が出て、そのあと消えた（PC は時間切れ） | 署名が済んだ・締め切りに達した・サーバ側でジョブが終わった、のどれでも消える。PC に応答が届かないなら、サーバから Relay への応答の公開や、PC の購読（Relay の経路）も候補。締め切りを `--timeout 150` で延ばして再実行し、応答が遅いだけかを見る                         |
| 何の通知も出ず、PC は時間切れ               | 上の「出ない」と同じ候補に加えて、PC の要求がサーバに届いていない（Relay・トンネル）。手順 3 を再実行し、画面を点けた状態の `sign` が通るかを見る                                                                                                                        |

- **サーバのログ**: 既定の `INFO` ではほぼ無言（起動の 1 行だけ。確認済み）。`RUST_LOG=rime_server=debug` で詳しくなるはず
  （**未確認**）。
- **PWA の画面**: ホームの通知の状態（「通知は有効です」か）、「端末」の自分の行（有効か）、「クライアント」（このクライアントが
  接続済みで、権限がどうなっているか）。確認ページ `/confirm?…` を通知から開いたときの文言（「この確認の受付は終わりました」、
  「この要求は見つかりません」、「すでに判断されています」など）。【確定待ち: 画面の文言】
- **PC のクライアント**: `FAILED:` の文言（上の表）。ジョブの締め切りは要求から約 120 秒。
- **Relay の経路だけ疑うとき**: iPhone を点灯して Rime を開いた状態で `sign` が通れば、Relay・購読・署名は動いている。
- 古い権限で拒否された（`method_not_permitted` など）が、本当は許可したはず、のとき: 「クライアント」で権限を確かめ、
  設定し直すか、接続からやり直す。

## 後片付け

- PC: サーバ・プロキシ・トンネルを止める（Ctrl-C。Funnel は `tailscale funnel --https=443 off`）。`$T`（`master.key`・
  `vapid.key`・データ・`env.sh`）を消す。`packages/crypto-interop/.probe/` を消す。`~/rime-iphone-src` の作業ツリーを使ったなら
  `git worktree remove ~/rime-iphone-src`。
- iPhone: ホーム画面の Rime のアイコンを消す。設定 → 通知に残ったら消す。
- 招待コード・bunker URI・クライアント鍵をどこにも残さない（チャット・メモ・クリップボード履歴・シェルの履歴）。

## PC で確かめたこと・確かめていないこと

PC（Linux、Chromium 158 の `--headless`、`--host-resolver-rules` と自己署名証明書でダミーの https ホストに向けた）で、
**PR #37 の head `6ffd527`（PR #35 の `9bc3d99` を含む）に、この PR を載せた作業ツリー**に対して確かめた。**外部へのトンネルは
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
  **登録が完了**したこと。「接続」で bunker URI が作れること。
- `tools/nip46-probe.ts connect`（URI は標準入力）: Relay（`--relay ws://127.0.0.1:8090/relay` でプロキシ経由）に購読し、
  `connect` を送り、確認ページで「イベントに署名する」kind 1 を承認すると `connected in … ms`（約 11 秒、うち約 4 秒は試験側の待ち）。
  鍵ファイルは 0600。URI を引数に渡すとエラー、既存の鍵ファイルがあるとエラー（鍵は壊れない）、`bunker://` でない入力は
  エラー（いずれも終了コード 2）。
- `tools/nip46-probe.ts sign`: 許可した kind 1 は `VALID`・`unchanged`・終了コード 0（約 4.5〜4.9 秒、うち約 4 秒は試験側の待ち）。
  2 回目は `same as the first signature`。`--expect-pubkey` に違う鍵を渡すと `DIFFERENT from the expected key`・終了コード 3。
  （以前の版で、許可していない kind 7 が `kind_not_permitted`・終了コード 4、Push なしが time-out・終了コード 4 になることも
  確認した。今回の版では再実行していない。）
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
- 手順 7 の E（権限を外した後の拒否）の `method_not_permitted`（コードを読んだだけ。D の `kind_not_permitted` は以前の版で実行して確認）。
- 手順 5 の「確認の待ちが先に切れたとき」の画面の挙動（状態表 L19 の追記は PR #37 の再修正中で、まだ実物がない）。
- Firefox・Android は対象外。

## 【確定待ち】の一覧（P8・P9 がマージされたら合わせ直す）

- **PR #37 の再修正（状態表 L19）**: 確認（ask）の待ちの期限がジョブの締め切りより早いときは `released`（通知は残り、ページが
  引き継げる）、ジョブの締め切りだけが `closed{expired}`（通知も消える）。期限後の承認は受け付けない。手順 5 の「期限」、
  手順 6 の通知の出方、「うまくいかないとき」の通知の説明が、マージ後の実物と食い違わないか確かめる。
- 手順 4・5: 登録画面・ホームの文言（「はじめて使う」「新しい鍵を作る」「あとで」「通知を有効にする」「通知は有効です」）、
  「接続」画面の「bunker URI を作る」「コピーする」。出所は PR #35 の `routes/`。
- 手順 5: 確認ページ `/confirm` の項目と文言、「イベントに署名する」と kind の入力欄、「承認する」、受付が終わったときの文言。
- 手順 5・7: ロック画面の通知の文言（`apps/web/src/lib/worker/notice.ts` の `NOTICE_*`。現在: `署名の要求があります`、
  `確認が必要な要求があります。開いて内容を確かめてください`、`アカウントの更新があります`）。PR #37 の SW が出す。
- 手順 6: 署名が終わったあとに通知が消えること（PR #37 の `PushHandler`）と、画面にアカウントの公開鍵が出るか。
- 「うまくいかないとき」: 通知の片付けの条件（`handler.ts`・`ending.ts`）、確認ページの文言、「端末」「クライアント」の画面の見方。
- 手順 1: 統合した ref（`6ffd527` + この PR）。PR #37・#35 が `main` に入ったら、作業ツリーの手順は最新の `main` に差し替える。
- 手順 1: `apps/web/vite.config.ts` が PR #35 で変わっている（CSP のハッシュ、`fs.allow`）。静的ホスト側で CSP を HTTP ヘッダーにも付ける
  指示がコメントにある（`frame-ancestors 'none'`）。プロキシは `frame-ancestors 'none'` だけ付けている。本番の配信の
  整備（P9 以降）で変わるなら、プロキシも合わせる。
