import { currentSyncRules } from "@rime/api-types";
import { confirmUrl } from "../ui/confirm-contract.ts";
import { confirmationFragment } from "../ui/confirm-fragment.ts";
import { repairStarted } from "../ui/repair-text.ts";

/**
 * ロック画面に出る通知の文言。一般の文言だけで、クライアント名・内容・権限・auth_url は出さない。
 * 詳細は通知から開く確認ページで見せる（オーナーの決定）。
 */
export const NOTICE_TITLE = "Rime";
export const NOTICE_JOB = "署名の要求があります";
/** 結果がまだ分からないとき。自動で処理しても、承認が要っても、期限が切れても本当になる文だけを使う。 */
export const NOTICE_SHARED_JOB = "要求を受け取りました。開くと状況を確認できます";
/** 5 秒で終わらなかったが、処理が進んでいる（または順番を待っている）と確かめたとき。後で終わっても、確認を求めない文にする。 */
export const NOTICE_WORKING = "要求を処理しています。開くと状況を確認できます";
export const NOTICE_ASK = "確認が必要な要求があります。開いて内容を確かめてください";
export const NOTICE_UPDATE = "アカウントの更新があります";

/** 共有ジョブについて SW が確かめたこと。詳細を出さない一般の文で、設定によらず使う。 */
export const JOB_NOTICES = {
  approval: NOTICE_ASK,
  /** 判断が共有の記録に確定した後だけ。 */
  pressed: "受け付けた判断を処理しています",
  /** サーバが短い時間の上限のために断った。後で処理されても、期限が切れても本当になる文にし、数も約束も書かない。 */
  postponed: "短い時間の上限に達したため、この要求を後に回しました",
  /** 同じことが判断の後に起きたとき。もう一度押さなくてよいように、判断は届いていると先に言う。 */
  pressedPostponed: "判断を受け付けました。短い時間の上限に達したため、処理を後に回しました",
  /** サーバが応答を受け付けたところまで。アプリへの到着は確かめられない。 */
  delivered: "判断を反映しました",
  automatic: "要求を自動処理しました",
  refused: "Rime が要求を自動で断りました",
  failed: "要求を処理できず、エラーを返しました",
  paired: "アプリがつながりました。開いて確かめてください",
  handled: "この要求は処理済みです",
  expired: "要求の期限が切れました",
  ended: "この要求は終了しました",
} as const;
export type KnownJob = keyof typeof JOB_NOTICES;

/** ジョブごとの通知の tag。同じジョブの再 push（15 秒おき、設計書 4.4.4）は置き換え、積み重ねない。 */
export function jobTag(accountId: string, jobId: string): string {
  return `rime-job:${accountId}:${jobId}`;
}

/** job 以外の push（sync・devices_changed・enrollment・revoked）の通知は一つにまとめる。 */
export const UPDATE_TAG = "rime-update";

export interface NoticeSpec {
  title: string;
  options: NotificationOptions & { renotify?: boolean };
  approval?: true;
  /** 押すと、その要求の画面を開く。承認の案内は常に開く。 */
  link?: true;
}

export function jobNotice(
  accountId: string,
  jobId: string,
  deadline: number,
  asking: boolean,
): NoticeSpec {
  return {
    title: NOTICE_TITLE,
    ...(asking && { approval: true }),
    options: {
      body: asking ? NOTICE_ASK : NOTICE_JOB,
      tag: jobTag(accountId, jobId),
      // クリックで開く先だけを持たせる。URL は公開してよい値（ID と締め切り）だけ。
      data: { url: confirmUrl(accountId, jobId, deadline) },
      requireInteraction: asking,
    },
  };
}

export function updateNotice(): NoticeSpec {
  return {
    title: NOTICE_TITLE,
    options: { body: NOTICE_UPDATE, tag: UPDATE_TAG, data: { url: "/" } },
  };
}

/** 新しい版の案内の tag（t533）。版の変更ごとに一度だけ出し、一般の更新の通知とは置き換え合わない。 */
export const NEW_VERSION_TAG = "rime-rules-update";
export const NOTICE_NEW_VERSION =
  "Rime が新しくなりました。一度開くと更新が終わり、署名を再開します。";

/** サーバの同期の規則がこの版より新しく、この端末は開くまで署名できないとき。 */
export function newVersionNotice(): NoticeSpec {
  return {
    title: NOTICE_TITLE,
    options: {
      body: NOTICE_NEW_VERSION,
      tag: NEW_VERSION_TAG,
      renotify: false,
      data: { url: "/", rules: currentSyncRules().rules_id },
    },
  };
}

/** F9 の開始通知の tag。一般の更新の通知と置き換え合わない。 */
export const REPAIR_TAG = "rime-repair";

/**
 * F9 の開始通知（docs/i6-log-repair.md「L73 の画面」）。件数だけを出し、通知だけで失効済み・復旧済みとは言わない。
 * 回の状態は端末一覧で照合する。
 */
export function repairNotice(count: number): NoticeSpec {
  return {
    title: NOTICE_TITLE,
    // 開く先はホーム（どの画面にも回と件数の案内と、端末一覧への導線が出る）。
    options: { body: repairStarted(count), tag: REPAIR_TAG, data: { url: "/" } },
  };
}

export function noticeNavigation(notice: NoticeSpec, origin: string): string {
  const data: unknown = notice.options.data;
  const confirmation =
    (notice.approval === true || notice.link === true) &&
    data !== null &&
    typeof data === "object" &&
    "url" in data
      ? confirmationFragment(data.url, origin)
      : null;
  return confirmation?.href ?? new URL("/", origin).href;
}
