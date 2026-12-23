# 開発・検証用の WebApp と Service Worker の観測

iPhone ではインスペクタにログが出ない。そこで、開発・検証のビルドに限って、Service Worker（SW）とページの
エラー・計測を Sentry に送れるようにする。**既定のビルドには SDK が入らず、何も送らない。**
サーバー側は [server-observability.md](server-observability.md)。

## 設定

実際の値（DSN）はリポジトリに置かない。ビルドの環境変数か、gitignore 済みのローカルファイル（`.env.*`）に置く。
`.env.example` には変数名だけを収録している。

| 場所                                              | 項目                                                      | 既定                 | 設定                                                                                                                                                                          |
| ------------------------------------------------- | --------------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ビルドの環境変数（`apps/web` の Vite 設定が読む） | `PUBLIC_RIME_OBS_BUILD`                                   | 無効                 | `1` のときだけ SDK と観測のコードをバンドルに入れる。空欄・`0` は無効。ほかの値はビルドが失敗する。                                                                           |
| 同上                                              | `PUBLIC_RIME_OBS_SENTRY_DSN`                              | なし                 | HTTPS の Sentry DSN（`https://<公開キー>@<ホスト>/<数字のプロジェクト ID>`）。`PUBLIC_RIME_OBS_BUILD=1` のとき必須で、不正ならビルドが失敗する。フラグなしの DSN は無視する。 |
| 配信する同一オリジンのファイル                    | `/rime-obs.json`（ビルドの出力 `apps/web/build/` の直下） | ファイルなし（無効） | `{"enabled": true}` のときだけ送る。任意の `environment`（英小文字・数字・`.`・`_`・`-` の 32 文字以内、既定 `verification`）。                                               |

`PUBLIC_RIME_OBS_SENTRY_DSN` はバンドルに埋め込まれる。観測を有効にしたビルドの出力は、DSN を知ってよい人だけに配る
（公開サーバーに載せない）。実行時の設定ファイルを消すと、再ビルドなしで送信を止められるが、**効くのは次の初期化から**。設定は SW の起動時と
ページの読み込み時に一度だけ読み、得た送信口を保持する。すでに開いているページは再読み込みするまで、稼働中の SW は
終了して起動し直すまで、ファイルを消したあとも送信を続ける（稼働中に止める仕組みはない）。

iPhone の再テストの手順（`docs/iphone-rime.md` の WebApp のビルドに足す）:

```sh
# 値は gitignore 済みの .env.web-observability に置く（例: PUBLIC_RIME_OBS_BUILD=1 と PUBLIC_RIME_OBS_SENTRY_DSN=...）。
set -a; . ./.env.web-observability; set +a
PUBLIC_RIME_WEB_ORIGIN=$RIME_ORIGIN pnpm --filter @rime/web build
printf '{"enabled":true,"environment":"iphone"}' > apps/web/build/rime-obs.json
```

開発サーバー（`just dev-web`）では `apps/web/static/rime-obs.json`（gitignore 済み）に同じ内容を置く。
SW は更新されるとすぐ有効になる（`skipWaiting`）。ページを開き直すとページ側も送り始める。

## 送るもの

イベント名・フィールド名・値の種類は許可リスト（`apps/web/src/lib/observability/schema.ts`）で固定している。
数値は時間（ミリ秒、上限 24 時間）と件数（上限 1000）だけ。値はタグ（列挙・真偽・ランダムな試行 ID）と
`contexts.rime`（数値）に入る。どのイベントにも `ctx`（`sw` か `page`）が付く。

| イベント                 | いつ                                                                      | 値                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sw.boot`                | SW の起動（スクリプトの評価）と設定の確定後                               | `ready_ms`（起動から送信の準備まで）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `push.received`          | push イベントの受信                                                       | `kind`（`job`・`sync`・`devices_changed`・`revoked`・`enrollment`・`unknown`）、`cold`（SW の起動後の最初のイベントか）、`since_boot_ms`、`attempt`（ランダムな UUID）                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `job.claimed`            | claim の成功                                                              | `push_to_claim_ms`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `job.approval_requested` | 承認待ちに入った                                                          | `push_to_ask_ms`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `job.progress`           | 署名器の途中の段階（処理が途中で止められても残る）                        | `path`、`trigger`、`stage`（`resumed`・`signing`・`signed`）、`push_to_stage_ms`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `job.timeline`           | ジョブの処理の終わり（legacy は handler の終了、shared は署名器の終わり） | `path`（`legacy`・`shared`）、`trigger`（`push`・`resume`）、`outcome`（`decided`・`expired`・`released`・`held`・`deferred`・`duplicate`・`failed`）、`mode`（`automatic`・`approval`・`unknown`）、`claim`、`failed`（署名器が失敗の通知をしたか）、`push_to_claim_ms`、`claim_to_end_ms`、`push_to_end_ms`、`sign_ms`（`signing` から `signed` まで。要求の処理と、応答の組み立て・暗号化）、`complete_ms`（`signed` から complete が済むまで。応答の署名に必要な share の計算と、サーバーへの complete を含む）、`approval_wait_ms`、`lease_renews`、`notification_failed`、`mailbox_failed` |
| `shared.push`            | shared（jobProtocol 2）の push の処理                                     | `kind`、`cold`、`outcome`（`ok`・`failed`）、`duration_ms`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `click.received`         | notificationclick の受信（届いたか）                                      | `cold`、`since_boot_ms`、`attempt`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `click.timeline`         | クリックの処理の終わり                                                    | `outcome`（`ok`・`failed`）、`steps`（`click>click-focus>click-navigate>click-message>click-done` のような段階の列）、`duration_ms`                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `sw.error`               | SW の想定外の例外（`report` の経路）                                      | `where`（固定の列挙）、`error_type`、`code`（`ApiFailure` のコード）、スタックの位置                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `page.start`             | ページの起動                                                              | `display`（`standalone`・`browser`）、`controlled`（SW が制御しているか）、`ready_ms`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `page.confirm_shown`     | `/confirm` の表示                                                         | `via_message`（直前に SW のクリックの遷移の合図を受けたか）、`since_message_ms`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `page.error`             | ページの未処理の例外・Promise の拒否                                      | `where`（`window`・`rejection`）、`error_type`、`code`、スタックの位置                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

`stage` は署名器が値を持たない通知として、claim・承認待ちに入った・承認後の再開・署名・complete・失敗・手放した、を
legacy と shared の両方の既存の分岐から出す（`signer/stage.ts`）。ロック・通知の処理・API は変えない。shared の
承認待ち（`deferred`）は、その処理を閉じ、のちの再開の処理（`trigger: resume`）が、同じ SW の稼働中であれば承認待ちの
時間（`approval_wait_ms`）を測る。SW が間に終了した場合は測らない（値を作らない）。共有ワーカー（`shared-worker.ts`）は、
承認の通知を実際に出した時点で `approval_requested` を通知する（処理の外なので、`job.approval_requested` の単独のイベント）。
どの通知も、観測の失敗・遅れでジョブと通知の処理を変えない（例外は握りつぶし、観測の送信の待ちは別の `waitUntil`）。
署名器の「別の端末が lease を持っている（conflict）」は失敗ではなく `released` として通知する。

署名器の通知は、**処理を取得した試行**（legacy は claim を行った試行、shared はロックを取って claim した試行）に結び付ける。
後発の push は、先の試行への結び付きを上書きしない。legacy は、先の試行が動いている間に同じジョブの push が来ると、ハンドラが
後発を重複として終えるので、`outcome: duplicate` の `job.timeline` を後発の試行として記録する。shared は、ロックを取れず
claim しなかった push を、同じジョブの別の試行が動いていたときは `duplicate`、そうでなければ `released` として閉じる。
署名器の通知は試行の ID を持たないため、shared で複数の push が claim の前に並んでいた場合は、待っている最も古い push に付ける
（ロックの取得順と一致しないことがあり、その場合も `sign_ms`・`complete_ms` などの段階の間の時間は正しい）。

観測は、既存の検証を通る前の push の本文を受け取るが、種類は文字列のときだけ、ジョブ ID は 64 桁の 16 進の文字列のときだけ
読み、文字列への変換はしない。観測側のどの失敗も SW のリスナー・ジョブ・通知の処理へ伝えない（同期・非同期とも握りつぶす）。

`push.received` から `job.timeline` までが出ない場合は、SW がその間に止められたと読める（`push.received` と
`job.claimed` は処理の途中で先に送る）。クリックは `click.received` の有無で、タップが SW に届いたかを分ける。

エラーの `error_type` は例外の `name` が許可リスト（`Error`・`TypeError`・`RangeError`・DOMException の名前など）に
あるときだけで、それ以外は `other`。メッセージ・`cause`・プロパティは読まない。スタックは **自アプリのファイル名・行・列**
だけで、20 フレームまで。関数名・変数・前後のソース・絶対パスは持たない。ファイル名は、スタックの文面が自由に作れるので
形では通さず、ビルドで確定した集合に一致するものだけを残す。

- SW: `service-worker.js` の 1 つ。一致しないフレームはファイル名を持たず、行と列だけになる。
- ページ: ビルドが生成する自アプリの JS の成果物の一覧（`build/rime-obs-files.json`、`build/_app/**/*.js` のファイル名だけ。
  観測のビルドのときだけ生成し、`scripts/check-observability-bundle.mjs` が出力と完全に一致することを検査する）にあるものだけ。
  一覧にない名前（画像や fetch の取得に由来する名前、アプリの成果物ではない JS を含む）、ファイル名のないフレームは、固定の
  文字列 `page` にする。実行時に集めた URL（Resource Timing など）から許可の集合は作らない。一覧が読めない・空・形が不正
  （一つでも形の合わない名前を含む）ときは、一覧全体を信用せず、すべてのフレームが `page` になる（fail-closed）。開発サーバー
  （`just dev-web`）には一覧がないので、常にすべて `page`。

## 除去（送信の前）

1. **入口の許可リスト**: `Observer` はイベント名とフィールド名を許可リストに通し、値が列挙・真偽・UUID・上限つきの
   数値でないものは捨てる（例外は投げない）。任意の文字列は入口で通らない。
2. **`beforeSend` の組み立て直し**（`scrub.ts`）: SDK が渡すイベントを加工せず、許可リストにあるものだけから新しい
   イベントを作る。メッセージ（名前の一致するものだけ）・例外の値・パンくず・ユーザー・リクエスト・URL・`extra`・
   `modules`・`server_name`・`release`・`transaction` は引き継がない。SDK に直接渡されたイベントも同じ関門を通る。
   名前が一致しないメッセージのイベントは捨てる。
3. **最後の網**: 組み立てた全文に、鍵・秘密・URL の形（`nsec1`・`npub1`・`bunker://`・`nostrconnect://`・`rime-pair:`・
   `secret`・`Bearer`・`scheme://`・40 文字以上の 16 進や token・`?k=v`）が残っていればイベントごと捨てる。
4. **SDK の自動収集は使わない**: 統合（integrations）は空。グローバルなエラーの捕捉、パンくずの自動収集（fetch・
   console・DOM・URL の履歴）、セッションのリプレイ、性能の計測、セッション、クライアントレポートは動かない。
   ユーザー情報・Cookie・ヘッダ・本文・クエリ・スタックの変数・ソースの前後の行の収集は `dataCollection` で切る。
   グローバルな Hub を使わず、独立した client と scope にだけ送る。送信は `credentials: "omit"`、
   `referrerPolicy: "no-referrer"`・`redirect: "error"` の fetch で、DSN の送信先だけに行く（リダイレクトは追わない）。
5. **送信口の手前の検査**（`guard.ts`）: SDK は `beforeSend` を通らない経路（event hint の添付、SDK 内部のエラーイベント、
   後付けのパッケージ情報）で封筒に物を足せる。そこで、実際に送る封筒を最後に検査し、ヘッダが `event_id`・`sent_at`・
   `sdk`（名前と版だけ）、アイテムが `event` 1 件だけ、イベントが許可リストから組み立て直したものと完全に一致し、SDK の
   メタデータが固定（空の統合・自身のパッケージ・`infer_ip: never` だけ）で、16 KB 以下のものだけを送る。ほかはすべて捨てる。
6. **頻度の上限**（`limiter.ts`、連続する 60 秒）: 計測は名前ごとに 12 件、エラーは（名前・場所・型）ごとに 1 件・
   エラー全体で 6 件、全体で 40 件。上限にかかった件数は次の送信に `dropped` で添える。準備前にためるのは 32 件まで。

送信の封筒に SDK 自身が付けるのは、`sdk`（名前・版・パッケージ名・`infer_ip: never`）、`sent_at`、イベント ID、時刻だけ。
**送信元の IP アドレスは、HTTPS の接続の性質として Sentry のサーバーには見える。** プロジェクトの設定
（Prevent Storing of IP Addresses）で保存しない設定にしておく。

## 送ってはいけないものと試験

試験は `apps/web/src/lib/observability/` と `apps/web/src/service-worker/index.observability.spec.ts`。
`sentry-sink.spec.ts` の `nothing forbidden reaches the envelope, through every channel` は、項目ごとに次の経路すべて
（例外のメッセージ・名前・`code`・`cause`・スタックの文面と URL、観測の入口の各フィールド、SDK への直接の
`captureException`・`captureMessage`・`addBreadcrumb`・`setUser`・`setTag`・`setExtra`・`setContext`・`captureEvent`
（リクエスト・Cookie・ヘッダ・ユーザーの IP・`vars`・前後のソース・URL・タグ・コンテキスト・SDK 情報を含む））に
その文字列を流し込み、実際の SDK と差し替えた送信口で、封筒の全文に目印も本文も残らないことを確かめる。

| 送ってはいけないもの       | 試験（`nothing forbidden reaches the envelope, through every channel` の項目名） |
| -------------------------- | -------------------------------------------------------------------------------- |
| 端末の持ち分               | `device share`                                                                   |
| 端末鍵                     | `device key`                                                                     |
| nsec                       | `nsec`                                                                           |
| 復旧キット                 | `recovery kit`                                                                   |
| nonce                      | `nonce`                                                                          |
| イベントの中身と content   | `event body and content`                                                         |
| NIP-44/04 の平文           | `NIP-44 / NIP-04 plaintext`                                                      |
| NIP-44/04 の暗号文         | `NIP-44 / NIP-04 ciphertext`                                                     |
| bunker URI の secret       | `bunker URI secret`                                                              |
| nostrconnect の secret     | `nostrconnect secret`                                                            |
| 招待コード（招待の URI）   | `invite code`                                                                    |
| `pairing_secret`           | `pairing secret`                                                                 |
| セッショントークン         | `session token`                                                                  |
| HTTP 認証の署名            | `HTTP auth signature`                                                            |
| Push 購読の endpoint       | `push subscription endpoint`                                                     |
| Push 購読の鍵              | `push subscription keys`                                                         |
| IP アドレス                | `IP address`                                                                     |
| URL のクエリとフラグメント | `URL query and fragment`                                                         |

そのほかの試験:

- `stack.spec.ts`: 短い合成値（短いトークン、ドット区切りの IPv4、ファイル名の形の秘密など）を、スタックの関数名・
  ファイル名・クエリ・SDK へ直接渡したフレームの各欄に単体で入れても、実 SDK の封筒に残らない／ページのファイル名は
  ビルドの一覧にあるものだけ。
- `page-stack.spec.ts`・`file-manifest.spec.ts`: ページの実際の読み込み経路（設定・一覧・実 SDK・モックの送信口）で、同一
  オリジンの非スクリプトの取得（画像・fetch）に由来する合成の IP・トークン入りの名前が（Resource Timing に載っていても）
  `page` になり、一覧にある成果物の名前は残り、一覧が読めない・空・不正なときはすべて `page` になる。
- `guard.spec.ts`: 送信口の手前の検査（添付・複数アイテム・client_report・session・transaction・余分なヘッダ・SDK 情報の
  後付け・許可外のタグ・コンテキスト・サイズ）を拒否し、実 SDK で添付や処理中の例外が出ても封筒に残らない。
- `stages.spec.ts`・`signer/stage.spec.ts`・`packages/crypto-interop/test/shared-worker-e2e.test.ts`: shared と legacy の
  両方で、claim・署名・complete・承認待ちに入った・承認後の再開・失敗を、実際の所要時間と状態として実 SDK とモックの
  送信口で確かめる（e2e は実サーバー・実 wasm の署名器で、承認待ちから再開・完了までの段階の順を確かめる）。
- `sentry-sink.spec.ts`: 全項目を一度に流す（`all categories at once`）／封筒の項目が許可リストだけで、ユーザー・
  リクエスト・パンくず・`extra` がない（`only allowlisted fields …`）／スタックは既知のファイル名と位置だけ／SDK を作って
  `console`・`fetch` を使っても何も送られない（`creating the SDK and using the page sends nothing`）／送信は DSN の
  origin だけで Cookie も Referer もなく、リダイレクトを追わない（`redirect: "error"`）。
- `index.observability.spec.ts`: SW の実際の配線で、既定のビルドは push・クリック・例外でも一切のネットワーク要求を
  しない／観測のビルドでも設定ファイルがない・HTML・無効・読めないときは設定の取得以外の要求をしない／有効なら
  `sw.boot`・`push.received`・`job.timeline`・`click.received`・`click.timeline` が送られ、アカウント ID・ジョブ ID・
  オリジン・確認の URL が封筒に残らない／例外はメッセージも `code` も残らない／観測先の POST が未解決でも shared の
  push → tick の鎖は先に進み、観測の待ちは別の `waitUntil` に登録される。
- `page.spec.ts`: ページ側（既定は要求も listener もなし、設定が無効なら取得のみ、有効なら起動・`/confirm` の表示・
  例外が型だけで送られる）。
- `worker.spec.ts`・`observer.spec.ts`・`limiter.spec.ts`: 段階の印から時間への変換（自動／承認待ち、冷たい起動、クリックの
  段階）、頻度の上限、準備前の待ち行列の上限、Sink の例外がアプリへ出ない。

## 既定のビルドに入らない根拠と CSP

- **ビルド**: 観測のコードの入口（`worker.ts`・`page.ts`・`loader.ts`）は、Vite の `define` が埋める `RIME_OBS_BUILD`
  の定数で始まる。無効のビルドでは `false` になり、以降の枝は SDK の動的 import（`loader.ts`）ごとバンドルから消える。
  `imports.spec.ts` は、SDK を import するのが `sentry-sink.ts` だけで、それを読み込むのが `loader.ts` の動的 import
  だけであることを、ソースの検査で確かめる。
- **出力の検査**: `pnpm --filter @rime/web build`（`just build`）の最後に `scripts/check-observability-bundle.mjs` が走る。
  既定のビルドでは、すべての出力（JS・HTML・JSON）に `sentry`・`rime-obs.json`・観測のイベント名がなく、CSP の
  `connect-src` が `'self'` だけであることを確かめ、そうでなければビルドが失敗する。有効のビルドでは、SW とページの
  両方に SDK があり、`connect-src` が `'self'` と DSN の origin だけで、DSN が HTML に出ないことを確かめる。
  API の origin を分けたビルド（`PUBLIC_RIME_API_ORIGIN`）では、どちらも `connect-src` にその origin が一つ加わった形と
  完全に一致することを確かめる。
- **CSP**: 観測は、既定では `connect-src` に何も足さない。`PUBLIC_RIME_OBS_BUILD=1` のときだけ、DSN の origin（スキーム・
  ホスト・ポートだけ）が足される（`build-config.ts`、試験は `build-config.spec.ts`）。静的ホストが HTTP ヘッダーでも
  同じ CSP を付ける場合は、ヘッダー側にも同じ origin を足す。SW の通信は SW スクリプトの CSP（ヘッダー）に従う。

## 依存と制約

- 追加した依存は `@sentry/browser` 1 つ（MIT）。固定した版と、バンドルの増分は PR の本文に記す。
  SDK は無効のビルドには入らず、有効のビルドでも設定ファイルが有効になるまで読み込まない。
- 実機（iPhone の SW・実際の Sentry）での動作は、この試験の対象外。試験は SDK と送信口の差し替え（fetch のモック）で、
  外部へは送らない。
- ソースマップは扱わない。スタックの位置は圧縮後のファイル名・行・列で、読み解きはオーナーの側で行う。
- **既知の制約（計測の正確さ）**。同じジョブの push が再配送で重なると、段階の分類と所要時間の一部が欠けうる。
  shared で先の push の処理が後の push の署名の途中に戻ると、claim と署名が別の試行に分かれて `sign_ms` が出ない。
  legacy で先の試行が終わった後に後の push が claim すると、`duplicate` と shared の `resume` に誤って分類されうる。
  原因は、署名器の段階の通知が試行の識別を持たない（値を持たない通知にした）こと。秘密の除去・既定で送らないこと・
  ジョブと通知の処理には影響しない。iPhone の再テストで重なりが実際に見えたら、署名器の段階の通知にメモリの中だけの
  不透明な試行のトークンを通す後続の修正で直す。
