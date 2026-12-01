# docs

Rime の設計メモ置き場。

- [architecture.md](architecture.md): 部品の境目（rime-core の入口、サーバと端末のプロトコル、api-types、NIP-46 と内蔵 Relay の境目、作業単位）
- [crypto-spike.md](crypto-spike.md): 暗号の技術検証（ライブラリ選定、DKG・署名・再共有・ECDH・NIP-44/04・復旧キット）
- [nsec-import.md](nsec-import.md): 既存 nsec の取り込みと、新規端末の保存確認
- [ios-probe.md](ios-probe.md): iPhone 実機でロック中の Push・IndexedDB・署名を確かめる使い捨ての確認用 PWA と、トンネルの手順
- [iphone-rime.md](iphone-rime.md): iPhone 実機で Rime 本体（WebApp・rime-server）がロック中の Push から NIP-46 の署名まで完了するかを確かめる手順（PC のクライアント `nip46-probe`、同一オリジンのプロキシ）
- [web-observability.md](web-observability.md): 開発・検証用の WebApp と Service Worker の Sentry 観測（既定は無効。設定、送るもの、除去、既定のビルドに入らない根拠）
- [ui-sheets.md](ui-sheets.md): WebApp の画面のシート（iPhone）と中央の窓（PC）の設計（UI-S0。部品・URL・長い操作の途中で閉じるときの文・PR の分け方と受け入れ条件・iPhone の実機の項目）
- [sas-code.md](sas-code.md): カメラなしの端末の追加（SAS）の照合コードを入力しやすくする設計（SAS-C。案の比較・短くするときの安全の論証・境目の変更・入力欄の規則・PR の分け方）
