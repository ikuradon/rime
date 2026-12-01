// oxlint-disable eslint/max-lines -- one recorded value per row of docs/ui-s5-plan.md 4.1
/**
 * UI-S5a の退行なしの基準の値（流れの側。docs/ui-s5-plan.md 4.1・8.3）。`sas-baseline.integration.spec.ts` が、
 * main の D1 の照合（本物の `offerSas`・実 WASM・実サーバ）で測った値。S5a は製品を変えないので、これが main の値。
 *
 * S5b はこの値を変えずに通す。4.1 の「S5 で変わる」行（N2a・N2b・N3・N6a〜c）で変えてよいのは、操作の経路と
 * `outcome`（文）だけで、数（records・relayCancel・starts・contributions・cleanup）は基準以下にする。基準を変える
 * ときは、その行に「S5 で変わる」と S5a の値をコメントで残す。
 *
 * 観測の点（4.1）: P0 リースの取得の前、P1 記録の取引の中（未確定）、P2 記録の確定の後の時計合わせ（`-clock`）と
 * 最初の中継の読み取り（`-relay`）、V0 照合済みの後で登録の開始を一つも送る前、V1 開始の片方を届けてその応答の前
 * （もう片方は送っていない）、V2 両方の応答の後で `completed()` の確かめの間。
 */

export type FlowPoint =
  | "N1"
  | "N2a-P0"
  | "N2a-P1"
  | "N2b-P2-clock"
  | "N2b-P2-relay"
  | "N3"
  | "N4"
  | "N5"
  | "N6a-V0"
  | "N6b-V1"
  | "N6c-V2"
  | "N9a-P0"
  | "N9a-P1"
  | "N9b-P2"
  | "N9b-waiting"
  | "N10"
  | "N12";

export interface FlowObserved {
  /**
   * 終わり方（`SasSession.svelte:35-56` の `failure()` の順で分けたもの）。
   * - `added`: `completed()` が真で、成功の文「端末が追加されました。」。
   * - `local-stop`: 部品の `local` が止まった（文「この端末で追加の待機を中止しました。」）。
   * - `page-ended`: ページの寿命が止まった（文は出さない。文書を離れた）。
   * - `ended:<理由>`: `SasEnded`（照合の画面の理由の文。`cancelled` は「この端末で中止しました。」）。
   * - `rejected:<理由>`: `SasStartRejected`（`used` は「使用済みの照合コードです。…」）。
   * - `busy`: `RegistrationBusy`（「別のタブで端末の登録が進行中です。」）。
   */
  outcome: string;
  /** D1 の照合の記録（1 日の枠を使った数。`recordSasStart` の確定）。 */
  records: number;
  /** D1 が中継へ要求を届けたか（読み取りの回数は時間で変わるので数えない）。 */
  relay: boolean;
  /** 中止の通知（中継への `cancel`）の数。 */
  relayCancel: number;
  /** 登録の開始の要求（`POST /v1/enrollments`。user・signer）をサーバへ届けた数。 */
  starts: number;
  /** 持ち分の送り（`reshare_contribution`）の数。 */
  contributions: number;
  /** 後片付けの取り消し（`/v1/enrollments/:id/messages` の `cancel`）の数。 */
  cleanup: number;
  /** ページの `completed()` の確かめに入ったか（回数は時間で変わる）。 */
  polled: boolean;
  /** ページの `finish()` の数（`offerSas` が返った試行だけ）。 */
  finishCalls: number;
  /** 試行の signal（ページの寿命と部品の `local`）が止まったか。 */
  signal: boolean;
  /** サーバの一覧の、相手の端末の状態（`absent` は載っていない）。 */
  peer: string;
  /**
   * 照合済みの後に止めた時点の、登録の開始（`POST /v1/enrollments`）の発行の数（transport に来た数）と、実サーバへの
   * 転送の数（N6 だけ）。V1 は「発行 2・転送 1」（片方の応答を保留し、もう片方は転送の前で止めた順）。
   */
  atStop?: { issued: number; forwarded: number };
  /** 再読み込みの後・別の文書で、同じ照合コードでもう一度（`started` は照合の画面まで進んだ）。 */
  again?: { outcome: string; records: number; relay: boolean };
}

const none = { relayCancel: 0, starts: 0, contributions: 0, cleanup: 0 } as const;

/** N5 は数だけ（終わり方 `outcome` を比べない）。 */
export type FlowNumbers = Omit<FlowObserved, "outcome">;

export const SAS_FLOW_BASELINE: Record<FlowPoint, FlowObserved | FlowNumbers> = {
  // 照合を一回、一致して成功。
  N1: {
    outcome: "added",
    records: 1,
    relay: true,
    relayCancel: 0,
    starts: 2,
    contributions: 2,
    cleanup: 0,
    polled: true,
    finishCalls: 1,
    signal: false,
    peer: "active",
  },
  // S5 で変わる（文と操作の経路）: 数は基準以下。
  "N2a-P0": {
    outcome: "local-stop",
    records: 0,
    relay: false,
    ...none,
    polled: false,
    finishCalls: 0,
    signal: true,
    peer: "absent",
  },
  "N2a-P1": {
    outcome: "local-stop",
    records: 0,
    relay: false,
    ...none,
    polled: false,
    finishCalls: 0,
    signal: true,
    peer: "absent",
  },
  "N2b-P2-clock": {
    outcome: "local-stop",
    records: 1,
    relay: false,
    ...none,
    polled: false,
    finishCalls: 0,
    signal: true,
    peer: "absent",
  },
  "N2b-P2-relay": {
    outcome: "local-stop",
    records: 1,
    relay: false,
    ...none,
    polled: false,
    finishCalls: 0,
    signal: true,
    peer: "absent",
  },
  // `waiting`（照合の画面、`controls` あり）で「中止する」= `controls.reject()`。S5 で変わる（文と操作の経路）。
  N3: {
    outcome: "ended:cancelled",
    records: 1,
    relay: true,
    ...none,
    relayCancel: 1,
    polled: false,
    finishCalls: 0,
    signal: false,
    peer: "absent",
  },
  // `comparing` で「違う・中止」。
  N4: {
    outcome: "ended:cancelled",
    records: 1,
    relay: true,
    ...none,
    relayCancel: 1,
    polled: false,
    finishCalls: 0,
    signal: false,
    peer: "absent",
  },
  // `waiting-mac` で「中止する」。4.1 のとおり数だけを比べる（直し 1: 文に当たる終わり方 `ended:cancelled` を外した）。
  N5: {
    records: 1,
    relay: true,
    ...none,
    relayCancel: 1,
    polled: false,
    finishCalls: 0,
    signal: false,
    peer: "absent",
  },
  // 照合済みで「中止する」= `local.abort()`。S5 で変わる（文）: 数は基準以下。
  "N6a-V0": {
    outcome: "local-stop",
    records: 1,
    relay: true,
    ...none,
    polled: false,
    finishCalls: 0,
    signal: true,
    peer: "absent",
    atStop: { issued: 0, forwarded: 0 },
  },
  // 届けた片方の開始は、応答を受けないまま止まる。取り消しは送らず、相手の端末は enrolling のまま残る（main）。
  "N6b-V1": {
    outcome: "local-stop",
    records: 1,
    relay: true,
    ...none,
    starts: 1,
    polled: false,
    finishCalls: 0,
    signal: true,
    peer: "enrolling",
    // 止めた時点で、二本の開始を発行し、一本だけを実サーバへ転送した（直し 1。`starts` は転送の数）。
    atStop: { issued: 2, forwarded: 1 },
  },
  // 両方の開始と持ち分の送りの後。`finish()` の後片付けが二つの開始を取り消す。
  "N6c-V2": {
    outcome: "local-stop",
    records: 1,
    relay: true,
    relayCancel: 0,
    starts: 2,
    contributions: 2,
    cleanup: 2,
    polled: true,
    finishCalls: 1,
    signal: true,
    peer: "enrolling",
    atStop: { issued: 2, forwarded: 2 },
  },
  // 再読み込み（ページの寿命が止まる）→ 同じ保存の新しい文書で同じ照合コード。記録の確定の前は始められる。
  "N9a-P0": {
    outcome: "page-ended",
    records: 0,
    relay: false,
    ...none,
    polled: false,
    finishCalls: 0,
    signal: true,
    peer: "absent",
    again: { outcome: "started", records: 1, relay: true },
  },
  "N9a-P1": {
    outcome: "page-ended",
    records: 0,
    relay: false,
    ...none,
    polled: false,
    finishCalls: 0,
    signal: true,
    peer: "absent",
    again: { outcome: "started", records: 1, relay: true },
  },
  // 記録の確定の後は、同じ照合コードは `used`（中継へは送らない）。
  "N9b-P2": {
    outcome: "page-ended",
    records: 1,
    relay: false,
    ...none,
    polled: false,
    finishCalls: 0,
    signal: true,
    peer: "absent",
    again: { outcome: "rejected:used", records: 1, relay: false },
  },
  "N9b-waiting": {
    outcome: "page-ended",
    records: 1,
    relay: true,
    ...none,
    polled: false,
    finishCalls: 0,
    signal: true,
    peer: "absent",
    again: { outcome: "rejected:used", records: 1, relay: false },
  },
  // 二つの文書（同じ保存と Web Lock）: 後の文書は登録のリースで断られ、記録も要求も無い。先の文書は「中止する」で終える。
  N10: {
    outcome: "ended:cancelled",
    records: 1,
    relay: true,
    ...none,
    relayCancel: 1,
    polled: false,
    finishCalls: 0,
    signal: false,
    peer: "absent",
    again: { outcome: "busy", records: 0, relay: false },
  },
  // N1 の後に同じ照合コード: `used`、中継・登録の要求なし。
  N12: {
    outcome: "rejected:used",
    records: 1,
    relay: false,
    ...none,
    polled: false,
    finishCalls: 0,
    signal: false,
    peer: "active",
  },
};

/** 8.3 の S5a の確かめのうち、値で残すもの（`8.3-1`）。8.3-2・8.3-3 は試験の中の等しさ（同期の受け取り・同じ物）。 */
/** 8.3 の S5a の確かめのうち、値で残すもの（`8.3-1`）。8.3-2・8.3-3 は試験の中の等しさ（同期の受け取り・同じ物）。 */
export const SAS_CHECKS = {
  "8.3-1": {
    // 相手の端末がまだ有効でない: `completed()` は偽、S5b の条件（`attemptAdded`）は `absent`。
    beforeActive: { completed: { resolved: false }, reference: "absent" },
    // 有効になった後: `completed()` は真、S5b の条件は `added`（目的と id の両方）。入れ替えた組・別のアカウントでは言わない。
    afterActive: {
      completed: { resolved: true },
      reference: "added",
      swapped: "peer-active",
      otherAccount: "mismatch",
    },
    // 一覧のアカウントが違うと、今の `completed()` は `invalid_response` で終わる（S5b でも残す）。
    mismatch: { rejected: "api:invalid_response" },
    // 試行の signal を止めずに、同じ job の `finish()` の前後を比べる（直し 1）。`finish()` は成功し、その後の
    // `completed()` は `AbortError` で使えない（docs/ui-s5-plan.md 2.5 の根拠。ページの寿命の止めには依らない）。
    finish: {
      signalAliveBefore: true,
      beforeFinish: { resolved: true },
      finished: "resolved",
      signalAliveAfter: true,
      afterFinish: { rejected: "dom:AbortError" },
    },
    // 閉じた後の読み直しの手段（試行のアカウントの API の `devices()`）は、リースの後も読めて、同じ条件で `added`。
    accountApiAfterFinish: "added",
  },
} as const;
