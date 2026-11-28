# Third-party notices / 第三者の表示

Rime 本体は MIT OR Apache-2.0（[LICENSE-MIT](LICENSE-MIT)、[LICENSE-APACHE](LICENSE-APACHE)）。
このファイルは、リポジトリに含まれる第三者の素材と、第三者の表示の置き場所の入口。

## NIP-44 のテストベクトル

- ファイル: `crates/rime-core/tests/vectors/nip44.vectors.json`（テストデータ。製品のコードには入らない）
- 出典: <https://github.com/paulmillr/nip44> の `nip44.vectors.json`
- 取得した revision: `1f8dba1707d065b39329b75012a13a6d1d8124f5`（このファイルを最後に変更した上流のコミット、
  2023-12-19）。確認時の上流の最新 `671a1f04bcfacaf125b0db68adc45bc9ce0e763b` でも内容は同一。
- SHA-256: `269ed0f69e4c192512cc779e78c555090cebc7c785b609e338a62afc3ce25040`
  （NIP-44 に載る値。`crates/rime-core/src/tests/nip44_vectors.rs` が実行時に照合する）
- 変更: なし（上流のバイト列のまま）。
- 条件: 上流のリポジトリには、リポジトリ全体を対象にした包括的なライセンス表示がない（2026-11 時点で確認。各言語の
  実装ディレクトリのライセンス表示は、この JSON を対象としない）。Rime はこのファイルを、NIP-44 の仕様に付属する公開の
  テストベクトルとして、互換性の検証のためだけに置いている。上流が条件を示した場合はそれに従い、求められれば削除または
  差し替える。

## Nostr の NIP 文書

NIP（<https://github.com/nostr-protocol/nips>）は public domain（同リポジトリの README に "All NIPs are public
domain" とある）。Rime の実装とテストは NIP-44、NIP-46、NIP-19 などの仕様に基づく。

## WebApp に同梱するライブラリ

`apps/web/static/THIRD_PARTY_LICENSES.txt` に、WebApp に同梱する jsQR（Apache-2.0）と qrcode-generator（MIT）の
表示がある。重複を避けるため、ここには再掲しない。

## 依存パッケージ

Rust の crate（`Cargo.lock`）と npm のパッケージ（`pnpm-lock.yaml`）は、それぞれの配布元のライセンスで利用する。
Rime の成果物（WebApp や LP の JS・Wasm、`rime-server` のバイナリ）を配布するときは、同梱する依存に必要な表示を
その成果物に添える（MPL-2.0 の一部の依存と、`secp256k1-sys` などの同梱 C ソースの表示も対象）。

開発・検証用のビルド（`PUBLIC_RIME_OBS_BUILD=1`、[web-observability.md](docs/web-observability.md)）だけが `@sentry/browser`（MIT）を
バンドルする。既定のビルドには入らない。そのビルドの出力を配布するときは、MIT の表示をその成果物に添える。
