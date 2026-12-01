// oxlint-disable eslint/max-lines -- 記録した基準の値の表（操作と止まる位置ごと）
/**
 * 退行なしの基準の値（docs/ui-s6-plan.md 4.6・5.2.1 の 2・5）。本物の流れと実サーバの、操作と止まる位置ごとの main の値。
 * `client-regression.integration.spec.ts` が、各シナリオの観測をこの値と照らす。
 *
 * UI-S6a で記録した（S6a は流れの本体〔4.1〕も画面の動作も変えないので、main の値）。S6b 以降は、各項目でこの値
 * 以下であること。S6 で良くなる順だけ値を書き換え、その項目に「S6 で減る」と S6a の値をコメントで残す。増える項目は
 * 退行で、受け入れない。
 *
 * 項目: calls（流れの関数を呼んだ数）・results（呼び出しごとの終わり方）・tally.appends（追記の要求。種類と効果ごと）・
 * tally.recorded（異なる ID の確定）・tally.ends（終了の要求 `/v1/sessions/end` の応答）・tally.starts（開始の要求の応答）・
 * ids（主な記録の追記・終了の要求の operationId の等しさの関係）・final（最終の状態）・extra（シナリオに固有の観測）。
 */
export interface FlowObserved {
  calls: number;
  results: string[];
  tally: {
    appends: Record<string, number>;
    recorded: Record<string, number>;
    ends: (number | "error")[];
    starts: (number | "error")[];
  };
  /** 主な記録の追記と終了の要求の、operationId の等しさの関係（現れた順に A・B・…）。 */
  ids?: { appends: string[]; ends: string[] };
  final: {
    connected: boolean;
    blocked: boolean;
    logoutPending: boolean;
    state: string | undefined;
    generation: number | undefined;
    permissions: string;
  };
  extra?: Record<string, unknown>;
}

export const FLOW_BASELINE: Readonly<Record<string, FlowObserved>> = {
  "M1 shared kind on": {
    calls: 1,
    results: ["ok"],
    tally: {
      appends: {
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      recorded: {
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      ends: [],
      starts: [200],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds 1,6,7 · ranges 40000-50000 · crypto 1",
    },
  },
  "M1 shared kind off": {
    calls: 1,
    results: ["ok"],
    tally: {
      appends: {
        "restrict:revoke_scope": 1,
      },
      recorded: {
        "restrict:revoke_scope": 1,
      },
      ends: [],
      starts: [],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds 6,7 · ranges 40000-50000 · crypto 1",
    },
  },
  "M1 shared revoke scope": {
    calls: 1,
    results: ["ok"],
    tally: {
      appends: {
        "restrict:revoke_scope": 1,
      },
      recorded: {
        "restrict:revoke_scope": 1,
      },
      ends: [],
      starts: [],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds 6,7 · ranges 40000-50000 · crypto 0",
    },
  },
  "M1 shared revoke range": {
    calls: 1,
    results: ["ok:reapproved"],
    tally: {
      appends: {
        "restrict:revoke": 1,
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      recorded: {
        "restrict:revoke": 1,
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      ends: [],
      starts: [200],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds 6,7 · ranges  · crypto 0",
    },
  },
  "M1 shared revoke all": {
    calls: 1,
    results: ["ok"],
    tally: {
      appends: {
        "restrict:revoke": 1,
      },
      recorded: {
        "restrict:revoke": 1,
      },
      ends: [],
      starts: [],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds  · ranges  · crypto 0",
    },
  },
  "M1 shared block": {
    calls: 1,
    results: ["ok"],
    tally: {
      appends: {
        "restrict:block": 1,
      },
      recorded: {
        "restrict:block": 1,
      },
      ends: [200],
      starts: [],
    },
    final: {
      connected: false,
      blocked: true,
      logoutPending: false,
      state: "blocked",
      generation: 2,
      permissions: "kinds  · ranges  · crypto 0",
    },
  },
  "M1 shared unblock": {
    calls: 1,
    results: ["ok"],
    tally: {
      appends: {
        "approve_session:unblock": 1,
        confirm_session: 1,
      },
      recorded: {
        "approve_session:unblock": 1,
        confirm_session: 1,
      },
      ends: [],
      starts: [200],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 3,
      permissions: "kinds 1 · ranges  · crypto 0",
    },
  },
  "M1 shared logout": {
    calls: 1,
    results: ["ok"],
    tally: {
      appends: {
        "restrict:logout": 1,
      },
      recorded: {
        "restrict:logout": 1,
      },
      ends: [200],
      starts: [],
    },
    final: {
      connected: false,
      blocked: false,
      logoutPending: false,
      state: "logged_out",
      generation: 4,
      permissions: "kinds  · ranges  · crypto 0",
    },
  },
  "M1 legacy widen": {
    calls: 1,
    results: ["ok:widened"],
    tally: {
      appends: {
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      recorded: {
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      ends: [],
      starts: [200],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "methods 2 · kinds 1-20",
    },
  },
  "M1 legacy narrow": {
    calls: 1,
    results: ["ok:reapproved"],
    tally: {
      appends: {
        "restrict:revoke": 1,
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      recorded: {
        "restrict:revoke": 1,
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      ends: [],
      starts: [200],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "methods 2 · kinds 1-5",
    },
  },
  "M1 legacy revoke all": {
    calls: 1,
    results: ["ok"],
    tally: {
      appends: {
        "restrict:revoke": 1,
      },
      recorded: {
        "restrict:revoke": 1,
      },
      ends: [],
      starts: [],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "methods 0 · kinds ",
    },
  },
  "M1 legacy block": {
    calls: 1,
    results: ["ok"],
    tally: {
      appends: {
        "restrict:block": 1,
      },
      recorded: {
        "restrict:block": 1,
      },
      ends: [200],
      starts: [],
    },
    final: {
      connected: false,
      blocked: true,
      logoutPending: false,
      state: "blocked",
      generation: 2,
      permissions: "methods 0 · kinds ",
    },
  },
  "M3 block, first held before the end request": {
    calls: 2,
    results: ["ok", "ok"],
    tally: {
      appends: {
        "restrict:block": 2,
      },
      recorded: {
        "restrict:block": 2,
      },
      ends: [200, 200],
      starts: [],
    },
    ids: {
      appends: ["A:appended", "B:appended"],
      ends: ["A:200", "B:200"],
    },
    final: {
      connected: false,
      blocked: true,
      logoutPending: false,
      state: "blocked",
      generation: 2,
      permissions: "kinds  · ranges  · crypto 0",
    },
    extra: {
      secondWaitedForFirst: false,
    },
  },
  "M3 block, first held before its append": {
    calls: 2,
    results: ["ok", "ok"],
    tally: {
      appends: {
        "restrict:block": 3,
      },
      recorded: {
        "restrict:block": 2,
      },
      ends: [200, 200],
      starts: [],
    },
    ids: {
      appends: ["A:behind", "A:appended", "B:appended"],
      ends: ["A:200", "B:200"],
    },
    final: {
      connected: false,
      blocked: true,
      logoutPending: false,
      state: "blocked",
      generation: 2,
      permissions: "kinds  · ranges  · crypto 0",
    },
    extra: {
      secondWaitedForFirst: false,
    },
  },
  "M3 revoke all, first held before its append": {
    calls: 2,
    results: ["ok", "ok"],
    tally: {
      appends: {
        "restrict:revoke": 3,
      },
      recorded: {
        "restrict:revoke": 2,
      },
      ends: [],
      starts: [],
    },
    ids: {
      appends: ["A:behind", "A:appended", "B:appended"],
      ends: [],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds  · ranges  · crypto 0",
    },
    extra: {
      secondWaitedForFirst: false,
    },
  },
  "M3 logout, first held before the end request": {
    calls: 2,
    results: ["ok", "ok"],
    tally: {
      appends: {
        "restrict:logout": 1,
      },
      recorded: {
        "restrict:logout": 1,
      },
      ends: [200],
      starts: [],
    },
    ids: {
      appends: ["A:appended"],
      ends: ["A:200"],
    },
    final: {
      connected: false,
      blocked: false,
      logoutPending: false,
      state: "logged_out",
      generation: 2,
      permissions: "kinds  · ranges  · crypto 0",
    },
    extra: {
      secondWaitedForFirst: true,
    },
  },
  "M3 revoke range, first held before its revoke append": {
    calls: 2,
    results: ["ApiFailure:conflict", "ok:reapproved"],
    tally: {
      appends: {
        "restrict:revoke": 2,
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      recorded: {
        "restrict:revoke": 1,
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      ends: [],
      starts: [200],
    },
    ids: {
      appends: ["A:behind", "B:appended"],
      ends: [],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds 1,6 · ranges  · crypto 1",
    },
    extra: {
      secondWaitedForFirst: false,
    },
  },
  "M3 kind on, first held before the start request": {
    calls: 2,
    results: ["ok", "ApiFailure:conflict"],
    tally: {
      appends: {
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      recorded: {
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      ends: [],
      starts: [200],
    },
    ids: {
      appends: ["A:appended"],
      ends: [],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds 1,6,7 · ranges 40000-50000 · crypto 1",
    },
    extra: {
      secondWaitedForFirst: true,
    },
  },
  "M5 block, append landed and reply lost": {
    calls: 2,
    results: ["AppendUnknown:unavailable", "ok"],
    tally: {
      appends: {
        "restrict:block": 2,
      },
      recorded: {
        "restrict:block": 2,
      },
      ends: [200],
      starts: [],
    },
    ids: {
      appends: ["A:appended", "B:appended"],
      ends: ["B:200"],
    },
    final: {
      connected: false,
      blocked: true,
      logoutPending: false,
      state: "blocked",
      generation: 2,
      permissions: "kinds  · ranges  · crypto 0",
    },
    extra: {
      savedLogoutsBetween: 0,
      savedLogoutsAfter: 0,
    },
  },
  "M5 block, append never sent": {
    calls: 2,
    results: ["AppendUnknown:unavailable", "ok"],
    tally: {
      appends: {
        "restrict:block": 2,
      },
      recorded: {
        "restrict:block": 1,
      },
      ends: [200],
      starts: [],
    },
    ids: {
      appends: ["A:unsent", "B:appended"],
      ends: ["B:200"],
    },
    final: {
      connected: false,
      blocked: true,
      logoutPending: false,
      state: "blocked",
      generation: 2,
      permissions: "kinds  · ranges  · crypto 0",
    },
    extra: {
      savedLogoutsBetween: 0,
      savedLogoutsAfter: 0,
    },
  },
  "M5 revoke all, append landed and reply lost": {
    calls: 2,
    results: ["AppendUnknown:unavailable", "ok"],
    tally: {
      appends: {
        "restrict:revoke": 2,
      },
      recorded: {
        "restrict:revoke": 2,
      },
      ends: [],
      starts: [],
    },
    ids: {
      appends: ["A:appended", "B:appended"],
      ends: [],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds  · ranges  · crypto 0",
    },
    extra: {
      savedLogoutsBetween: 0,
      savedLogoutsAfter: 0,
    },
  },
  "M5 revoke all, append never sent": {
    calls: 2,
    results: ["AppendUnknown:unavailable", "ok"],
    tally: {
      appends: {
        "restrict:revoke": 2,
      },
      recorded: {
        "restrict:revoke": 1,
      },
      ends: [],
      starts: [],
    },
    ids: {
      appends: ["A:unsent", "B:appended"],
      ends: [],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds  · ranges  · crypto 0",
    },
    extra: {
      savedLogoutsBetween: 0,
      savedLogoutsAfter: 0,
    },
  },
  "M9 retry logout, append never sent, saved copy kept": {
    calls: 2,
    results: ["AppendUnknown:unavailable", "ok"],
    tally: {
      appends: {
        "restrict:logout": 2,
      },
      recorded: {
        "restrict:logout": 1,
      },
      ends: [200],
      starts: [],
    },
    ids: {
      appends: ["A:unsent", "A:appended"],
      ends: ["A:200"],
    },
    final: {
      connected: false,
      blocked: false,
      logoutPending: false,
      state: "logged_out",
      generation: 2,
      permissions: "kinds  · ranges  · crypto 0",
    },
    extra: {
      savedLogoutsBetween: 1,
      savedLogoutsAfter: 0,
    },
  },
  "M9 retry logout, append landed and reply lost, saved copy kept": {
    calls: 2,
    results: ["AppendUnknown:unavailable", "ok"],
    tally: {
      appends: {
        "restrict:logout": 1,
      },
      recorded: {
        "restrict:logout": 1,
      },
      ends: [200],
      starts: [],
    },
    ids: {
      appends: ["A:appended"],
      ends: ["A:200"],
    },
    final: {
      connected: false,
      blocked: false,
      logoutPending: false,
      state: "logged_out",
      generation: 2,
      permissions: "kinds  · ranges  · crypto 0",
    },
    extra: {
      savedLogoutsBetween: 1,
      savedLogoutsAfter: 0,
    },
  },
  "M9 retry logout, append never sent, saved copy gone": {
    calls: 2,
    results: ["AppendUnknown:unavailable", "ok"],
    tally: {
      appends: {
        "restrict:logout": 2,
      },
      recorded: {
        "restrict:logout": 1,
      },
      ends: [200],
      starts: [],
    },
    ids: {
      appends: ["A:unsent", "B:appended"],
      ends: ["B:200"],
    },
    final: {
      connected: false,
      blocked: false,
      logoutPending: false,
      state: "logged_out",
      generation: 2,
      permissions: "kinds  · ranges  · crypto 0",
    },
    extra: {
      savedLogoutsBetween: 1,
      savedLogoutsAfter: 0,
    },
  },
  "M9 retry logout, append landed and reply lost, saved copy gone": {
    calls: 2,
    results: ["AppendUnknown:unavailable", "ok"],
    tally: {
      appends: {
        "restrict:logout": 2,
      },
      recorded: {
        "restrict:logout": 2,
      },
      ends: [200],
      starts: [],
    },
    ids: {
      appends: ["A:appended", "B:appended"],
      ends: ["B:200"],
    },
    final: {
      connected: false,
      blocked: false,
      logoutPending: false,
      state: "logged_out",
      generation: 2,
      permissions: "kinds  · ranges  · crypto 0",
    },
    extra: {
      savedLogoutsBetween: 1,
      savedLogoutsAfter: 0,
    },
  },
  "M5 revoke range, revoke append landed and reply lost": {
    calls: 2,
    results: ["ok:reapproved", "ApiFailure:invalid_request"],
    tally: {
      appends: {
        "restrict:revoke": 1,
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      recorded: {
        "restrict:revoke": 1,
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      ends: [],
      starts: [200],
    },
    ids: {
      appends: ["A:appended"],
      ends: [],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds 1,6 · ranges  · crypto 1",
    },
    extra: {
      savedLogoutsBetween: 0,
      savedLogoutsAfter: 0,
    },
  },
  "M5 revoke range, revoke append never sent": {
    calls: 2,
    results: ["ok:reapproved", "ApiFailure:invalid_request"],
    tally: {
      appends: {
        "restrict:revoke": 2,
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      recorded: {
        "restrict:revoke": 1,
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      ends: [],
      starts: [200],
    },
    ids: {
      appends: ["A:unsent", "A:appended"],
      ends: [],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds 1,6 · ranges  · crypto 1",
    },
    extra: {
      savedLogoutsBetween: 0,
      savedLogoutsAfter: 0,
    },
  },
  "M5 kind on, provisional append landed and reply lost": {
    calls: 2,
    results: ["ok", "ok"],
    tally: {
      appends: {
        "approve_session:reauthorize": 2,
        confirm_session: 2,
      },
      recorded: {
        "approve_session:reauthorize": 2,
        confirm_session: 2,
      },
      ends: [],
      starts: [200, 200],
    },
    ids: {
      appends: ["A:appended", "B:appended"],
      ends: [],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds 1,6,7 · ranges 40000-50000 · crypto 1",
    },
    extra: {
      savedLogoutsBetween: 0,
      savedLogoutsAfter: 0,
    },
  },
  "M5 kind on, provisional append never sent": {
    calls: 2,
    results: ["ok", "ok"],
    tally: {
      appends: {
        "approve_session:reauthorize": 3,
        confirm_session: 2,
      },
      recorded: {
        "approve_session:reauthorize": 2,
        confirm_session: 2,
      },
      ends: [],
      starts: [200, 200],
    },
    ids: {
      appends: ["A:unsent", "A:appended", "B:appended"],
      ends: [],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds 1,6,7 · ranges 40000-50000 · crypto 1",
    },
    extra: {
      savedLogoutsBetween: 0,
      savedLogoutsAfter: 0,
    },
  },
  "M5 unblock, provisional append landed and reply lost": {
    calls: 2,
    results: ["ok", "ok"],
    tally: {
      appends: {
        "approve_session:unblock": 2,
        confirm_session: 2,
      },
      recorded: {
        "approve_session:unblock": 2,
        confirm_session: 2,
      },
      ends: [],
      starts: [200, 200],
    },
    ids: {
      appends: ["A:appended", "B:appended"],
      ends: [],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 3,
      permissions: "kinds 1 · ranges  · crypto 0",
    },
    extra: {
      savedLogoutsBetween: 0,
      savedLogoutsAfter: 0,
    },
  },
  "M7 revoke range, start request dropped, resumed": {
    calls: 2,
    results: ["NarrowedOnly:paused", "1"],
    tally: {
      appends: {
        "restrict:revoke": 1,
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      recorded: {
        "restrict:revoke": 1,
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      ends: [],
      starts: ["error", "error", "error", 200],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds 1,6 · ranges  · crypto 1",
    },
    extra: {
      savedBefore: 1,
      savedAfter: 0,
      settled: ["ok"],
    },
  },
  "M8 revoke range, start request dropped, resumed by two documents": {
    calls: 3,
    results: ["NarrowedOnly:paused", "1", "1"],
    tally: {
      appends: {
        "restrict:revoke": 1,
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      recorded: {
        "restrict:revoke": 1,
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      ends: [],
      starts: ["error", "error", "error", 200],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds 1,6 · ranges  · crypto 1",
    },
    extra: {
      savedBefore: 1,
      savedAfter: 0,
      settled: ["ok", "ok"],
    },
  },
  "M7 kind on, start request dropped, resumed": {
    calls: 2,
    results: ["SingleUnsettled:paused", "1"],
    tally: {
      appends: {
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      recorded: {
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      ends: [],
      starts: ["error", "error", "error", 200],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds 1,6,7 · ranges 40000-50000 · crypto 1",
    },
    extra: {
      savedBefore: 1,
      savedAfter: 0,
      settled: ["ok"],
    },
  },
  "M8 kind on, start request dropped, resumed by two documents": {
    calls: 3,
    results: ["SingleUnsettled:paused", "1", "1"],
    tally: {
      appends: {
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      recorded: {
        "approve_session:reauthorize": 1,
        confirm_session: 1,
      },
      ends: [],
      starts: ["error", "error", "error", 200],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds 1,6,7 · ranges 40000-50000 · crypto 1",
    },
    extra: {
      savedBefore: 1,
      savedAfter: 0,
      settled: ["ok", "ok"],
    },
  },
  "M7 unblock, start request dropped, resumed": {
    calls: 2,
    results: ["SingleUnsettled:unconfirmed", "1"],
    tally: {
      appends: {
        "approve_session:unblock": 1,
        confirm_session: 1,
      },
      recorded: {
        "approve_session:unblock": 1,
        confirm_session: 1,
      },
      ends: [],
      starts: ["error", "error", "error", 200],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 3,
      permissions: "kinds 1 · ranges  · crypto 0",
    },
    extra: {
      savedBefore: 1,
      savedAfter: 0,
      settled: ["ok"],
    },
  },
  "M8 unblock, start request dropped, resumed by two documents": {
    calls: 3,
    results: ["SingleUnsettled:unconfirmed", "1", "1"],
    tally: {
      appends: {
        "approve_session:unblock": 1,
        confirm_session: 1,
      },
      recorded: {
        "approve_session:unblock": 1,
        confirm_session: 1,
      },
      ends: [],
      starts: ["error", "error", "error", 200],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 3,
      permissions: "kinds 1 · ranges  · crypto 0",
    },
    extra: {
      savedBefore: 1,
      savedAfter: 0,
      settled: ["ok", "ok"],
    },
  },
  "M9 logout, end request dropped, resumed": {
    calls: 2,
    results: ["ApiFailure:network", "completed"],
    tally: {
      appends: {
        "restrict:logout": 1,
      },
      recorded: {
        "restrict:logout": 1,
      },
      ends: ["error", 200],
      starts: [],
    },
    ids: {
      appends: ["A:appended"],
      ends: ["A:error", "A:200"],
    },
    final: {
      connected: false,
      blocked: false,
      logoutPending: false,
      state: "logged_out",
      generation: 2,
      permissions: "kinds  · ranges  · crypto 0",
    },
    extra: {
      savedBefore: 1,
      savedAfter: 0,
    },
  },
  "M9 logout, end request dropped, resumed by two documents": {
    calls: 3,
    results: ["ApiFailure:network", "completed", "completed"],
    tally: {
      appends: {
        "restrict:logout": 1,
      },
      recorded: {
        "restrict:logout": 1,
      },
      ends: ["error", 200],
      starts: [],
    },
    ids: {
      appends: ["A:appended"],
      ends: ["A:error", "A:200"],
    },
    final: {
      connected: false,
      blocked: false,
      logoutPending: false,
      state: "logged_out",
      generation: 2,
      permissions: "kinds  · ranges  · crypto 0",
    },
    extra: {
      savedBefore: 1,
      savedAfter: 0,
    },
  },
  "M10 resume re-approval, other document revokes all from an old list": {
    calls: 3,
    results: ["NarrowedOnly:paused", "ApprovalStopped:conflict", "ok"],
    tally: {
      appends: {
        "restrict:revoke": 2,
        "approve_session:reauthorize": 1,
        cancel_session: 1,
      },
      recorded: {
        "restrict:revoke": 2,
        "approve_session:reauthorize": 1,
        cancel_session: 1,
      },
      ends: [],
      starts: ["error", "error", "error", 200],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds  · ranges  · crypto 0",
    },
    extra: {
      savedBefore: 1,
      savedAfter: 0,
      settled: ["ApprovalStopped"],
      documentB: {
        appends: {
          "restrict:revoke": 1,
        },
        recorded: {
          "restrict:revoke": 1,
        },
        ends: [],
        starts: [],
      },
    },
  },
  "M11 resume logout, other document blocks from an old list": {
    calls: 3,
    results: ["ApiFailure:network", "failed:LogoutStopped", "ok"],
    tally: {
      appends: {
        "restrict:logout": 1,
        "restrict:block": 1,
      },
      recorded: {
        "restrict:logout": 1,
        "restrict:block": 1,
      },
      ends: ["error", 409, 200],
      starts: [],
    },
    final: {
      connected: false,
      blocked: true,
      logoutPending: false,
      state: "blocked",
      generation: 2,
      permissions: "kinds  · ranges  · crypto 0",
    },
    extra: {
      savedAfter: 0,
      documentB: {
        appends: {
          "restrict:block": 1,
        },
        recorded: {
          "restrict:block": 1,
        },
        ends: [200],
        starts: [],
      },
    },
  },
  "M12 block from the last list after a failed list": {
    calls: 2,
    results: ["ApiFailure:network", "ok"],
    tally: {
      appends: {
        "restrict:block": 1,
      },
      recorded: {
        "restrict:block": 1,
      },
      ends: [200],
      starts: [],
    },
    final: {
      connected: false,
      blocked: true,
      logoutPending: false,
      state: "blocked",
      generation: 2,
      permissions: "kinds  · ranges  · crypto 0",
    },
  },
  "M13 resume, revoke all and logout with unreadable storage": {
    calls: 4,
    results: [
      "Error(storage unreadable)",
      "Error(storage unreadable)",
      "ok",
      "Error(storage unreadable)",
    ],
    tally: {
      appends: {
        "restrict:revoke": 1,
      },
      recorded: {
        "restrict:revoke": 1,
      },
      ends: [],
      starts: [],
    },
    final: {
      connected: true,
      blocked: false,
      logoutPending: false,
      state: "known",
      generation: 1,
      permissions: "kinds  · ranges  · crypto 0",
    },
  },
};
