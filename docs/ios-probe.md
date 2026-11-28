# iPhone 実機テスト（`apps/ios-probe`）

Rime 本体で確かめる続きは [iphone-rime.md](iphone-rime.md)。

Rime の前提を iPhone の実機で確かめるための、**使い捨ての**確認用 PWA。本番の WebApp（`apps/web`）とは
別物で、コードも鍵も共有しない。テストが済んだら捨ててよい。

## 確かめること

| #   | 問い                                                                                                                 | 結果に出る段階                            |
| --- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| 1   | ホーム画面に追加した PWA が Web Push を受け取れるか                                                                  | サーバログに `sw-received` が出るか       |
| 2   | **画面ロック中**の Service Worker が、IndexedDB の平文の値を読めるか。取り出せない AES 鍵（WebCrypto）で復号できるか | `read-plain`、`read-cryptokey`、`decrypt` |
| 3   | ロック中に、その値で BIP-340 署名を完了し、結果を `fetch` でサーバに返せるか。かかった時間                           | `sign-plain`、`sign-decrypted`、`result`  |
| 4   | 結果をページに出し、サーバにもログとして残す（いつ送り、いつ届き、どの段階で失敗したか）                             | ページの Server log、`.data/log.jsonl`    |

事前の想定では、ロック中は「読めるが復号できない」。`read-encrypted` / `read-cryptokey` は通るのに `decrypt`
だけ失敗する、という形で現れるはず。それを確かめる。

## 作ったもの

```
apps/ios-probe/
  index.html, public/        確認ページ（PWA）、manifest、アイコン
  src/page/main.ts           ページ（値の書き込み、購読、結果の表示）
  src/sw/sw.ts               Service Worker（Push で probe を走らせ、結果を送る）
  src/shared/probe.ts        probe 本体（ページと SW で共通。ここが「何を試すか」）
  server/main.ts             HTTP サーバ（ページ配信、購読の受け取り、結果の受け取り、ログ）
  server/push.ts             Push を送るコマンド
  .data/                     実行時データ（アクセストークン、VAPID 鍵、購読、ログ）。git には入れない
```

probe は次の段階を順に試し、それぞれ成否と所要時間（ms）を記録する。前の段階が失敗して続けられない段階は `skip`。

1. `idb-open`: IndexedDB を開く
2. `read-plain`: 平文で置いた値（テスト用秘密鍵）を読む
3. `read-encrypted`: 暗号化した値（AES-GCM の IV と暗号文）を読む
4. `read-cryptokey`: 取り出せない（`extractable: false`）AES 鍵の `CryptoKey` を IndexedDB から読む
5. `decrypt`: その鍵で暗号文を復号する
6. `sign-plain`: 平文の鍵で BIP-340 署名し、検証する
7. `sign-decrypted`: 復号した鍵で BIP-340 署名し、検証する

署名は `@noble/curves` の `schnorr`。**rime-wasm 経由にはしていない**（rime-wasm はまだ `version()` しか公開して
おらず、署名の入口を足すと境目の設計と衝突するため）。この確認で知りたいのは「ロック中の SW で WASM を含む
重い処理が時間内に終わるか」ではなく「値が読めるか・復号できるか・署名の計算と送信ができるか」なので、noble で
代用した。noble（純 JS）の署名時間は rime-wasm より遅いはずなので、noble で間に合えば余裕の見積りになる。

SW は Push を受けると、**まず通知を出し**（iOS は通知を出さない Push を続けると購読を失効させる。後で結果の通知に
置き換える）、同時に `received` をサーバに送る（以降で SW が落ちても「届いた」ことは残る）。その後 probe を走らせ、
各段階の開始を `sw-stage` としてサーバに送る（止まったとき、**段階の順で最も先まで報告された段階**が目安。開始報告は別々の
リクエストで到着順が入れ替わりうるので、`push` コマンドは到着順ではなく段階順で最後のものを表示する。報告が失われることもあるので、
「最後に観測できた段階」であって確定ではない）。1 段階は 8 秒で
打ち切って `fail`（`timed out`）として記録し、結果の POST も 10 秒で打ち切る。結果は IndexedDB にも保存され、送信に
失敗したものはページの「Resend unsent results」で再送できる（サーバでは `result-late`）。

`sw-stage` の送信は各段階の頭で fire-and-forget の `fetch` を 1 回走らせるので、段階の ms にわずかに影響しうる
（ms は段階の頭から終わりまでを測るが、送信は待たない）。

## 認証・宛先の制限

トンネルで公開するので、サーバは次を守る。

- **アクセストークン**: 初回起動時に `.data/token.txt` へ推測できない値を作る（再起動しても同じ。ホーム画面のアイコンが
  無効にならないため）。ページ・`sw.js`・manifest と `/api/*` のすべてがこれを要求する（URL の `?t=`、または
  `x-probe-token` ヘッダ）。トークン付きの URL は起動時に表示される。トークンを知らない人は何も読めず、何も書き込めない。
  `.data/token.txt` が空・不正な値のときは起動時にエラーになる。
  トークンは URL のクエリと起動時の標準出力に出るので、ブラウザ履歴・ターミナルやプロキシのログに残りうる。残った値は
  再公開しても失効しない。**試験が済んだら `.data/token.txt` を消す**。URL を漏らした疑いがあるときや、新しい試験で
  再公開する前も同じ（消して再起動すると新しい値になり、iPhone ではアイコンを消して追加し直す）。
- **パスの扱い**: リクエストのパスは 1 回だけ正規化し、その結果で認証・ルーティング・ファイル選択をする。アイコンと
  バンドル済み JS（`/assets/*`）以外は、どんな表記でもトークンが要る（既定で拒否）。解釈できない URL は 400。
- **購読の宛先**: 登録時と送信時の両方で、`https`・既定ポート・認証情報なし・既知の Push サービス（FCM、Apple、
  Mozilla、Windows）のホスト名だけを許可する（`server/endpoint.ts`）。それ以外の宛先に PC は接続しない。ほかのホストが
  要るときは `RIME_PROBE_PUSH_HOSTS=host1,host2` で足す。
- **結果は発行済みの ID だけ**: `push` コマンドが発行した試験 ID にだけ `received`・`sw-stage`・`result` を受け付け、
  結果の中身は段階ごとに検証する。同じ ID の最初の結果以外は拒否する。ログは 2 MiB を**目安**に止まる（以降の書き込みは 507。サーバと `push` コマンドは別プロセスなので、確認と追記の間でわずかに超えうる）。

## PC での動作確認（ロック以外の流れ）

```sh
mise install && just install
pnpm --filter @rime/ios-probe build
pnpm --filter @rime/ios-probe serve        # http://127.0.0.1:8787
```

別の端末（ターミナル）で:

1. Chrome（シークレットではない通常のウィンドウ。シークレットでは Push が使えない）で、サーバが表示した
   `http://127.0.0.1:8787/?t=<トークン>` を開く。`localhost` は HTTPS 無しでも secure context として扱われる。
2. 「1. Write test values to IndexedDB」→「2. Allow notifications & subscribe」を押す。
3. 「Run probe here」で、ページ内で probe を走らせた基準値を見る。
4. `pnpm --filter @rime/ios-probe push` で Push を送る。コマンドは SW の結果が届くまで待ち、各段階を表示する。
   - 購読が 2 つ以上あるとき（PC の Chrome で試したあとに iPhone を購読すると必ずそうなる）は、**送り先を
     `--to <id|User-Agent の一部>` で 1 つ選ぶ**（指定しないと一覧を出して止まる。例: `--to iPhone`）。1 つにしか
     送らないので、別の端末の応答が対象の結果に見えることはない。
   - `--lock locked|unlocked` は意図した条件で、ログ（`push-sent`）に残る。`locked` のときは結果のあとに「ロックしたまま
     触れなかったか」を尋ね、答えを `manual-check` として記録する（SW からは画面のロックを判定できないので、
     人の確認が唯一の根拠になる）。`y` でなければロック中の結果として数えない。
   - `--delay 10` で送信を 10 秒遅らせられる（iPhone ではこの間にロックする）。`--no-wait` は結果を待たない。

終了コード: 0 = 全段階成功、3 = いずれかの段階が失敗、4 = 60 秒待っても結果が来ない、1 = 購読なし／送り先の指定不備／Push 失敗、2 = 引数の誤り。

## iPhone に出す: トンネルの選び方

iOS の Web Push は iOS / iPadOS 16.4 から提供され、**ホーム画面に追加した PWA** でだけ使える（Safari のタブでは
使えない）。**Rime 自体の最低は iOS / iPadOS 17.4** で、Safari 17.4 追加の `Promise.withResolvers`・`AbortSignal.any` を使うため（これより前の iOS ではこの試験の前に Rime が「この iOS では使えません」を出す）。サービス・ワーカーと通知には **HTTPS（信頼される証明書）** が要る。自己署名証明書は iOS では
サービス・ワーカーが登録できず使えない。手元の PC を HTTPS で iPhone に見せる方法:

| 方法                            | アカウント                      | URL                                         | 向き・注意                                                                                                                                  |
| ------------------------------- | ------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tailscale Funnel**（推奨）    | 要（Tailscale、無料枠で足りる） | 固定（`<host>.<tailnet>.ts.net`）           | URL が変わらない。iPhone に Tailscale アプリは**不要**（公開 URL）。初回に管理画面で HTTPS と Funnel を有効にする。                         |
| **cloudflared の quick tunnel** | **不要**                        | 起動のたびに変わる（`*.trycloudflare.com`） | 登録なしですぐ使える。ただし URL が変わると、通知許可・購読・ホーム画面のアイコンが別オリジン扱いになり**やり直し**。1 回の試験なら十分。   |
| `tailscale serve`               | 要                              | 固定                                        | tailnet 内だけに公開。iPhone に Tailscale アプリが要り、**ロック中に VPN が維持されるか**が別の不確定要素になるので、この確認には向かない。 |
| ngrok                           | 要（authtoken）                 | 無料枠で固定ドメインが 1 つ                 | 動くが、アカウントが要るうえ Funnel より利点がない。無料枠は初回アクセスに警告ページを挟む場合がある。                                      |
| localtunnel                     | 不要                            | 変わる                                      | 不安定で、初回に確認ページを挟むため、PWA のインストールや SW に向かない。                                                                  |

**推奨**: すでに Tailscale を使っている（手元の PC に入っている）なら **Tailscale Funnel**。URL が固定なので、
ロック試験を何度やり直してもホーム画面のアイコンと購読が生きる。アカウントを作りたくない・1 回だけ試したい
なら **cloudflared の quick tunnel**。

どちらも PC 側は `127.0.0.1:8787` を向けるだけでよい（サーバは既定で `127.0.0.1` にしか待ち受けない）。

### A. Tailscale Funnel

サーバ（ターミナル 1。動かし続ける）:

```sh
pnpm --filter @rime/ios-probe build
pnpm --filter @rime/ios-probe serve
```

公開（ターミナル 2。初回は、表示される URL を開いて管理画面で HTTPS と Funnel を有効にする）:

```sh
tailscale funnel --bg 8787
tailscale funnel status          # https://<host>.<tailnet>.ts.net/ が出る
```

iPhone で開く URL は、`https://<host>.<tailnet>.ts.net/?t=<トークン>`（トークンはサーバが表示する）。

試験が済んだら、この公開だけを止める（ほかの公開設定を残すため `reset` は使わない）:

```sh
tailscale funnel --https=443 off
```

### B. cloudflared（アカウント不要）

入れる（macOS）:

```sh
brew install cloudflared
```

入れる（Debian/Ubuntu。CPU に合う deb を自動で選ぶ）:

```sh
curl -fsSL -o /tmp/cloudflared.deb "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-$(dpkg --print-architecture).deb"
sudo dpkg -i /tmp/cloudflared.deb
```

サーバ（ターミナル 1）は上と同じ。トンネル（ターミナル 2）:

```sh
cloudflared tunnel --url http://127.0.0.1:8787
```

出力の `https://<ランダム>.trycloudflare.com` に `/?t=<トークン>` を付けたものが iPhone で開く URL。止める（Ctrl-C）と
URL は無効になる。

## iPhone での手順

1. PC でサーバを起動し、上のどちらかで HTTPS の URL を用意する（トークン付き）。
2. iPhone の **Safari** で、トークン付きの URL を開く（まず Safari で試す）。
3. 共有ボタン →「ホーム画面に追加」→ 追加。**ホーム画面に出来たアイコンから**開き直す（Safari のタブのままだと
   `standalone` が `false` で、Push は使えない）。
4. ページ上部の Environment を確かめる: `secure context: true`、`standalone: true`、`PushManager: true`。
5. 「1. Write test values to IndexedDB」を押す（平文の値、取り出せない AES 鍵、暗号化した値を置く）。
6. 「2. Allow notifications & subscribe」を押し、通知を許可する（**ボタンを押した直後でないと許可を求められない**）。
   `push subscription: subscribed` と、PC のサーバログの `subscribed:` を確認する。
7. 基準値として「Run probe here」を押す（画面が点いている間の結果）。
8. ロックなしの Push: PC で `pnpm --filter @rime/ios-probe push --to iPhone --lock unlocked`（購読が iPhone だけなら
   `--to` は不要）。通知が出て、PC に結果が表示される。
9. **本番の試験（ロック中）**: PC で `pnpm --filter @rime/ios-probe push --to iPhone --lock locked --delay 15` を実行し、
   カウントダウンの間に iPhone の**サイドボタンでロック**する。**PC に結果が表示される（またはタイムアウトする）まで
   iPhone に触れない・ロックを解除しない。** 結果のあと PC の問いに、継続してロックしていたかを答える（`y` でない
   と、その回はロック中の結果として数えない）。ロック画面に出た通知の本文には「all stages ok」か「failed at …」が
   入る。ロック解除後にページを開くと「Server log」と「Results stored on this device」に段階ごとの結果が出る。
   **解除後に届いた結果（`result-late` や、タイムアウトのあとに来た `result`）は、ロック中の結果としては扱わない。**
10. 条件を変えて繰り返す: ロックしてから数分置いて送る／端末を再起動して**一度もロック解除せずに**送る（再起動後は
    端末のデータ保護で IndexedDB が読めない可能性が最も高い）。

### 結果の読み方

| サーバログ／コマンドの様子                                               | 意味                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `push-sent` はあるが、`sw-received`・`sw-stage`・`result` のどれも来ない | **未配信**（購読の失効、通知の許可、ホーム画面追加）か、**SW からサーバへ届かない**（トンネル停止、トークン違い）のどちらか。この 2 つはこのログだけでは区別できない。`push-accepted`（Push サービスが受理）の有無と、ページを開いたときの購読状態で切り分ける |
| `sw-received` か `sw-stage` はあるが `result` が来ない                   | SW が起動したが、途中で止められた、または結果の `fetch` が失敗した。段階順で最後の `sw-stage` が、最後に観測できた段階（`received` だけが失われた場合も SW 起動済みとして扱う）。ページの Resend で再送を試す                                                  |
| `fail`（`timed out after 8000 ms`）の段階                                | その段階が 8 秒で決着しなかった（ロック中に IndexedDB や WebCrypto が保留されるとこうなりうる）                                                                                                                                                                |
| `result` で `idb-open` が `fail`                                         | ロック中は IndexedDB 自体が開けない                                                                                                                                                                                                                            |
| `read-plain` が `ok`、`decrypt` が `fail`（`read-cryptokey` は `ok`）    | 「読めるが復号できない」。事前の想定と一致                                                                                                                                                                                                                     |
| すべて `ok`                                                              | ロック中でも平文・暗号化とも使える。`sign-*` の ms が署名にかかった時間                                                                                                                                                                                        |
| `sentAt` から `result` までの差                                          | Push 送信から結果が届くまでの時間（どちらもサーバの時計なので端末との時計ずれの影響がない）                                                                                                                                                                    |

ログはサーバの `apps/ios-probe/.data/log.jsonl`（1 行 1 件の JSON）にも残る。

## この確認で確かめていないこと

- ロック中の結果そのもの（実機が要る）。PC では Chrome（Chromium 158、実際の FCM 経由の Push）で、購読、Push 送信、
  SW での IndexedDB 読み出し、AES-GCM 復号、BIP-340 署名、結果の送信までを確認した。Firefox は未確認。
- iOS の Push は Apple のサーバ経由で、PC の Chrome の経路（FCM）とは別。ロック中の SW の起動時間や、SW に許される
  実行時間は iOS 側の事情で決まるので、PC の ms は目安にならない。
- rime-wasm / rime-core での署名（上記の通り noble で代用）。

## 注意

- 実機でこの確認を行ったあとは、`push` コマンドで作った購読をサーバのデータごと消し、ローカルの `.data/` と
  `packages/crypto-interop/.probe/`（NIP-46 の試験接続を使った場合は、そのクライアント鍵が入る）を消す。NIP-46 の接続を
  試したなら、接続側（Rime の「クライアント」）でも失効させる。`.probe/` と `.data/` は `.gitignore` 済みだが、
  `git stash -u` やフォルダのバックアップには含まれるので、失効前の状態を残さない。

- テスト用の鍵（IndexedDB に置く秘密鍵、VAPID 鍵）は使い捨て。`.data/vapid.json` の VAPID 秘密鍵は、消せば
  次回に作り直される（購読は無効になるので、ページで購読し直す）。本番の鍵と混ぜない。
- トンネルを開いている間も、トークンを知らない人はページにも API にも触れない（上の「認証・宛先の制限」）。
  トークン付きの URL は秘密として扱い、貼る場所に気をつける。ログに Push の宛先 URL や鍵は入らないが、端末の
  User-Agent は入る。使い終わったらサーバとトンネルを止める。
- トンネルの URL が変わると別オリジンになる。ホーム画面のアイコンを消して追加し直し、購読し直す。
- 旧版（`id` がない）で保存した購読は、読み込み時に宛先 URL から `id` を補うので、そのまま `--to` で選べる。
- ログが 2 MiB に達すると、サーバ（507）も `push` コマンドも追記を止める（発行行を書けないときは送信前に止まる）。送信後の行（`push-accepted` など）が書けなかったときは、Push 自体は
  送られているので、`push` コマンドは「送信済みだがログに書けなかった」と表示して続ける（失敗扱いにしない）。`.data/log.jsonl`
  を消せば続けられる。
- 通知をタップすると、開いているページに戻るか、トークン付きの起動 URL を開く。
- Push の宛先（購読）は `.data/subscriptions.json` に平文で入っている。コミットしない（`.gitignore` 済み）。
