# iPhone 実機テスト（`apps/ios-probe`）

Rime の前提を iPhone の実機で確かめるための、**使い捨ての**確認用 PWA。本番の WebApp（`apps/web`）とは
別物で、コードも鍵も共有しない。テストが済んだら捨ててよい。

## 確かめること

| #   | 問い                                                                                                                 | 結果に出る段階                            |
| --- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| 1   | ホーム画面に追加した PWA が Web Push を受け取れるか                                                                  | サーバログに `sw-received` が出るか       |
| 2   | **画面ロック中**の Service Worker が、IndexedDB の平文の値を読めるか。取り出せない AES 鍵（WebCrypto）で復号できるか | `read-plain`、`read-cryptokey`、`decrypt` |
| 3   | ロック中に、その値で BIP-340 署名を完了し、結果を `fetch` でサーバに返せるか。かかった時間                           | `sign-plain`、`sign-decrypted`、`result`  |
| 4   | 結果をページに出し、サーバにもログとして残す（いつ送り、いつ届き、どの段階で失敗したか）                             | ページの Server log、`.data/log.jsonl`    |

オーナーのメモでは、ロック中は「読めるが復号できない」。`read-encrypted` / `read-cryptokey` は通るのに `decrypt`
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
  .data/                     実行時データ（VAPID 鍵、購読、ログ）。git には入れない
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

SW は Push を受けると、まず `received` をサーバに送り（以降で SW が落ちても「届いた」ことは残る）、probe を走らせ、
結果を `/api/report` に POST し、最後に**必ず**通知を出す（iOS は通知を出さない Push を続けると購読を失効させる）。
結果は IndexedDB にも保存され、送信に失敗したものはページの「Resend unsent results」で再送できる（サーバでは
`result-late`）。

## PC での動作確認（ロック以外の流れ）

```sh
mise install && just install
pnpm --filter @rime/ios-probe build
pnpm --filter @rime/ios-probe serve        # http://127.0.0.1:8787
```

別の端末（ターミナル）で:

1. Chrome（シークレットではない通常のウィンドウ。シークレットでは Push が使えない）で
   `http://localhost:8787` を開く。`localhost` は HTTPS 無しでも secure context として扱われる。
2. 「1. Write test values to IndexedDB」→「2. Allow notifications & subscribe」を押す。
3. 「Run probe here」で、ページ内で probe を走らせた基準値を見る。
4. `pnpm --filter @rime/ios-probe push` で Push を送る。コマンドは SW の結果が届くまで待ち、各段階を表示する。
   `--delay 10` で送信を 10 秒遅らせられる（iPhone ではこの間にロックする）。`--no-wait` は結果を待たない。

終了コード: 0 = 全段階成功、3 = いずれかの段階が失敗、4 = 60 秒待っても結果が来ない、1 = 購読なし／Push 失敗。

## iPhone に出す: トンネルの選び方

iOS で Web Push が使えるのは **iOS / iPadOS 16.4 以降**で、**ホーム画面に追加した PWA** だけ（Safari のタブでは
使えない）。サービス・ワーカーと通知には **HTTPS（信頼される証明書）** が要る。自己署名証明書は iOS では
サービス・ワーカーが登録できず使えない。手元の PC を HTTPS で iPhone に見せる方法:

| 方法                            | アカウント                      | URL                                         | 向き・注意                                                                                                                                  |
| ------------------------------- | ------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tailscale Funnel**（推奨）    | 要（Tailscale、無料枠で足りる） | 固定（`<host>.<tailnet>.ts.net`）           | URL が変わらない。iPhone に Tailscale アプリは**不要**（公開 URL）。初回に管理画面で HTTPS と Funnel を有効にする。                         |
| **cloudflared の quick tunnel** | **不要**                        | 起動のたびに変わる（`*.trycloudflare.com`） | 登録なしですぐ使える。ただし URL が変わると、通知許可・購読・ホーム画面のアイコンが別オリジン扱いになり**やり直し**。1 回の試験なら十分。   |
| `tailscale serve`               | 要                              | 固定                                        | tailnet 内だけに公開。iPhone に Tailscale アプリが要り、**ロック中に VPN が維持されるか**が別の不確定要素になるので、この確認には向かない。 |
| ngrok                           | 要（authtoken）                 | 無料枠で固定ドメインが 1 つ                 | 動くが、アカウントが要るうえ Funnel より利点がない。無料枠は初回アクセスに警告ページを挟む場合がある。                                      |
| localtunnel                     | 不要                            | 変わる                                      | 不安定で、初回に確認ページを挟むため、PWA のインストールや SW に向かない。                                                                  |

**推奨**: すでに Tailscale を使っている（この PC には入っている）なら **Tailscale Funnel**。URL が固定なので、
ロック試験を何度やり直してもホーム画面のアイコンと購読が生きる。アカウントを作りたくない・1 回だけ試したい
なら **cloudflared の quick tunnel**。

どちらも PC 側は `127.0.0.1:8787` を向けるだけでよい（サーバは既定で `127.0.0.1` にしか待ち受けない）。

### A. Tailscale Funnel

```sh
# 1. サーバ（別ターミナルで動かし続ける）
pnpm --filter @rime/ios-probe build
pnpm --filter @rime/ios-probe serve

# 2. 公開（初回は、表示される URL を開いて管理画面で HTTPS と Funnel を有効にする）
tailscale funnel --bg 8787
tailscale funnel status          # https://<host>.<tailnet>.ts.net/ が出る

# 後片付け
tailscale funnel reset
```

### B. cloudflared（アカウント不要）

```sh
# 入れる（どれか）
brew install cloudflared
# Debian/Ubuntu:
curl -fsSL -o /tmp/cloudflared.deb https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb
sudo dpkg -i /tmp/cloudflared.deb

# サーバを動かしたまま、別ターミナルで
cloudflared tunnel --url http://127.0.0.1:8787
# 出力の https://<ランダム>.trycloudflare.com が iPhone で開く URL。止めると URL は無効になる。
```

## iPhone での手順

1. PC でサーバを起動し、上のどちらかで HTTPS の URL を用意する。
2. iPhone の **Safari** でその URL を開く（まず Safari で試す）。
3. 共有ボタン →「ホーム画面に追加」→ 追加。**ホーム画面に出来たアイコンから**開き直す（Safari のタブのままだと
   `standalone` が `false` で、Push は使えない）。
4. ページ上部の Environment を確かめる: `secure context: true`、`standalone: true`、`PushManager: true`。
5. 「1. Write test values to IndexedDB」を押す（平文の値、取り出せない AES 鍵、暗号化した値を置く）。
6. 「2. Allow notifications & subscribe」を押し、通知を許可する（**ボタンを押した直後でないと許可を求められない**）。
   `push subscription: subscribed` と、PC のサーバログの `subscribed:` を確認する。
7. 基準値として「Run probe here」を押す（画面が点いている間の結果）。
8. ロックなしの Push: PC で `pnpm --filter @rime/ios-probe push`。通知が出て、PC に結果が表示される。
9. **本番の試験（ロック中）**: PC で `pnpm --filter @rime/ios-probe push --delay 15` を実行し、カウントダウンの間に
   iPhone の**サイドボタンでロック**する。しばらく待ち（PC に結果が表示される）、ロック画面に出た通知の本文に
   「all stages ok」か「failed at …」が入る。ロックを解除してページを開くと「Server log」と
   「Results stored on this device」に段階ごとの結果が出る。
10. 条件を変えて繰り返す: ロックしてから数分置いて送る／端末を再起動して**一度もロック解除せずに**送る（再起動後は
    端末のデータ保護で IndexedDB が読めない可能性が最も高い）。

### 結果の読み方

| サーバログ／コマンドの様子                                            | 意味                                                                                             |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `push-sent` はあるが `sw-received` が来ない                           | Push が SW まで届いていない（購読の失効、通知の許可、ホーム画面追加、ネットワーク）              |
| `sw-received` はあるが `result` が来ない                              | SW が起動したが、途中で止められた、または結果の `fetch` が失敗した。ページの Resend で再送を試す |
| `result` で `idb-open` が `fail`                                      | ロック中は IndexedDB 自体が開けない                                                              |
| `read-plain` が `ok`、`decrypt` が `fail`（`read-cryptokey` は `ok`） | 「読めるが復号できない」。オーナーのメモと一致                                                   |
| すべて `ok`                                                           | ロック中でも平文・暗号化とも使える。`sign-*` の ms が署名にかかった時間                          |
| `sentAt` から `result` までの差                                       | Push 送信から結果が届くまでの時間（どちらもサーバの時計なので端末との時計ずれの影響がない）      |

ログはサーバの `apps/ios-probe/.data/log.jsonl`（1 行 1 件の JSON）にも残る。

## この確認で確かめていないこと

- ロック中の結果そのもの（実機が要る）。PC では Chrome（Chromium 158、実際の FCM 経由の Push）で、購読、Push 送信、
  SW での IndexedDB 読み出し、AES-GCM 復号、BIP-340 署名、結果の送信までを確認した。Firefox は未確認。
- iOS の Push は Apple のサーバ経由で、PC の Chrome の経路（FCM）とは別。ロック中の SW の起動時間や、SW に許される
  実行時間は iOS 側の事情で決まるので、PC の ms は目安にならない。
- rime-wasm / rime-core での署名（上記の通り noble で代用）。

## 注意

- テスト用の鍵（IndexedDB に置く秘密鍵、VAPID 鍵）は使い捨て。`.data/vapid.json` の VAPID 秘密鍵は、消せば
  次回に作り直される（購読は無効になるので、ページで購読し直す）。本番の鍵と混ぜない。
- トンネルを開いている間、URL を知っている人は誰でもページと `/api/log` を見られる（ログに Push の宛先 URL や
  鍵は入らないが、端末の User-Agent は入る）。使い終わったらサーバとトンネルを止める。
- トンネルの URL が変わると別オリジンになる。ホーム画面のアイコンを消して追加し直し、購読し直す。
- Push の宛先（購読）は `.data/subscriptions.json` に平文で入っている。コミットしない（`.gitignore` 済み）。
