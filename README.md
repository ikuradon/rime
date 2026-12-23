# Rime

NIP-46 remote signer with per-device 2-of-2 FROST shares and Web Push.

各端末とサーバが FROST 2-of-2 の持ち分を持つ NIP-46 リモート署名器。サーバは Web Push で
WebApp（PWA）を起こし、WebApp の Service Worker が自動で署名する。

> **注意 / Notice**
>
> Rime は設計検証と実装を進めている実験的プロジェクトです。Rime 自体の独立したセキュリティ監査は未実施です。
> 本番環境や実際に使用する Nostr アカウント・復旧鍵には使わず、破棄できるテスト鍵と環境で試してください。
> 今は、サーバのバックアップを取ったあとに署名や設定の変更が一つでもあれば、それを戻してもアカウントは元に戻りません。
> サーバのデータを失うと、nsec をほかに持っていない限り、そのアカウントで二度と署名できなくなることがあります
> （[バックアップと復元](docs/server-storage.md#バックアップと復元)）。
>
> Rime is an experimental project: its design is still being validated and implemented. Rime itself has not
> had an independent security audit. Do not use it in production or with a Nostr account or recovery key you
> actually use; try it only with disposable test keys and environments.
> For now, a server backup does not bring an account back if anything was signed or changed after it was taken.
> If the server's data is lost, the account may never be able to sign again unless you hold its nsec elsewhere
> ([details, in Japanese](docs/server-storage.md#バックアップと復元)).

## 構成

```
crates/                 Cargo workspace
  rime-api/             WebApp とサーバ間の JSON の型（serde。TS 版は packages/api-types）
  rime-core/            暗号の中核（FROST・NIP-46 の型）
  rime-wasm/            rime-core を wasm-bindgen でブラウザ向けに包む
  rime-server/          API・NIP-46・Web Push・kind 24133 専用 Relay（tokio + axum）
apps/                   pnpm workspace（Vite+）
  web/                  WebApp: SvelteKit + adapter-static の PWA（SPA）
                        Service Worker は src/service-worker/
  lp/                   ランディングページ: SvelteKit（全ページ prerender）
  ios-probe/            iPhone 実機確認用の使い捨て PWA（本番とは別物。docs/ios-probe.md）
packages/
  api-types/            WebApp とサーバ間の型（TypeScript）と、Rust との共有フィクスチャ
  crypto-interop/       rime-core の署名・暗号文を nostr-tools で検証し、実サーバを実際のクライアントライブラリで試すテスト
docs/                   設計メモ（部品の境目: architecture.md、暗号の技術検証: crypto-spike.md）
```

## 必要なもの

iPhone・iPad では iOS / iPadOS 18.5 以降（Safari 18.5 以降）が必要です。Safari で Rime をホーム画面に追加し、
追加したアイコンから開いてください。

[mise](https://mise.jdx.dev/) で Node.js・pnpm・just・Rust・wasm-pack を揃える（版は
`mise.toml`、Rust のコンポーネントと wasm32 ターゲットは `rust-toolchain.toml`）。Rust の
ビルドには C コンパイラ（`cc`）も要る。

```sh
mise install
just install        # pnpm install --frozen-lockfile
```

## 開発コマンド

mise の環境でビルドすると、sccache が Rust のコンパイル結果を同じマシン上の worktree 間で共有する。

| コマンド          | 内容                                                                                      |
| ----------------- | ----------------------------------------------------------------------------------------- |
| `just check`      | 手元の検査（Rust と TS の fmt・lint・型チェック・テスト。WASM が要る web の試験は飛ばす） |
| `just check-rust` | rustfmt・clippy（native と wasm32、`-D warnings`）・cargo test・wasm32 テスト（Node）     |
| `just check-ts`   | `pnpm check`: vp check・ESLint・Prettier・svelte-check・tsc・vp test                      |
| `just fix`        | 整形と自動修正を全部適用                                                                  |
| `just build`      | cargo build・wasm-pack build・apps/web と apps/lp のビルド                                |
| `just serve`      | rime-server を起動（`RIME_ADDR`、既定 `127.0.0.1:8080`、`/healthz`）                      |
| `just dev-web`    | WebApp の開発サーバ                                                                       |
| `just dev-lp`     | LP の開発サーバ                                                                           |

## lint と整形

インデントは全言語・全ファイルでスペース 2 つ（`.editorconfig`）。

- Rust: rustfmt（`rustfmt.toml`, `tab_spaces = 2`）、clippy は `[workspace.lints]` で
  pedantic を有効にし `-D warnings` で実行。`unsafe_code = "forbid"`。
- TypeScript: Vite+ の Oxfmt と Oxlint（型情報付き lint と型チェックも、設定はルートの
  `vite.config.ts`）。tsconfig の strict 系は `tsconfig.base.json` に集約。
- Svelte: Oxfmt と Oxlint は `.svelte` のテンプレートを扱わないため、`.svelte` に限って
  Prettier（prettier-plugin-svelte）と ESLint（eslint-plugin-svelte）を使う。型は
  svelte-check で検査する。

## ライセンス / License

MIT OR Apache-2.0（[LICENSE-MIT](LICENSE-MIT)、[LICENSE-APACHE](LICENSE-APACHE)）のどちらかを選んで使える。
明示しない限り、Rime に貢献された成果物は、追加の条件なしに同じ MIT OR Apache-2.0 で提供されるものとする。
第三者のコードとデータの表示は [THIRD_PARTY.md](THIRD_PARTY.md)。セキュリティの報告は [SECURITY.md](SECURITY.md)。

Licensed under either of MIT or Apache-2.0 at your option. Unless you explicitly state otherwise, any
contribution intentionally submitted for inclusion in Rime shall be dual licensed as above, without any
additional terms or conditions.
