// oxlint-disable eslint/max-lines -- 記録した基準の値の表（操作と止まる位置ごと）
/**
 * 退行なしの基準の値（docs/ui-s6-plan.md 4.6・5.2.1 の 2・5）。`/clients` の画面の側の、操作と止まる位置ごとの main の値。
 * `clients-regression.spec.ts` が、各順の観測をこの値と照らす（処理は作り物 `routes/ui-harness/harness-clients.ts`）。
 *
 * UI-S6a で記録した（S6a の製品の動作は main と同じなので、main の値）。S6b 以降は、各項目でこの値以下であること。
 * S6 で良くなる順だけ値を書き換え、その項目に「S6 で減る」と S6a の値をコメントで残す。増える項目は退行で、受け入れない。
 * 通知の置き場所が変わる S6b では、texts の順だけが変わり得る（文そのものは変えない。docs/ui-s6-plan.md 1.4）。
 *
 * 項目: calls（その順で増えた作り物の関数の呼び出し）・sent（その順と引数の要約）・texts（その後の `main` の
 * role=status・role=alert の文）・logoutIds（切断の作り物の ID。保存した切断を続けたら同じ）・cards（画面で見える
 * 行の状態の札と、接続中のカードの許可の要約）・extra（順に固有の観測）。世代・許可の最終の値は、本物の流れの基準（`client-regression-baseline.ts`）
 * が持つ（作り物の内部の状態は基準にしない）。
 */
export interface PageObserved {
  calls: Record<string, number>;
  sent: string[];
  texts: string[];
  logoutIds?: string[];
  /** 画面で見える行の状態（カードの短い鍵と状態の札。終了した接続は「（終了）」）。 */
  cards?: string[];
  extra?: Record<string, unknown>;
}

export const PAGE_BASELINE: Readonly<Record<string, PageObserved>> = {
  "M1 shared open": {
    calls: {},
    sent: [],
    texts: [],
    cards: [
      "C a1a1a1a1…a1a1a1 接続中 · ノート（投稿）、旧版の範囲 kind 40000-50000",
      "C b2b2b2b2…b2b2b2 ブロック中",
    ],
  },
  "M1 shared kind on": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      setSignKind: 1,
    },
    sent: ["setSignKind a1a1a1a1 6 on", "savedNarrowings", "resumeApprovals", "listClients"],
    texts: ["「リポスト」を確認なしで署名するようにしました。"],
  },
  "M1 shared kind off": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      setSignKind: 1,
    },
    sent: ["setSignKind a1a1a1a1 1 off", "savedNarrowings", "resumeApprovals", "listClients"],
    texts: ["「ノート（投稿）」を、署名のたびに確認するようにしました。"],
  },
  "M1 shared revoke scope": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      revokeScope: 1,
    },
    sent: [
      "revokeScope a1a1a1a1 nip44_encrypt",
      "savedNarrowings",
      "resumeApprovals",
      "listClients",
    ],
    texts: [
      "「暗号化（NIP-44）・相手 12121212…121212」の許可を取り消しました。次に頼まれたときに、また確認します。",
    ],
  },
  "M1 shared revoke range": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      revokeRange: 1,
    },
    sent: ["revokeRange a1a1a1a1 40000-50000", "savedNarrowings", "resumeApprovals", "listClients"],
    texts: [
      "旧版の範囲 kind 40000-50000 を取り消しました。",
      "許可を取り消し、残す許可を承認し直しました。",
    ],
  },
  "M1 shared revoke all": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      restrictClient: 1,
    },
    sent: [
      "restrictClient a1a1a1a1 revoke gen 1",
      "savedNarrowings",
      "resumeApprovals",
      "listClients",
    ],
    texts: ["権限を取り消しました。"],
  },
  "M1 shared block": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      restrictClient: 1,
    },
    sent: [
      "restrictClient a1a1a1a1 block gen 1",
      "savedNarrowings",
      "resumeApprovals",
      "listClients",
    ],
    texts: ["ブロックしました。"],
    cards: ["C a1a1a1a1…a1a1a1 ブロック中", "C b2b2b2b2…b2b2b2 ブロック中"],
  },
  "M1 shared unblock": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      unblockClient: 1,
    },
    sent: ["unblockClient b2b2b2b2", "savedNarrowings", "resumeApprovals", "listClients"],
    texts: ["ブロックを解除しました。"],
    cards: ["C a1a1a1a1…a1a1a1 ブロック中", "C b2b2b2b2…b2b2b2 接続中 · なし（署名のたびに確認）"],
  },
  "M1 shared logout": {
    calls: {
      listClients: 1,
      logoutClient: 1,
    },
    sent: ["logoutClient b2b2b2b2 gen 3", "listClients"],
    texts: ["ログアウトしました。"],
    logoutIds: ["logout-1"],
    cards: ["C a1a1a1a1…a1a1a1 ブロック中", "C b2b2b2b2…b2b2b2 ログアウト済み（終了）"],
  },
  "M1 legacy widen": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      saveGrant: 1,
    },
    sent: ["saveGrant a1a1a1a1", "savedNarrowings", "resumeApprovals", "listClients"],
    texts: ["権限を設定し直しました。"],
    cards: [
      "C a1a1a1a1…a1a1a1 接続中 · 公開鍵を教える、イベントに署名する（kind 1-20）",
      "C b2b2b2b2…b2b2b2 ブロック中",
    ],
  },
  "M1 legacy narrow": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      saveGrant: 1,
    },
    sent: ["saveGrant a1a1a1a1", "savedNarrowings", "resumeApprovals", "listClients"],
    texts: [
      "権限を設定し直しました。",
      "許可を取り消し、残す許可を承認し直しました。取り消しの前に許可した処理が、すぐ後に終わることがあります。",
    ],
    cards: [
      "C a1a1a1a1…a1a1a1 接続中 · 公開鍵を教える、イベントに署名する（kind 1-5）",
      "C b2b2b2b2…b2b2b2 ブロック中",
    ],
  },
  "M1 legacy revoke all": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      restrictClient: 1,
    },
    sent: [
      "restrictClient a1a1a1a1 revoke gen 1",
      "savedNarrowings",
      "resumeApprovals",
      "listClients",
    ],
    texts: ["権限を取り消しました。取り消しの前に許可した処理が、すぐ後に終わることがあります。"],
  },
  "M1 legacy block": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      restrictClient: 1,
    },
    sent: [
      "restrictClient a1a1a1a1 block gen 1",
      "savedNarrowings",
      "resumeApprovals",
      "listClients",
    ],
    texts: ["ブロックしました。取り消しの前に許可した処理が、すぐ後に終わることがあります。"],
    cards: ["C a1a1a1a1…a1a1a1 ブロック中", "C b2b2b2b2…b2b2b2 ブロック中"],
  },
  "M2 block pressed twice while sending": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      restrictClient: 1,
    },
    sent: [
      "restrictClient a1a1a1a1 block gen 1",
      "savedNarrowings",
      "resumeApprovals",
      "listClients",
    ],
    texts: ["ブロックしました。"],
  },
  "M2 unblock pressed twice while sending": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      unblockClient: 1,
    },
    sent: ["unblockClient b2b2b2b2", "savedNarrowings", "resumeApprovals", "listClients"],
    texts: ["ブロックを解除しました。"],
  },
  "M2 logout pressed twice while sending": {
    calls: {
      listClients: 1,
      logoutClient: 1,
    },
    sent: ["logoutClient b2b2b2b2 gen 3", "listClients"],
    texts: ["ログアウトしました。"],
    logoutIds: ["logout-1"],
  },
  "M2 retry logout pressed twice while sending": {
    calls: {
      listClients: 1,
      logoutClient: 1,
    },
    sent: ["logoutClient c3c3c3c3 gen 1", "listClients"],
    texts: ["ログアウトしました。"],
    logoutIds: ["logout-0"],
    cards: [
      "C a1a1a1a1…a1a1a1 接続中 · ノート（投稿）、旧版の範囲 kind 40000-50000",
      "C b2b2b2b2…b2b2b2 ブロック中",
      "C c3c3c3c3…c3c3c3 ログアウト済み（終了）",
    ],
  },
  "M3 block held, away and back, block again": {
    calls: {
      savedNarrowings: 3,
      resumeApprovals: 3,
      resumeLogouts: 1,
      listClients: 3,
      restrictClient: 2,
    },
    sent: [
      "restrictClient a1a1a1a1 block gen 1",
      "savedNarrowings",
      "resumeApprovals",
      "resumeLogouts",
      "listClients",
      "restrictClient a1a1a1a1 block gen 1",
      "savedNarrowings",
      "resumeApprovals",
      "savedNarrowings",
      "resumeApprovals",
      "listClients",
      "listClients",
    ],
    texts: ["ブロックしました。"],
    cards: ["C a1a1a1a1…a1a1a1 ブロック中", "C b2b2b2b2…b2b2b2 ブロック中"],
  },
  "M3 logout held, away and back, the new page waits for it": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      resumeLogouts: 1,
      listClients: 2,
      logoutClient: 1,
    },
    sent: [
      "logoutClient a1a1a1a1 gen 1",
      "savedNarrowings",
      "resumeApprovals",
      "resumeLogouts logout-1",
      "listClients",
      "listClients",
    ],
    texts: ["中断していたログアウトを完了しました。"],
    logoutIds: ["logout-1"],
    cards: ["C b2b2b2b2…b2b2b2 ブロック中", "C a1a1a1a1…a1a1a1 ログアウト済み（終了）"],
    extra: {
      whileWaiting: {
        texts: ["読み込んでいます…"],
        refresh: true,
        cards: [],
      },
    },
  },
  "M5 block, reload before the reply, block again": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      restrictClient: 1,
    },
    sent: [
      "restrictClient a1a1a1a1 block gen 1",
      "savedNarrowings",
      "resumeApprovals",
      "listClients",
    ],
    texts: ["ブロックしました。"],
    cards: ["C a1a1a1a1…a1a1a1 ブロック中", "C b2b2b2b2…b2b2b2 ブロック中"],
    extra: {
      firstDocument: {
        restrictClient: 1,
      },
      secondDocumentOpen: {
        savedNarrowings: 1,
        resumeApprovals: 1,
        resumeLogouts: 1,
        listClients: 1,
      },
    },
  },
  "M6 block ends unavailable": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      restrictClient: 1,
    },
    sent: [
      "restrictClient a1a1a1a1 block gen 1",
      "savedNarrowings",
      "resumeApprovals",
      "listClients",
    ],
    texts: ["サーバーに接続できません。接続を確認して、もう一度試してください。"],
    cards: [
      "C a1a1a1a1…a1a1a1 接続中 · ノート（投稿）、旧版の範囲 kind 40000-50000",
      "C b2b2b2b2…b2b2b2 ブロック中",
    ],
  },
  "M6 refresh the list": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      resumeLogouts: 1,
      listClients: 1,
    },
    sent: ["savedNarrowings", "resumeApprovals", "resumeLogouts", "listClients"],
    texts: [],
  },
  "M6 block again": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      restrictClient: 1,
    },
    sent: [
      "restrictClient a1a1a1a1 block gen 1",
      "savedNarrowings",
      "resumeApprovals",
      "listClients",
    ],
    texts: ["ブロックしました。"],
    cards: ["C a1a1a1a1…a1a1a1 ブロック中", "C b2b2b2b2…b2b2b2 ブロック中"],
  },
  "M7 revoke range paused (unsaved)": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      revokeRange: 1,
      continueApproval: 1,
      reapprovalOutcome: 1,
    },
    sent: [
      "revokeRange a1a1a1a1 40000-50000",
      "savedNarrowings",
      "resumeApprovals",
      "continueApproval op-1",
      "reapprovalOutcome op-1",
      "listClients",
    ],
    texts: [
      "取り消しは確定しました。",
      "残す許可の承認し直しは、まだ確定していません（サーバーに接続できません。接続を確認して、もう一度試してください。）。",
      "この端末に保存できなかったため、ページを閉じると続けられません。",
    ],
    cards: ["C a1a1a1a1…a1a1a1 接続中 · なし（署名のたびに確認）", "C b2b2b2b2…b2b2b2 ブロック中"],
  },
  "M7 back to the foreground while paused": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      resumeLogouts: 1,
      listClients: 1,
      continueApproval: 1,
      reapprovalOutcome: 1,
    },
    sent: [
      "savedNarrowings",
      "resumeApprovals",
      "continueApproval op-1",
      "reapprovalOutcome op-1",
      "resumeLogouts",
      "listClients",
    ],
    texts: [
      "取り消しは確定しました。",
      "残す許可の承認し直しは、まだ確定していません（サーバーに接続できません。接続を確認して、もう一度試してください。）。",
      "この端末に保存できなかったため、ページを閉じると続けられません。",
    ],
  },
  "M7 sync message while paused": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      resumeLogouts: 1,
      listClients: 1,
      continueApproval: 1,
      reapprovalOutcome: 1,
    },
    sent: [
      "savedNarrowings",
      "resumeApprovals",
      "continueApproval op-1",
      "reapprovalOutcome op-1",
      "resumeLogouts",
      "listClients",
    ],
    texts: [
      "取り消しは確定しました。",
      "残す許可の承認し直しは、まだ確定していません（サーバーに接続できません。接続を確認して、もう一度試してください。）。",
      "この端末に保存できなかったため、ページを閉じると続けられません。",
    ],
  },
  "M7 continue the re-approval": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      continueApproval: 1,
    },
    sent: ["savedNarrowings", "resumeApprovals", "continueApproval op-1", "listClients"],
    texts: ["許可を取り消し、残す許可を承認し直しました。"],
    cards: ["C a1a1a1a1…a1a1a1 接続中 · ノート（投稿）", "C b2b2b2b2…b2b2b2 ブロック中"],
  },
  "M7 kind on unconfirmed (saved)": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      reapprovalOutcome: 1,
      setSignKind: 1,
    },
    sent: [
      "setSignKind a1a1a1a1 6 on",
      "savedNarrowings",
      "resumeApprovals",
      "reapprovalOutcome op-2",
      "listClients",
    ],
    texts: [
      "a1a1a1a1…a1a1a1 この操作は、まだ確定していません（サーバーに接続できません。接続を確認して、もう一度試してください。）。この端末に保存したので、ページを閉じても「一覧を更新する」で続けられます。",
    ],
  },
  "M7 continue the single operation": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      reapprovalOutcome: 1,
    },
    sent: ["savedNarrowings", "resumeApprovals", "reapprovalOutcome op-2", "listClients"],
    texts: ["a1a1a1a1…a1a1a1 この操作は確定しました。"],
  },
  "M7 kind on cancelling (unsaved)": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      continueApproval: 1,
      reapprovalOutcome: 1,
      setSignKind: 1,
    },
    sent: [
      "setSignKind a1a1a1a1 6 on",
      "savedNarrowings",
      "resumeApprovals",
      "continueApproval op-3",
      "reapprovalOutcome op-3",
      "listClients",
    ],
    texts: [
      "a1a1a1a1…a1a1a1 この開始の要求は受け付けられませんでした。取り消しが確定したか、まだ確認できていません。この端末に保存できなかったため、ページを閉じると続けられません。",
    ],
  },
  "M7 continue the cancel": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      continueApproval: 1,
      reapprovalOutcome: 1,
    },
    sent: [
      "savedNarrowings",
      "resumeApprovals",
      "continueApproval op-3",
      "reapprovalOutcome op-3",
      "listClients",
    ],
    texts: ["a1a1a1a1…a1a1a1 この操作は止まりました（この操作で許可は付与されません）。"],
  },
  "M9 retry the saved logout of the ending row": {
    calls: {
      listClients: 1,
      logoutClient: 1,
    },
    sent: ["logoutClient c3c3c3c3 gen 1", "listClients"],
    texts: ["ログアウトしました。"],
    logoutIds: ["logout-0"],
    cards: [
      "C a1a1a1a1…a1a1a1 接続中 · ノート（投稿）、旧版の範囲 kind 40000-50000",
      "C b2b2b2b2…b2b2b2 ブロック中",
      "C c3c3c3c3…c3c3c3 ログアウト済み（終了）",
    ],
  },
  "M9 logout ends unavailable": {
    calls: {
      listClients: 1,
      logoutClient: 1,
    },
    sent: ["logoutClient a1a1a1a1 gen 1", "listClients"],
    texts: [
      "ログアウトを完了できませんでした。サーバーに接続できません。接続を確認して、もう一度試してください。",
    ],
    logoutIds: ["logout-1"],
    cards: [
      "C a1a1a1a1…a1a1a1 ログアウト中",
      "C b2b2b2b2…b2b2b2 ブロック中",
      "C c3c3c3c3…c3c3c3 ログアウト済み（終了）",
    ],
  },
  "M9 retry with the saved copy (same ID)": {
    calls: {
      listClients: 1,
      logoutClient: 1,
    },
    sent: ["logoutClient a1a1a1a1 gen 1", "listClients"],
    texts: [
      "ログアウトを完了できませんでした。サーバーに接続できません。接続を確認して、もう一度試してください。",
    ],
    logoutIds: ["logout-1"],
    cards: [
      "C a1a1a1a1…a1a1a1 ログアウト中",
      "C b2b2b2b2…b2b2b2 ブロック中",
      "C c3c3c3c3…c3c3c3 ログアウト済み（終了）",
    ],
  },
  "M9 retry after the saved copy is gone (new ID)": {
    calls: {
      listClients: 1,
      logoutClient: 1,
    },
    sent: ["logoutClient a1a1a1a1 gen 1", "listClients"],
    texts: ["ログアウトしました。"],
    logoutIds: ["logout-2"],
    cards: [
      "C b2b2b2b2…b2b2b2 ブロック中",
      "C a1a1a1a1…a1a1a1 ログアウト済み（終了）",
      "C c3c3c3c3…c3c3c3 ログアウト済み（終了）",
    ],
  },
  "M9 logout stopped": {
    calls: {
      listClients: 1,
      logoutClient: 1,
    },
    sent: ["logoutClient a1a1a1a1 gen 1", "listClients"],
    texts: [
      "ログアウトを完了できませんでした。この操作は許されていません。端末が失効しているか、権限がありません。 一覧から再試行できます。接続アプリ側に切断操作があれば、そちらからも切断できます。",
    ],
    logoutIds: ["logout-1"],
    cards: [
      "C a1a1a1a1…a1a1a1 接続中 · ノート（投稿）、旧版の範囲 kind 40000-50000",
      "C b2b2b2b2…b2b2b2 ブロック中",
    ],
  },
  "M9 retry after a stop": {
    calls: {
      listClients: 1,
      logoutClient: 1,
    },
    sent: ["logoutClient a1a1a1a1 gen 1", "listClients"],
    texts: ["ログアウトしました。"],
    logoutIds: ["logout-2"],
    cards: ["C b2b2b2b2…b2b2b2 ブロック中", "C a1a1a1a1…a1a1a1 ログアウト済み（終了）"],
  },
  "M12 refresh fails": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      resumeLogouts: 1,
      listClients: 1,
    },
    sent: ["savedNarrowings", "resumeApprovals", "resumeLogouts", "listClients"],
    texts: ["サーバーに接続できません。接続を確認して、もう一度試してください。"],
  },
  "M12 block after the failure": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      restrictClient: 1,
    },
    sent: [
      "restrictClient a1a1a1a1 block gen 1",
      "savedNarrowings",
      "resumeApprovals",
      "listClients",
    ],
    texts: ["ブロックしました。"],
    cards: ["C a1a1a1a1…a1a1a1 ブロック中", "C b2b2b2b2…b2b2b2 ブロック中"],
  },
  "M13 refresh with unreadable storage": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      resumeLogouts: 1,
      listClients: 1,
    },
    sent: ["savedNarrowings", "resumeApprovals", "resumeLogouts", "listClients"],
    texts: [
      "この端末の保存を読めないため、中断していた承認を確かめられません。取り消しの途中の操作だけを続けます。",
    ],
  },
  "M13 revoke all with unreadable storage": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      listClients: 1,
      restrictClient: 1,
    },
    sent: [
      "restrictClient a1a1a1a1 revoke gen 1",
      "savedNarrowings",
      "resumeApprovals",
      "listClients",
    ],
    texts: [
      "この端末の保存を読めないため、中断していた承認を確かめられません。取り消しの途中の操作だけを続けます。",
      "権限を取り消しました。",
    ],
  },
  "M7/M9 boot resumes saved operations, held then confirmed": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      resumeLogouts: 1,
      listClients: 1,
    },
    sent: ["savedNarrowings", "resumeApprovals op-1,op-2", "resumeLogouts logout-0", "listClients"],
    texts: [
      "中断していたログアウトを完了しました。",
      "許可を取り消し、残す許可を承認し直しました。",
    ],
    cards: [
      "C a1a1a1a1…a1a1a1 接続中 · ノート（投稿）",
      "C b2b2b2b2…b2b2b2 接続中 · ノート（投稿）",
      "C c3c3c3c3…c3c3c3 ログアウト済み（終了）",
    ],
    extra: {
      whileHeld: {
        texts: [
          "a1a1a1a1…a1a1a1 取り消しは確定しました。",
          "残す許可の承認し直しは、まだ確定していません。",
          "読み込んでいます…",
        ],
        log: {
          calls: {
            savedNarrowings: 1,
            resumeApprovals: 1,
          },
          sent: ["savedNarrowings", "resumeApprovals op-1,op-2"],
          logoutIds: [],
        },
      },
    },
  },
  "M7/M9 boot resume stays unsettled": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      reapprovalOutcome: 2,
      resumeLogouts: 1,
      listClients: 1,
    },
    sent: [
      "savedNarrowings",
      "resumeApprovals op-1,op-2",
      "reapprovalOutcome op-1",
      "reapprovalOutcome op-2",
      "resumeLogouts logout-0",
      "listClients",
    ],
    texts: [
      "ログアウトを完了できませんでした。サーバーに接続できません。接続を確認して、もう一度試してください。",
      "b2b2b2b2…b2b2b2 この操作は、まだ確定していません（サーバーに接続できません。接続を確認して、もう一度試してください。）。この端末に保存したので、ページを閉じても「一覧を更新する」で続けられます。",
      "取り消しは確定しました。",
      "残す許可の承認し直しは、まだ確定していません（サーバーに接続できません。接続を確認して、もう一度試してください。）。",
    ],
    cards: [
      "C a1a1a1a1…a1a1a1 接続中 · なし（署名のたびに確認）",
      "C b2b2b2b2…b2b2b2 ブロック中",
      "C c3c3c3c3…c3c3c3 ログアウト中",
    ],
  },
  "M7/M9 foreground resumes the same operations, still unsettled": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      reapprovalOutcome: 2,
      resumeLogouts: 1,
      listClients: 1,
    },
    sent: [
      "savedNarrowings",
      "resumeApprovals op-1,op-2",
      "reapprovalOutcome op-1",
      "reapprovalOutcome op-2",
      "resumeLogouts logout-0",
      "listClients",
    ],
    texts: [
      "ログアウトを完了できませんでした。サーバーに接続できません。接続を確認して、もう一度試してください。",
      "b2b2b2b2…b2b2b2 この操作は、まだ確定していません（サーバーに接続できません。接続を確認して、もう一度試してください。）。この端末に保存したので、ページを閉じても「一覧を更新する」で続けられます。",
      "取り消しは確定しました。",
      "残す許可の承認し直しは、まだ確定していません（サーバーに接続できません。接続を確認して、もう一度試してください。）。",
    ],
    cards: [
      "C a1a1a1a1…a1a1a1 接続中 · なし（署名のたびに確認）",
      "C b2b2b2b2…b2b2b2 ブロック中",
      "C c3c3c3c3…c3c3c3 ログアウト中",
    ],
  },
  "M7/M9 sync resumes the same operations and confirms them": {
    calls: {
      savedNarrowings: 1,
      resumeApprovals: 1,
      resumeLogouts: 1,
      listClients: 1,
    },
    sent: ["savedNarrowings", "resumeApprovals op-1,op-2", "resumeLogouts logout-0", "listClients"],
    texts: [
      "b2b2b2b2…b2b2b2 この操作は確定しました。",
      "中断していたログアウトを完了しました。",
      "許可を取り消し、残す許可を承認し直しました。",
    ],
    cards: [
      "C a1a1a1a1…a1a1a1 接続中 · ノート（投稿）",
      "C b2b2b2b2…b2b2b2 接続中 · ノート（投稿）",
      "C c3c3c3c3…c3c3c3 ログアウト済み（終了）",
    ],
  },
};

/** S6a の値（必ずある）。 */
function base(key: string): PageObserved {
  const value = PAGE_BASELINE[key];
  if (value === undefined) throw new Error(`no baseline: ${key}`);
  return value;
}

/**
 * UI-S6b の意図した差（docs/ui-s6-plan.md 4.6・5.2.1 の 2）。S6a の値（`PAGE_BASELINE`）はそのまま残し、ここに理由と
 * S6b の値を書く。どの差も、送信・呼び出しを増やさない（`clients-regression.spec.ts` の最後の試験が確かめる）。
 * - 置き場所の差（1.4）: カードの中の通知は、シートを閉じている間は一覧の上へ（短い鍵つきの、今の行が無いときの
 *   形）。文そのものは変えない。`texts` の順と前置きだけが変わる。
 * - S6 で減る（2.3 の 1・2）: M3・M5。
 */
export const PAGE_S6B: Readonly<Record<string, { reason: string; value: PageObserved }>> = {
  "M3 block held, away and back, block again": {
    reason:
      "S6 で減る（2.3 の 1、4.4 の 13）: 戻ったページの同じ対象のブロックは、同じ文書の表に前の (C) が走っているので送らず一行。restrictClient 2 → 1。前の部品の finally の再開と読み直しは今のまま走るが、新しい部品は読み直さないので、行の札は戻った時点の一覧のまま（一覧を更新すると、前の操作の結果が出る。4.4 の 13・15 の続きは別の項目で確かめる）",
    value: {
      calls: {
        listClients: 2,
        restrictClient: 1,
        resumeApprovals: 2,
        resumeLogouts: 1,
        savedNarrowings: 2,
      },
      sent: [
        "restrictClient a1a1a1a1 block gen 1",
        "savedNarrowings",
        "resumeApprovals",
        "resumeLogouts",
        "listClients",
        "savedNarrowings",
        "resumeApprovals",
        "listClients",
      ],
      texts: ["このアプリへの前の操作を、この画面でまだ送っています。終わるまで待ってください。"],
      cards: [
        "C a1a1a1a1…a1a1a1 接続中 · ノート（投稿）、旧版の範囲 kind 40000-50000",
        "C b2b2b2b2…b2b2b2 ブロック中",
      ],
    },
  },
  "M5 block, reload before the reply, block again": {
    reason:
      "S6 で減る（2.3 の 2、4.4 の 25）: 前の文書の追記の H が印に残り、応答が無いので、開き直した文書は同じ対象に新しい ID を送らず「前の操作の結果をまだ確かめられていません。」。restrictClient 1 → 0（二つの文書の合計 2 → 1）。「確かめる」の後は main と同じ（sheet-clients-guard.spec.ts）",
    value: {
      ...base("M5 block, reload before the reply, block again"),
      calls: {},
      sent: [],
      texts: ["前の操作の結果をまだ確かめられていません。"],
      cards: [
        "C a1a1a1a1…a1a1a1 接続中 · ノート（投稿）、旧版の範囲 kind 40000-50000",
        "C b2b2b2b2…b2b2b2 ブロック中",
      ],
    },
  },
  "M7/M9 boot resumes saved operations, held then confirmed": {
    reason:
      "置き場所の差（1.4）: 行のある 2 段の縮小の通知は、カードの中から一覧の上（短い鍵つき）へ。文は同じで、順と前置きだけが変わる",
    value: {
      ...base("M7/M9 boot resumes saved operations, held then confirmed"),
      texts: [
        "a1a1a1a1…a1a1a1 許可を取り消し、残す許可を承認し直しました。",
        "中断していたログアウトを完了しました。",
      ],
    },
  },
  "M7/M9 boot resume stays unsettled": {
    reason:
      "置き場所の差（1.4）: 行のある 2 段の縮小の通知は、カードの中から一覧の上（短い鍵つき）へ。文は同じで、順と前置きだけが変わる",
    value: {
      ...base("M7/M9 boot resume stays unsettled"),
      texts: [
        "ログアウトを完了できませんでした。サーバーに接続できません。接続を確認して、もう一度試してください。",
        "a1a1a1a1…a1a1a1 取り消しは確定しました。",
        "残す許可の承認し直しは、まだ確定していません（サーバーに接続できません。接続を確認して、もう一度試してください。）。",
        "b2b2b2b2…b2b2b2 この操作は、まだ確定していません（サーバーに接続できません。接続を確認して、もう一度試してください。）。この端末に保存したので、ページを閉じても「一覧を更新する」で続けられます。",
      ],
    },
  },
  "M7/M9 foreground resumes the same operations, still unsettled": {
    reason:
      "置き場所の差（1.4）: 行のある 2 段の縮小の通知は、カードの中から一覧の上（短い鍵つき）へ。文は同じで、順と前置きだけが変わる",
    value: {
      ...base("M7/M9 foreground resumes the same operations, still unsettled"),
      texts: [
        "ログアウトを完了できませんでした。サーバーに接続できません。接続を確認して、もう一度試してください。",
        "a1a1a1a1…a1a1a1 取り消しは確定しました。",
        "残す許可の承認し直しは、まだ確定していません（サーバーに接続できません。接続を確認して、もう一度試してください。）。",
        "b2b2b2b2…b2b2b2 この操作は、まだ確定していません（サーバーに接続できません。接続を確認して、もう一度試してください。）。この端末に保存したので、ページを閉じても「一覧を更新する」で続けられます。",
      ],
    },
  },
  "M7/M9 sync resumes the same operations and confirms them": {
    reason:
      "置き場所の差（1.4）: 行のある 2 段の縮小の通知は、カードの中から一覧の上（短い鍵つき）へ。文は同じで、順と前置きだけが変わる",
    value: {
      ...base("M7/M9 sync resumes the same operations and confirms them"),
      texts: [
        "a1a1a1a1…a1a1a1 許可を取り消し、残す許可を承認し直しました。",
        "b2b2b2b2…b2b2b2 この操作は確定しました。",
        "中断していたログアウトを完了しました。",
      ],
    },
  },
};

/** 照らす値: S6b の意図した差があればそれ、無ければ S6a の値。 */
export function expected(key: string): PageObserved {
  return PAGE_S6B[key]?.value ?? base(key);
}
