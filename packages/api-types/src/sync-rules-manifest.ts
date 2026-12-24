export const syncRulesManifest = String.raw`{
  "rules": [
    {
      "api_protocol": 2,
      "rules_id": "80a2ad65f54a10d4523c526beb17968fcfc5b965a1f6c5bee8b49a929eb87dd1",
      "series": 1,
      "decision": "initial",
      "basis": "Baseline acceptance at 43ea111; unmarked production records remain readable but cannot be used as repair evidence."
    },
    {
      "api_protocol": 2,
      "rules_id": "60494e3742eb0b2142686c271044f08012de0d0477e81028a08d1cc9c6547ee4",
      "series": 1,
      "decision": "compatible",
      "basis": "F9 R-a1 adds signed marks and the repair grant. Legacy header signatures, record fold and checkpoint bodies keep their acceptance."
    },
    {
      "api_protocol": 2,
      "rules_id": "62b01ab03caf5acde93adc48b0206767d5a2d5d697467fd1e51d1f40302bb564",
      "series": 1,
      "decision": "compatible",
      "basis": "F9 R-a1 review allows interleaved same-series release marks during rollout. A diagnosis still covers the newest mark in the range. Legacy acceptance and shared fold decisions are unchanged."
    },
    {
      "api_protocol": 2,
      "rules_id": "e40281abf3f70024b0e41b0479d8731f594c8131a981e2b9a9b8c4610e5a3fe9",
      "series": 1,
      "decision": "compatible",
      "basis": "UI-S6b は、印の別の IndexedDB（client-marks.ts）と、その export を足した。同期の記録・checkpoint・fold・ヘッダの受け入れは変えない。確かめた受理のベクトル: rime-core の compatible_marks_and_repair_grant_vector（現在の規則で再生成し、旧署名・旧印・受理・初期チェックポイントの部分は同一）と repair の 11 件が成功、packages/api-types の sync-rules の試験 2 件が成功、Web の同期の読み取りの試験（apps/web/src/lib/sync、RIME_REQUIRE_WASM=1。repair-vector を含む）27 ファイル 101 件が成功。"
    },
    {
      "api_protocol": 2,
      "rules_id": "6935b214758c918ff992cd25b12f4e1ed020c3a0a7775a6f9b799c56a9a6d802",
      "series": 1,
      "decision": "compatible",
      "basis": "L118 L3（I6 3a）: 読取りが unavailable のときの停止の理由の分類（transport → protocol_mismatch）だけ。GET /v1/server で版の不一致を確かめた場合に限り、停止の理由を更新にする。受理・拒否の判定は不変。確かめた受理のベクトル: rime-core の compatible_marks_and_repair_grant_vector（現在の規則で再生成し、旧署名・旧印・受理・初期チェックポイントの部分は同一。変わったのは現在の規則の rules_id を持つ部分だけ）と repair の 11 件が成功、packages/api-types の sync-rules の試験 2 件が成功、Web の同期の読み取りの試験（apps/web/src/lib/sync、RIME_REQUIRE_WASM=1。repair-vector と、L3 の前後で同じ入力の受理・拒否が同じで版の照合が unavailable の後だけに起きることの試験を含む）27 ファイル 103 件が成功。"
    },
    {
      "api_protocol": 2,
      "rules_id": "4e56aa2cf581e873b226bf07f856d0dd38718cffee72e006b6383cd8d3e5cdae",
      "series": 1,
      "decision": "compatible",
      "basis": "F9 R-a2 adds server-side repair controls. The reading rules keep the same acceptance set for published records, checkpoint bodies and permission-state transitions. The repair registry distinguishes incomplete pair activation and limits evidence to the pinned range. Verified by compatible_marks_and_repair_grant_vector, api-types sync-rules, and Web/WASM repair-vector and recovery-validation."
    },
    {
      "api_protocol": 2,
      "rules_id": "0df66fc858ab1f8a750151f7b8c36d8d50bdc4c5b591c5cc3e0dc78eb4163d7d",
      "series": 1,
      "decision": "compatible",
      "basis": "R-a1 の検証依存を、使用するモジュールへの直接 import に絞った。記録・checkpoint・fold・ヘッダ・署名の判定は同じ。同系列の受理を Rust と Web/WASM が共有する sync-repair-vector で確認する。"
    },
    {
      "api_protocol": 2,
      "rules_id": "5600dde537b30ed361b0f3f41398e91fa72bd311a22370e4a72936affd1a9677",
      "series": 1,
      "decision": "compatible",
      "basis": "F9 R-c1 adds explicit reader methods for published repairs. Ordinary readers, plaintext acceptance, and repair publication retain their validation. Both repair readers verify the historical signed vector.",
      "repair_reread": {
        "decision": "unchanged",
        "test": "crates/rime-wasm/tests/check-api.mjs"
      }
    },
    {
      "api_protocol": 2,
      "rules_id": "5435ce305599142af423bc00345c08bfff9790e3e3c1c00aa365f665252ad100",
      "series": 1,
      "decision": "compatible",
      "basis": "F9 R-c2: readLatest が復旧版の H+1 を受け入れる。X で止まった読み手は、自分で作った X の観測（observeRepair だけが作る）と R-c1 の followRepaired／openRepaired で公開済みの復旧を越える。受け入れの広がりは復旧版の H+1 の公開部分に限り、X の失敗の分類（復号、版・型、タグ、状態遷移、checkpoint の本文）の受理、通常の記録・checkpoint・fold・ヘッダの判定は変えない（通常の follow／open は今のまま復旧版を拒否する）。直し 1 で、読み手用の読むだけの口 TrustAnchor::repair_boundary（core／WASM の repairBoundary）を足した。自分のアンカーで follow と同じく検証した復旧版の H+1 からだけ署名済みの P・X・H を返し、再登録の案内の対象の判定だけに使う（受理と復旧の証拠は変えない）。確かめた受理のベクトル: rime-core の compatible_marks_and_repair_grant_vector（現在の規則で再生成）と rereads_fixed_historical_repair_vector、crates/rime-wasm の check-api（現在と過去の診断 ID の repair を両方の口で再読）、Web の repair-vector と repair-reread の結合試験。",
      "repair_reread": {
        "decision": "unchanged",
        "test": "apps/web/src/lib/account/repair-reread.integration.spec.ts"
      }
    },
    {
      "api_protocol": 2,
      "rules_id": "4890607aa07d05fbe698d4ce20b1542153a5802909343734a6d52f3e125910d6",
      "series": 1,
      "decision": "compatible",
      "basis": "F9 R-b 追補 5: readLatest が R-c で越えた公開済みの復旧の H+1 の位置と hash を、この端末が確かめた最新の復旧の ID として行（LocalLog.repair）に残し、スナップショット（PermissionSnapshot.repair）で設定の写しの照合に渡す。保存の欄を一つ足すだけで、記録・checkpoint・fold・ヘッダ・署名・復旧版の H+1 の受理と拒否は変えない（越える条件と越えた後の行は同じ）。確かめた受理のベクトル: rime-core の sync-repair-vector（現在の規則で再生成。変わったのは現在の規則の rules_id を持つ部分だけ）と repair の試験、api-types の sync-rules、Web の repair-vector と repair-reread の結合試験。直し 1: 4.7 の capsule（RecoveryCapsule.repair）でキットが越えた H+1 を渡し、受け手は認証済みの offer のアンカーと位置・hash が一致するときだけ行に残す。追記の送信の直前の読み直しで呼び手の行と別の復旧を確かめたら送らずに behind を返す。どちらも記録・checkpoint・fold・ヘッダ・署名・H+1 の受理は変えない（rules_id と vector は同じ）。",
      "repair_reread": {
        "decision": "unchanged",
        "test": "apps/web/src/lib/account/repair-reread.integration.spec.ts"
      }
    },
    {
      "api_protocol": 2,
      "rules_id": "dd80454fb4ae4b66eda87c31ed99b1fbc8aeaf34bfa68e8a3845d038838435ed",
      "series": 1,
      "decision": "compatible",
      "basis": "L149: 4.7 の受け手で、capsule に repair の欄が無いとき、認証済みのアンカーの位置の checkpoint を読むだけの口 TrustAnchor::repair_at_head（core／WASM の repairAtHead）で検証し、復旧版ならその H+1 を最新の復旧の ID として行に残す（Luca の判断で、拒まずに採る）。口は、ヘッダの hash・世代・公開者／recoverer の集合がアンカーと一致し、follow と同じ公開の検証（封・部品の root・署名・grant）を通ったときだけ復旧版かを返し、失敗は例外。core の check_public の前のアンカーの引数を Option にした（既存の呼び手は Some で同じ）。記録・checkpoint・fold・ヘッダ・署名・復旧版の H+1 の受理と拒否、follow／open／followRepaired／openRepaired は変えない（read.ts は fetchCheckpoint を export しただけ）。確かめた受理のベクトル: rime-core の sync-repair-vector（現在の規則で再生成。変わったのは現在の規則の rules_id を持つ部分だけ）と repair の試験、crates/rime-wasm の check-api（現在と過去の診断 ID の vector で repairAtHead を含めて再読）、api-types の sync-rules、Web の repair-vector と repair-reread の結合試験。",
      "repair_reread": {
        "decision": "unchanged",
        "test": "apps/web/src/lib/account/repair-reread.integration.spec.ts"
      }
    },
    {
      "api_protocol": 2,
      "rules_id": "20a4fc4aec0c5f3c7de472c0dc2a7157410873e379b0751943096a1f4073f216",
      "series": 1,
      "decision": "compatible",
      "basis": "L150: 通常の追加（QR・キットの画面）で入った端末の最初の行（log.ts の読取りの保存と membership.ts の世代の公開で、保存済みの行が無いとき）に、アンカーが公開済みの復旧の H+1 ならその H+1 を最新の復旧の ID として持たせる。L149 の読むだけの口 TrustAnchor::repair_at_head（WASM の repairAtHead）で、アンカーの位置の checkpoint を検証し、ID は WASM の返り値からだけ採る（read.ts の anchorRepair を recovery.ts から移し、firstReadLog を足した）。位置 0 のアンカーは取りに行かない。checkpoint を検証できなければ最初の行を作らない（保存しない）。サーバがアンカーの位置を記録と答えたときは、確かめずに復旧版でないとする（leader の判断。記録のヘッダをアンカーに結ぶ口が無い。4.7 の受け手は今のまま拒む）。core・WASM・境目の型は変えない（core は試験だけ）。記録・checkpoint・fold・ヘッダ・署名・復旧版の H+1 の受理と拒否、follow／open／followRepaired／openRepaired、4.7 の受け手の扱いは変えない。確かめた受理のベクトル: rime-core の sync-repair-vector（現在の規則で再生成。変わったのは現在の規則の rules_id を持つ部分だけ）と repair の試験、crates/rime-wasm の check-api、api-types の sync-rules、Web の repair-vector と repair-reread の結合試験。",
      "repair_reread": {
        "decision": "unchanged",
        "test": "apps/web/src/lib/account/repair-reread.integration.spec.ts"
      }
    },
    {
      "api_protocol": 2,
      "rules_id": "95bc1677f23becfbadfe7183c3c9fd9a5418de0dfb1447dee18523bd63b919de",
      "series": 1,
      "decision": "compatible",
      "basis": "I6 PR 4 は新規の API 2 の追記と epoch 公開に現行の印を付けて必須化する。過去の印なし・同系列の印付き履歴と公開済みの復旧の読取り、X の失敗の分類、平文・checkpoint の受理は同じ。受理は Rust と Web/WASM の sync-repair-vector および Web/WASM の公開済み復旧の再読で確認する。",
      "repair_reread_start": true,
      "repair_reread": {
        "decision": "unchanged",
        "test": "apps/web/src/lib/account/repair-reread.integration.spec.ts"
      }
    },
    {
      "api_protocol": 2,
      "rules_id": "9a6dbf794d5d146d0b570ea50af0f8921b4413985f7f403d8206f582c8636fe1",
      "series": 1,
      "decision": "compatible",
      "basis": "t468（C6 F-7 の F9）: 復旧の後に端末が新しい端末やキット（キットの画面・QR・復旧の後の新しいキット）へ封入するアンカーを、行が越えた H+1 のアンカーにする。保存の行（LocalLog）に任意の repairAnchor を足し、repair を置くところ（read.ts の R-c の越え・firstReadLog、repair-publish.ts の N の最初の行、membership.ts の 4.7 の受け手）で、アンカーの head から repair と一緒に置く（markRepair。head は常に repair と同じ）。スナップショット（PermissionSnapshot.repairAnchor）に写し、送り手の共通の口（account/offer-anchor.ts の offerAnchor）は、repair がペアリングのアンカーより後のときだけ repairAnchor を、そうでなければペアリングのアンカーを返す。repairAnchor の無い前の版の行は渡さずに止める。記録・checkpoint・fold・ヘッダ・署名・復旧版の H+1 の受理と拒否、follow／open／followRepaired／openRepaired、R-c の越える条件と越えた後の行の検証済みの状態は変えない（読み手が足すのは保存の欄だけ）。core・WASM・境目の型・サーバ・アンカーの形式は変えない。確かめた受理のベクトル: rime-core の sync-repair-vector（現在の規則で再生成。変わったのは現在の規則の rules_id を持つ部分だけ）と repair の試験、crates/rime-wasm の check-api、api-types の sync-rules、Web の repair-vector と repair-reread の結合試験。",
      "repair_reread": {
        "decision": "unchanged",
        "test": "apps/web/src/lib/account/repair-reread.integration.spec.ts"
      }
    },
    {
      "api_protocol": 2,
      "rules_id": "aae760f2009f8e86c753064f12745d5f45d74aa56e6ba0258132f7367d6bde39",
      "series": 1,
      "decision": "compatible",
      "basis": "t480（B1 の診断）: SW の止まった取引を診断の行で名指すため、取引の層に操作の名前（ラベル）を通す。db.ts の write が持つ既存の操作名を runTransaction（transaction.ts）の任意の引数 label として渡し、runTransaction は db.transaction を呼ぶ一回の同期の呼び出しを transaction-census.ts の labelled で包んで、取引の記録（census）にだけ名前を読ませる。取引の範囲・種類・durability・順序・エラーと abort の扱い・body の呼び出し・保存する値は変えない（名前の無い取引は名前なしと記録）。transaction-census.ts は他に何も読み込まず、検証の閉包に加わる。記録・checkpoint・fold・ヘッダ・署名・復旧版の H+1 の受理と拒否、follow／open／followRepaired／openRepaired、core・WASM・境目の型・サーバは変えない。確かめた受理のベクトル: rime-core の sync-repair-vector（現在の規則で再生成。変わったのは現在の規則の rules_id を持つ部分だけ）と repair の試験、crates/rime-wasm の check-api、api-types の sync-rules、Web の repair-vector と repair-reread の結合試験、取引の結果・エラー・abort・db.transaction への引数がラベルの有無で同じことの試験（transaction-label.spec.ts）。",
      "repair_reread": {
        "decision": "unchanged",
        "test": "apps/web/src/lib/account/repair-reread.integration.spec.ts"
      }
    },
    {
      "api_protocol": 2,
      "rules_id": "7eb8cc633ebbf25e44d4a24b0c1ef376e3ff82e94fce31c1b7508ba3c6df5e71",
      "series": 1,
      "decision": "compatible",
      "basis": "t501: 復号した NIP-46 の要求の読み取り（rime-core の nip46・nip44、WASM の parseNip46Request・responseBinding）だけを変えた。connect の第 1 引数を照合に使わず、ID を読める要求はすべて応答の束縛を作れるようにした。これまで有効だった要求の request_key と request_digest は同じ（固定ベクトル response_binding_uses_stable_keyed_jcs_tags）。同期の記録・checkpoint・fold・ヘッダ・署名・復旧版の H+1 の受理と拒否、follow／open／followRepaired／openRepaired、記録と checkpoint の形式・境目の型・サーバは変えない（この変更で新しく応答する要求も、既存の形の decision と job_history を書く）。確かめた受理のベクトル: rime-core の sync-repair-vector（現在の規則で再生成。変わったのは現在の規則の rules_id を持つ部分だけ）と repair の試験、crates/rime-wasm の check-api、api-types の sync-rules、Web の repair-vector と repair-reread の結合試験。",
      "repair_reread": {
        "decision": "unchanged",
        "test": "apps/web/src/lib/account/repair-reread.integration.spec.ts"
      }
    },
    {
      "api_protocol": 2,
      "rules_id": "a57cb7dc597e4f55774878c726811cc4c6c4b6abd7e71681e2a9b140abb79368",
      "series": 1,
      "decision": "compatible",
      "basis": "t504: packages/crypto-interop の試験だけの依存（NDK・welshman・applesauce と、welshman の @noble/hashes の override）を足し、pnpm-lock.yaml が変わった。製品と同期のコードは変えない。lockfile の importers から依存をたどり、apps/web・apps/kit・packages/api-types が解決する snapshot の集合が、変更の前（t501 の 538ab682）と後で同じ（230・216・202 件、増減なし）ことを確かめた。Cargo.lock は変わらない。記録・checkpoint・fold・ヘッダ・署名・復旧版の H+1 の受理と拒否、follow／open／followRepaired／openRepaired、記録と checkpoint の形式・境目の型・サーバは変えない。確かめた受理のベクトル: rime-core の sync-repair-vector（現在の規則で再生成。変わったのは現在の規則の rules_id を持つ部分だけ）と repair の試験、crates/rime-wasm の check-api、api-types の sync-rules、Web の repair-vector と repair-reread の結合試験。",
      "repair_reread": {
        "decision": "unchanged",
        "test": "apps/web/src/lib/account/repair-reread.integration.spec.ts"
      }
    },
    {
      "api_protocol": 2,
      "rules_id": "94103ad03b2af816c91a2d600f20684a4a89b4f6daed1b42fd2952c98837fff7",
      "series": 1,
      "decision": "compatible",
      "basis": "t507: 範囲と期限のある bunker URI の secret。平文の版 2 から、issue_secret に任意の permissionsV2 と expiresAt（両方そろうときだけ）を足し、記録 cancel_secret を足した。畳み込みは、範囲のある secret を最後の一つだけ持ち、消費を選んだ範囲の中の connect だけに許し、期限（発行の時刻から 600 秒まで）を過ぎた記録を見たら消す。平文の版 3 からのチェックポイントは、任意の欄 bunker に未使用の一つを持ち越す。この三つの形を読むのは、署名済みのヘッダの規則がこの項目以後のときだけにする。それより前の規則、または規則の無いヘッダの下では、範囲のある issue_secret は不正、cancel_secret は update_required で前と同じく止まり、チェックポイントの欄 bunker は前と同じく見ずに読む。よって、以前の規則の記録とチェックポイント（範囲の無い issue_secret を含む）の受理・拒否・畳み込みの結果は変わらず、公開済みの復旧の X は今も同じ位置で失敗する。書き手は API 2 の記録とチェックポイントに必ず現在の規則を付ける。この項目より前の規則の読み手は、新しい規則の ID のヘッダで止まり、その上で F9 の復旧を始めることも公開することもできない（まだ何も公開していないので移行は無い）。ヘッダ・署名・暗号・復旧版の H+1 の受理と拒否、follow／open／followRepaired／openRepaired、core・WASM・サーバは変えない。確かめた受理のベクトル: rime-core の sync-repair-vector（現在の規則で再生成。変わったのは現在の規則の rules_id を持つ部分だけ）と repair の試験、crates/rime-wasm の check-api、api-types の sync-rules、Web の repair-vector と repair-reread の結合試験、sync/bunker.spec.ts、sync/scoped-secret-rules.spec.ts。",
      "repair_reread": {
        "decision": "unchanged",
        "test": "apps/web/src/lib/account/repair-reread.integration.spec.ts"
      }
    },
    {
      "api_protocol": 2,
      "rules_id": "cf6069e50f12bdb2dec1383d9a70289942bf9047328bba3787e93c786999e59f",
      "series": 1,
      "decision": "compatible",
      "basis": "t508: アプリごとの DM の読み取りの許可。平文の版 2 から、permissionsV2 に任意の decryptAll（値は true だけ）を足し、revoke_scope の scope に { decryptAll: true } を足した。前者を持てるのは設定からの承認し直し（approve_session の reauthorize）と、版 3 からのチェックポイントのアプリの行・未確定の承認し直しだけ、後者を持てるのは restrict だけ。接続・確認の承認・ブロックの解除・bunker URI の範囲（issue_secret とチェックポイントの bunker）に書いたものは、どの規則の下でも不正な記録のまま。畳み込みは、承認し直しで置き換え、単独の加算では保ち、revoke_scope・revoke・ログアウト・block で外す。もう一つ、範囲を選んだ新しい接続（平文の版 2 の、effect が connect の decision）の確定の畳み込みを変えた。版 1 の接続の確定は前と同じ。接続の承認の後に単独の加算が先に確定していても、接続の範囲で前の許可をすべて置き換える。承認の後に狭める記録があれば、選んだ範囲と今の許可の両方にあるものだけを残す。この畳み込みは、確定の記録（または確定を畳み込んだチェックポイント）の署名済みのヘッダの規則が、この項目以後のときだけ使い、それより前の規則の確定は前と同じに畳み込む。この項目を読めるビルドはどれも新しい畳み込みを持ち、持たないビルドはこの項目の記録で止まるので、一つのログを二つのビルドが違う結果に読むことはない。これらの形を読むのは、署名済みのヘッダの規則がこの項目以後のときだけにする。それより前の規則、または規則の無いヘッダの下では、前と同じく不正な記録として同じ位置で失敗する。よって、以前の規則の記録とチェックポイントの受理・拒否・畳み込みの結果は変わらず、公開済みの復旧の X は今も同じ位置で失敗する。書き手は API 2 の記録とチェックポイントに必ず現在の規則を付ける。F9 の復旧で作り直す状態は、この許可も持ち越さない。ヘッダ・署名・暗号・復旧版の H+1 の受理と拒否、follow／open／followRepaired／openRepaired、core・WASM・サーバは変えない。確かめた受理のベクトル: rime-core の sync-repair-vector（現在の規則で再生成。変わったのは現在の規則の rules_id を持つ部分だけ）と repair の試験、crates/rime-wasm の check-api、api-types の sync-rules、Web の repair-vector と repair-reread の結合試験、sync/scoped-secret-rules.spec.ts。",
      "repair_reread": {
        "decision": "unchanged",
        "test": "apps/web/src/lib/account/repair-reread.integration.spec.ts"
      }
    },
    {
      "api_protocol": 2,
      "rules_id": "28ba21a0ea8cb10463391d3d22f1767bc3872341f394c45709fa374a040b97f7",
      "series": 1,
      "decision": "compatible",
      "basis": "t544: ブラウザが取引を捨てたときの、端末の保存の続け方だけを変えた。ブラウザが自分から abort した取引（tx.error が無い、または UnknownError。こちらの判断での中止と容量不足は含まない）の後は、transaction.ts がその abort のイベントの中で接続を閉じ、新しい接続で、読み取り・照合・書き込みの一まとまり（body）を最初からやり直す。回数は 7 回までで、同じ接続の別の処理の signal で止められた分は数えない。signal が、まだ返事のない取引（読み取りも）を止めたときも、ブラウザがもう捨てていたかもしれないので、同じように接続を閉じ、呼び出し側にはすぐ signal の理由で終わりを伝える。abort() が通った取引は何も保存していない。abort() が投げた取引は、今までどおり自分のイベントで終わる。その接続で開いていた他の取引は、先に止めてから接続を閉じ、同じようにやり直す。こちらが止めた取引と signal による中止はやり直さず、始める前に終わった signal では取引を始めず、持ち主が閉じた接続は開き直さない。connection-state.ts に、その接続だけを替える replace を足した。db.ts は、登録の所有の取得（registration-claim として分けた）と、繰り返すと数が進む操作（SAS の開始と診断の件数）だけを一度きりにする。current-device.ts に、結果の分からない失効の書き込みが保存されていたかを、同じ鍵・紐付け・アカウントで版が一つだけ進んだことで見分ける revokedSince を足した（読むだけ）。permission-store.ts の比べて置く書き込みは、やり直しの中で、自分が置いた同じ値を見つけたときだけ成功とする。最初の回と、違う値が立っているときの拒否は前と同じ。transaction-census.ts は、返事の来ない取引を待つのをやめる口を足した。取引の範囲・種類・durability・照合の条件・保存する値は変えない。記録・checkpoint・fold・ヘッダ・署名・復旧版の H+1 の受理と拒否、follow／open／followRepaired／openRepaired、記録と checkpoint の形式・境目の型・core・WASM・サーバは変えない。確かめた受理のベクトル: rime-core の sync-repair-vector（現在の規則で再生成。変わったのは現在の規則の rules_id を持つ部分だけ）と repair の試験、crates/rime-wasm の check-api、api-types の sync-rules、Web の repair-vector と repair-reread の結合試験、storage/browser-abort.spec.ts と storage/stall.spec.ts。",
      "repair_reread": {
        "decision": "unchanged",
        "test": "apps/web/src/lib/account/repair-reread.integration.spec.ts"
      }
    },
    {
      "api_protocol": 2,
      "rules_id": "e3bd744416b30e441afb90e5c708ebd7481ae748794c806a5ce87b9a7f664c5c",
      "series": 1,
      "decision": "compatible",
      "basis": "t555: SW のジョブのログ（jobWriter を持つ、API 2 のログ）が、サーバの head の照合と重なる読み直しをやめた。変えたのは log.ts と types.ts の、追記の前後の手順だけ。(1) appendRow は、このログでは送る直前の読み直しをせず、判断した行の後へそのまま送る。ただし、この端末に保存した行の head が判断した行と違えば、送らずに behind を返す。先に別の記録が入っていれば、サーバが今までどおり behind・tag_taken・rotation_required で断る。(2) appended の後にログを読み直し、その位置の記録が送った記録そのものだと確かめることは変えず、確かめたログをスナップショットとして返す（AppendResult の snapshot。書けない版のときは付けない）。(3) rotation_required のときは読み直し、ログが進んでいれば behind を返す。送る直前の読み直しで別の復旧を確かめて behind を返していた分は、(1) とこれに含まれる。(4) スナップショットの head が、この端末に保存した行の head と同じかを、通信せずに答える holds を足した。ページのログとジョブを持たない処理の追記は変えない。記録・checkpoint・fold・ヘッダ・署名・復旧版の H+1 の受理と拒否、follow／open／followRepaired／openRepaired、記録と checkpoint の形式・境目の型・core・WASM・サーバは変えない。確かめた受理のベクトル: rime-core の sync-repair-vector（現在の規則で再生成。変わったのは現在の規則の rules_id を持つ部分だけ）と repair の試験、crates/rime-wasm の check-api、api-types の sync-rules、Web の repair-vector と repair-reread の結合試験、crypto-interop の c2-shared-e2e の t555・t546・t540・t520（実サーバ）。",
      "repair_reread": {
        "decision": "unchanged",
        "test": "apps/web/src/lib/account/repair-reread.integration.spec.ts"
      }
    },
    {
      "api_protocol": 2,
      "rules_id": "c7fdcaa35e8d596e80af1e1b059f359799e4e43e6952ba48ea1995d627da357b",
      "series": 1,
      "decision": "compatible",
      "basis": "t570: push の PushMessage::Job に、省略できる項目 lane（32 バイト）を一つ足した。端末が、つながっているアプリ同士で要求を順番に処理するために使う（つながっているアプリの公開鍵。つながっていない送り手はすべて同じ 0 の並び）。変えたのは crates/rime-api/src/push.rs と packages/api-types/src/push.ts のこの型だけで、どちらも同期の記録を検証しない。lane の無い push も、読めない lane の push も、今までどおり処理する。記録・checkpoint・fold・ヘッダ・署名・復旧版の H+1 の受理と拒否、follow／open／followRepaired／openRepaired、記録と checkpoint の形式・境目の型・core・WASM は変えない。確かめた受理のベクトル: rime-core の sync-repair-vector（現在の規則で再生成。変わったのは現在の規則の rules_id を持つ部分だけ）と repair の試験、crates/rime-wasm の check-api、api-types の sync-rules、Web の repair-vector と repair-reread の結合試験。",
      "repair_reread": {
        "decision": "unchanged",
        "test": "apps/web/src/lib/account/repair-reread.integration.spec.ts"
      }
    }
  ]
}
`;
