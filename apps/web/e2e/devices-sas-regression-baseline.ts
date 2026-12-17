// oxlint-disable eslint/max-lines -- one recorded value per row of docs/ui-s5-plan.md 4.1
/**
 * UI-S5a の退行なしの基準の値（画面の側。docs/ui-s5-plan.md 4.1・8.4）。`devices-sas-regression.spec.ts` が、main の
 * `/devices` と試験用のビルドの照合の段階の作り物（`harness-devices.ts` の `sas: "staged"`）で測った値。S5a は
 * 製品を変えないので、これが main の値。
 *
 * S5b はこの値を変えずに通す。4.1 の「S5 で変わる」行（N2a・N2b・N3・N6a〜c・N7・N8。コメントに書いた）で変えて
 * よいのは、操作の経路と文（alert・status・buttons）だけで、数（calls・sas）は基準以下にする。基準を変えるときは、
 * その行に S5a の値をコメントで残す。
 *
 * - alert・status・buttons: 追加のシートの中の `role="alert"`・`role="status"` の文と、ボタンの名前（DOM の順）。
 * - calls: ページの呼び出し（作り物の記録）。`aborted` は渡した signal のうち止まった数。
 * - sas: 作り物の照合の記録。records（照合コードの記録の確定。同じタブの文書をまたぐ）、relay（中継の読み取りを
 *   始めた数）、relayCancel（中止の通知）、starts（登録の開始の要求）、stopped（照合の試行の signal が止まった数。
 *   同じタブの文書をまたぐ）。
 * - point: 作り物の今の観測の点（ended は終わった）。
 */

/** 数だけ（N5 は 4.1 のとおり数だけを比べる）。 */
export interface NumbersObserved {
  calls: {
    sasCalls: number;
    finishCalls: number;
    aborted: number;
    abortedAtStart: number;
    completedCalls: number;
  };
  sas: { records: number; relay: number; relayCancel: number; starts: number; stopped: number };
  point: string;
}

export interface PageObserved extends NumbersObserved {
  sheet: boolean;
  /** シートが閉じたとき（S5b の確かめて閉じた行）の、一覧の上の文（main の alert・status）。 */
  list?: string[];
  alert: string[];
  status: string[];
  buttons: string[];
}

/**
 * N1: 成功の文の数（シートを開いている間のシートの中、閉じた後の一覧の上）と数。成功の後の入口と文の置き場所の
 * 細部（「照合画面を閉じる」・通知の位置）は、docs/ui-s5-plan.md 7 章で変わるので固定しない（N1・N12 の例外）。
 */
export interface SuccessObserved extends NumbersObserved {
  success: { inSheet: number; afterClose: number };
}

/** N13: 着いた確認ページの DOM と、同じタブの記録（前の文書のページの呼び出しの数は取れないので入れない）。 */
export interface LandingObserved {
  /** 確認ページの見出し（版 1 の「つなぐ許可の確認」）と、待機の文の数。 */
  confirmHeading: number;
  confirmWaiting: number;
  /** 前の追加のシート（`端末を追加`）・シート・確かめの窓の数（残っていない）。 */
  addSheet: number;
  sheets: number;
  alertdialogs: number;
  dialogs: number;
  sameDocument: boolean;
  records: number;
  stopped: number;
}

export type PagePoint =
  | "N1"
  | "N2a-P0"
  | "N2a-P1"
  | "N2b-P2"
  | "N3"
  | "N4"
  | "N5"
  | "N6a-V0"
  | "N6b-V1"
  | "N6c-V2"
  | "N7-P0"
  | "N7-waiting"
  | "N7-V0"
  | "N7-V2"
  | "N8-P0"
  | "N8-waiting"
  | "N8-V0"
  | "N9a-P0"
  | "N9a-P1"
  | "N9b-P2"
  | "N9b-waiting"
  | "N10-first"
  | "N10-later"
  | "N11"
  | "N12"
  | "N13-location"
  | "N13-sw-navigate"
  | "N13-sw-message";

const HOLD =
  "照合の途中は、このシートを閉じません。止めるときは、照合の画面の中止のボタンを押してください。";

/** S5a で測った main の値（変えない。S5b の数はこれ以下）。 */
export const SAS_PAGE_BASELINE_S5A: Record<
  PagePoint,
  PageObserved | NumbersObserved | SuccessObserved | LandingObserved
> = {
  // 照合を一回、一致して成功（作り物の P0〜V2。V2 の最初の `completed()` を保ち、`complete` で真）。
  // N1・N12 の例外（7 章）: 成功の後の入口（「照合画面を閉じる」）と文の置き場所の細部は固定しない。固定するのは、
  // 成功の文が開いている間はシートの中に一つ、閉じた後は一覧の上に一つ出ることと、数（直し 1）。
  N1: {
    calls: { sasCalls: 1, finishCalls: 1, aborted: 0, abortedAtStart: 0, completedCalls: 1 },
    sas: { records: 1, relay: 1, relayCancel: 0, starts: 2, stopped: 0 },
    point: "V2",
    success: { inSheet: 1, afterClose: 1 },
  },
  // S5 で変わる（文と操作の経路）: P0（リースの前）で準備中の「中止する」。
  "N2a-P0": {
    sheet: true,
    alert: ["この端末で追加の待機を中止しました。"],
    status: [],
    buttons: ["閉じる", "照合画面を閉じる"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 1, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 0, relay: 0, relayCancel: 0, starts: 0, stopped: 1 },
    point: "ended",
  },
  // S5 で変わる（文と操作の経路）: P1（記録の取引の中、未確定）。
  "N2a-P1": {
    sheet: true,
    alert: ["この端末で追加の待機を中止しました。"],
    status: [],
    buttons: ["閉じる", "照合画面を閉じる"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 1, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 0, relay: 0, relayCancel: 0, starts: 0, stopped: 1 },
    point: "ended",
  },
  // S5 で変わる（文と操作の経路）: P2（記録の確定の後）。
  "N2b-P2": {
    sheet: true,
    alert: ["この端末で追加の待機を中止しました。"],
    status: [],
    buttons: ["閉じる", "照合画面を閉じる"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 1, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 1, relay: 0, relayCancel: 0, starts: 0, stopped: 1 },
    point: "ended",
  },
  // S5 で変わる（文と操作の経路）: waiting の「中止する」= controls.reject()。
  N3: {
    sheet: true,
    alert: ["この端末で中止しました。"],
    status: [],
    buttons: ["閉じる", "照合画面を閉じる"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 0, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 1, relay: 1, relayCancel: 1, starts: 0, stopped: 0 },
    point: "ended",
  },
  // comparing の「違う・中止」（確かめずに止まる）。
  N4: {
    sheet: true,
    alert: ["この端末で中止しました。"],
    status: [],
    buttons: ["閉じる", "照合画面を閉じる"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 0, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 1, relay: 1, relayCancel: 1, starts: 0, stopped: 0 },
    point: "ended",
  },
  // waiting-mac の「中止する」。4.1 のとおり数だけを比べる（直し 1: 文・ボタンを外した）。
  N5: {
    calls: { sasCalls: 1, finishCalls: 0, aborted: 0, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 1, relay: 1, relayCancel: 1, starts: 0, stopped: 0 },
    point: "ended",
  },
  // S5 で変わる（文）: 照合済みの「中止する」= local.abort()。V0（登録の開始の前）。
  "N6a-V0": {
    sheet: true,
    alert: ["この端末で追加の待機を中止しました。"],
    status: [],
    buttons: ["閉じる", "照合画面を閉じる"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 1, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 1, relay: 1, relayCancel: 0, starts: 0, stopped: 1 },
    point: "ended",
  },
  // S5 で変わる（文）: V1（開始の片方を送り、応答の前）。
  "N6b-V1": {
    sheet: true,
    alert: ["この端末で追加の待機を中止しました。"],
    status: [],
    buttons: ["閉じる", "照合画面を閉じる"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 1, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 1, relay: 1, relayCancel: 0, starts: 1, stopped: 1 },
    point: "ended",
  },
  // S5 で変わる（文）: V2（両方の応答の後、completed() の確かめの間）。finish() が一回。
  "N6c-V2": {
    sheet: true,
    alert: ["この端末で追加の待機を中止しました。"],
    status: [],
    buttons: ["閉じる", "照合画面を閉じる"],
    calls: { sasCalls: 1, finishCalls: 1, aborted: 1, abortedAtStart: 0, completedCalls: 1 },
    sas: { records: 1, relay: 1, relayCancel: 0, starts: 2, stopped: 1 },
    point: "ended",
  },
  // S5 で変わる: 背景・「×」・Esc・下に引く（S4 の hold）。閉じず、試行の signal は止まらない。
  "N7-P0": {
    sheet: true,
    alert: [],
    status: [HOLD, "照合の準備中です。"],
    buttons: ["閉じる", "中止する"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 0, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 0, relay: 0, relayCancel: 0, starts: 0, stopped: 0 },
    point: "P0",
  },
  // S5 で変わる（N7-P0 と同じ）。
  "N7-waiting": {
    sheet: true,
    alert: [],
    status: [HOLD, "相手の端末の応答を待っています…"],
    buttons: ["閉じる", "中止する"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 0, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 1, relay: 1, relayCancel: 0, starts: 0, stopped: 0 },
    point: "waiting",
  },
  // S5 で変わる（N7-P0 と同じ）。
  "N7-V0": {
    sheet: true,
    alert: [],
    status: [HOLD, "この端末で絵文字の照合を確認しました。端末の追加を続けています…"],
    buttons: ["閉じる", "中止する"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 0, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 1, relay: 1, relayCancel: 0, starts: 0, stopped: 0 },
    point: "V0",
  },
  // S5 で変わる（N7-P0 と同じ）。
  "N7-V2": {
    sheet: true,
    alert: [],
    status: [HOLD, "この端末で絵文字の照合を確認しました。端末の追加を続けています…"],
    buttons: ["閉じる", "中止する"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 0, abortedAtStart: 0, completedCalls: 1 },
    sas: { records: 1, relay: 1, relayCancel: 0, starts: 2, stopped: 0 },
    point: "V2",
  },
  // S5 で変わる: 別のルートへのリンク（S4 の hold で取り消し）。移らず、signal は止まらない。
  "N8-P0": {
    sheet: true,
    alert: [],
    status: [HOLD, "照合の準備中です。"],
    buttons: ["閉じる", "中止する"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 0, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 0, relay: 0, relayCancel: 0, starts: 0, stopped: 0 },
    point: "P0",
  },
  // S5 で変わる（N8-P0 と同じ）。
  "N8-waiting": {
    sheet: true,
    alert: [],
    status: [HOLD, "相手の端末の応答を待っています…"],
    buttons: ["閉じる", "中止する"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 0, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 1, relay: 1, relayCancel: 0, starts: 0, stopped: 0 },
    point: "waiting",
  },
  // S5 で変わる（N8-P0 と同じ）。
  "N8-V0": {
    sheet: true,
    alert: [],
    status: [HOLD, "この端末で絵文字の照合を確認しました。端末の追加を続けています…"],
    buttons: ["閉じる", "中止する"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 0, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 1, relay: 1, relayCancel: 0, starts: 0, stopped: 0 },
    point: "V0",
  },
  // 再読み込み（前の試行の signal が止まる: stopped 1）→ 同じ照合コードで始められる（記録は 2 回目の分の 1）。
  "N9a-P0": {
    sheet: true,
    alert: [],
    status: ["相手の端末の応答を待っています…"],
    buttons: ["閉じる", "中止する"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 0, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 1, relay: 1, relayCancel: 0, starts: 0, stopped: 1 },
    point: "waiting",
  },
  // N9a-P0 と同じ（P1 の取引は確定しない）。
  "N9a-P1": {
    sheet: true,
    alert: [],
    status: ["相手の端末の応答を待っています…"],
    buttons: ["閉じる", "中止する"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 0, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 1, relay: 1, relayCancel: 0, starts: 0, stopped: 1 },
    point: "waiting",
  },
  // 記録の確定の後に再読み込み → 同じ照合コードは used（中継へ進まない）。
  "N9b-P2": {
    sheet: true,
    alert: ["使用済みの照合コードです。新しい端末でコードを作り直してください。"],
    status: [],
    buttons: ["閉じる", "照合画面を閉じる"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 0, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 1, relay: 0, relayCancel: 0, starts: 0, stopped: 1 },
    point: "ended",
  },
  // N9b-P2 と同じ。
  "N9b-waiting": {
    sheet: true,
    alert: ["使用済みの照合コードです。新しい端末でコードを作り直してください。"],
    status: [],
    buttons: ["閉じる", "照合画面を閉じる"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 0, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 1, relay: 0, relayCancel: 0, starts: 0, stopped: 1 },
    point: "ended",
  },
  // 二つのタブ（本物の Web Lock）: 先のタブはそのまま照合を続ける。
  "N10-first": {
    sheet: true,
    alert: [],
    status: ["相手の端末の応答を待っています…"],
    buttons: ["閉じる", "中止する"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 0, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 1, relay: 1, relayCancel: 0, starts: 0, stopped: 0 },
    point: "waiting",
  },
  // 後のタブは登録のロックが取られている旨の文（`registration-busy.ts`）。記録・中継なし。
  "N10-later": {
    sheet: true,
    alert: [
      "この端末で、別の追加や登録の準備がまだ終わっていません。終わってから、もう一度お試しください。終わらないときは、アプリを終了して開き直してください。",
    ],
    status: [],
    buttons: ["閉じる", "照合画面を閉じる"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 0, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 0, relay: 0, relayCancel: 0, starts: 0, stopped: 0 },
    point: "ended",
  },
  // 「絵文字で照合する」を続けて二回押す: 照合は一回。
  N11: {
    sheet: true,
    alert: [],
    status: ["相手の端末の応答を待っています…"],
    buttons: ["閉じる", "中止する"],
    calls: { sasCalls: 1, finishCalls: 0, aborted: 0, abortedAtStart: 0, completedCalls: 0 },
    sas: { records: 1, relay: 1, relayCancel: 0, starts: 0, stopped: 0 },
    point: "waiting",
  },
  // N1 の後にシートを閉じて開き直す（直し 1: 7 章で無くなる成功の後の「照合画面を閉じる」を通らない）→ 同じ照合
  // コード: used。中継・登録の要求は増えない（数は N1 の分。閉じたときに部品が外れ、試行の signal が止まる）。
  N12: {
    sheet: true,
    alert: ["使用済みの照合コードです。新しい端末でコードを作り直してください。"],
    status: [],
    buttons: ["閉じる", "照合画面を閉じる"],
    calls: { sasCalls: 2, finishCalls: 1, aborted: 1, abortedAtStart: 0, completedCalls: 1 },
    sas: { records: 1, relay: 1, relayCancel: 0, starts: 2, stopped: 1 },
    point: "ended",
  },
  // R1c の着地（/#approve&…）: 止めずに確認ページへ（別の文書）。確認ページの DOM（見出しと待機の文）を見て、前の
  // 追加のシート・確かめの窓が無いこと。照合の試行の signal は止まる（stopped 1）。前の文書の呼び出しの数は取れない
  // ので入れない（直し 1）。
  "N13-location": {
    confirmHeading: 1,
    confirmWaiting: 1,
    addSheet: 0,
    sheets: 0,
    alertdialogs: 0,
    dialogs: 0,
    sameDocument: false,
    records: 1,
    stopped: 1,
  },
  // R1c の着地（SW の WindowClient.navigate()）。
  "N13-sw-navigate": {
    confirmHeading: 1,
    confirmWaiting: 1,
    addSheet: 0,
    sheets: 0,
    alertdialogs: 0,
    dialogs: 0,
    sameDocument: false,
    records: 1,
    stopped: 1,
  },
  // R1c の着地（SW の rime.navigate）。
  "N13-sw-message": {
    confirmHeading: 1,
    confirmWaiting: 1,
    addSheet: 0,
    sheets: 0,
    alertdialogs: 0,
    dialogs: 0,
    sameDocument: false,
    records: 1,
    stopped: 1,
  },
};

// ---- UI-S5b（docs/ui-s5-plan.md 4.1・11.2 の S5b）----

const REASON_BEFORE = "照合中は、下に引いても外を押しても閉じません。";
const REASON_VERIFIED =
  "追加を進めている間は、閉じられません。止めるときは「中止する」を押してください。";
const VERIFIED = "この端末で絵文字の照合を確認しました。端末の追加を続けています…";
const STOPPED = "照合を中止しました。この端末からは追加を進めていません。";
/** 確かめて閉じた行: シートは閉じ、文は一覧の上（`list`）。 */
const closed = (text: string) => ({
  list: [text],
  sheet: false,
  alert: [],
  status: [],
  buttons: [],
});
/** 照合の前のガード: 「×」は「中止」に替わる（2.3。S5a は hold で「×」〔名前「閉じる」〕のまま）。 */
const BEFORE_BUTTONS = ["中止", "中止する"];
/** 照合済み（進行中）のロック: 閉じる手段（「×」・「閉じる…」）は無く、照合の欄の「中止する」だけ（2026-12-06 の決定）。 */
const VERIFIED_BUTTONS = ["中止する"];

/**
 * UI-S5b の値。S5a の値（`SAS_PAGE_BASELINE_S5A`）から変えたのは、4.1 の「S5 で変わる」行の文と操作の経路と、次の
 * 意図した差だけ（理由は各行）。数（calls・sas）は、どの行も S5a 以下（`devices-sas-regression.spec.ts` の
 * `expectNotAbove` が比べる）。画面の側の sas の数は作り物の数で、要求の数は流れの側で比べる（L125 の 1）。
 */
export const SAS_PAGE_BASELINE: typeof SAS_PAGE_BASELINE_S5A = {
  ...SAS_PAGE_BASELINE_S5A,
  // S5 で変わる（文と操作の経路）: 照合の画面の「中止する」→ 確かめの窓 →「中止して閉じる」。閉じた後の一覧の上に、
  // 2.4 で確かめた中止の文。S5a: シートの中の alert「この端末で追加の待機を中止しました。」。数は同じ。
  "N2a-P0": { ...SAS_PAGE_BASELINE_S5A["N2a-P0"], ...closed(STOPPED) },
  "N2a-P1": { ...SAS_PAGE_BASELINE_S5A["N2a-P1"], ...closed(STOPPED) },
  "N2b-P2": { ...SAS_PAGE_BASELINE_S5A["N2b-P2"], ...closed(STOPPED) },
  // S5 で変わる（文と操作の経路）: S5a はシートの中の `cancelled`「この端末で中止しました。」。数は同じ。
  N3: { ...SAS_PAGE_BASELINE_S5A.N3, ...closed(STOPPED) },
  // S5 で変わる（文）: 照合済みの「閉じる…」→「閉じる」。一覧の上は 2.5 の読み直しの結果（V0・V1 は相手の端末が
  // 載っていない、V2 は作り物の一覧で端末が有効だが、この試行の組は載っていない）。S5a: シートの中の alert
  // 「この端末で追加の待機を中止しました。」。数は同じ。
  "N6a-V0": {
    ...SAS_PAGE_BASELINE_S5A["N6a-V0"],
    ...closed("追加が済んだかは、まだ確かめられていません。"),
  },
  "N6b-V1": {
    ...SAS_PAGE_BASELINE_S5A["N6b-V1"],
    ...closed("追加が済んだかは、まだ確かめられていません。"),
  },
  "N6c-V2": {
    ...SAS_PAGE_BASELINE_S5A["N6c-V2"],
    ...closed("一覧ではこの端末が有効です。この操作で追加が済んだかは確かめられていません。"),
  },
  // S5 で変わる: 背景・引くは段階の理由の一行、「×」・Esc は確かめの窓（「続ける」で閉じる）。S5a: hold の一行と
  // 「×」の名前「閉じる」。数は同じ（signal は止まらない）。
  "N7-P0": {
    ...SAS_PAGE_BASELINE_S5A["N7-P0"],
    status: [REASON_BEFORE, "照合の準備中です。"],
    buttons: BEFORE_BUTTONS,
  },
  "N7-waiting": {
    ...SAS_PAGE_BASELINE_S5A["N7-waiting"],
    status: [REASON_BEFORE, "相手の端末の応答を待っています…"],
    buttons: BEFORE_BUTTONS,
  },
  "N7-V0": {
    ...SAS_PAGE_BASELINE_S5A["N7-V0"],
    status: [REASON_VERIFIED, VERIFIED],
    buttons: VERIFIED_BUTTONS,
  },
  "N7-V2": {
    ...SAS_PAGE_BASELINE_S5A["N7-V2"],
    status: [REASON_VERIFIED, VERIFIED],
    buttons: VERIFIED_BUTTONS,
  },
  // S5 で変わる: 別のルートへのリンクは確かめの窓（照合済みは行き先の文）。「続ける」で閉じ、理由の一行は出ない。
  // S5a: hold の一行。数は同じ（移らず、signal は止まらない）。
  "N8-P0": {
    ...SAS_PAGE_BASELINE_S5A["N8-P0"],
    status: ["照合の準備中です。"],
    buttons: BEFORE_BUTTONS,
  },
  "N8-waiting": {
    ...SAS_PAGE_BASELINE_S5A["N8-waiting"],
    status: ["相手の端末の応答を待っています…"],
    buttons: BEFORE_BUTTONS,
  },
  // 照合済みは確かめの窓も出さず、遷移を取り消して理由の一行だけを出す（ロック）。
  "N8-V0": {
    ...SAS_PAGE_BASELINE_S5A["N8-V0"],
    status: [REASON_VERIFIED, VERIFIED],
    buttons: VERIFIED_BUTTONS,
  },
  // 意図した差（N7 と同じ理由）: 照合中は「×」が「中止」に替わる。S5a: ["閉じる", "中止する"]。文と数は同じ。
  "N9a-P0": { ...SAS_PAGE_BASELINE_S5A["N9a-P0"], buttons: BEFORE_BUTTONS },
  "N9a-P1": { ...SAS_PAGE_BASELINE_S5A["N9a-P1"], buttons: BEFORE_BUTTONS },
  "N10-first": { ...SAS_PAGE_BASELINE_S5A["N10-first"], buttons: BEFORE_BUTTONS },
  N11: { ...SAS_PAGE_BASELINE_S5A.N11, buttons: BEFORE_BUTTONS },
  // 意図した差: S5a では成功の後にシートを閉じると照合の部品が外れ、終わった試行の signal を止めていた（aborted 1・
  // stopped 1）。S5b の試行はページが持ち、`run` が返った試行の signal は止めない（止める処理が無い）。0 は S5a 以下。
  N12: {
    ...SAS_PAGE_BASELINE_S5A.N12,
    calls: { sasCalls: 2, finishCalls: 1, aborted: 0, abortedAtStart: 0, completedCalls: 1 },
    sas: { records: 1, relay: 1, relayCancel: 0, starts: 2, stopped: 0 },
  },
};
