import { confirmUrl } from "../ui/confirm-contract.ts";
import { confirmationFragment } from "../ui/confirm-fragment.ts";

/**
 * ロック画面に出る通知の文言。一般の文言だけで、クライアント名・内容・権限・auth_url は出さない。
 * 詳細は通知から開く確認ページで見せる（オーナーの決定）。
 */
export const NOTICE_TITLE = "Rime";
export const NOTICE_JOB = "署名の要求があります";
export const NOTICE_SHARED_JOB = "新しい要求があります";
export const NOTICE_APPROVAL_FALLBACK = "承認を待っている要求があります";
export const NOTICE_ASK = "確認が必要な要求があります。開いて内容を確かめてください";
export const NOTICE_UPDATE = "アカウントの更新があります";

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

export function noticeNavigation(notice: NoticeSpec, origin: string): string {
  const data: unknown = notice.options.data;
  const confirmation =
    notice.approval === true && data !== null && typeof data === "object" && "url" in data
      ? confirmationFragment(data.url, origin)
      : null;
  return confirmation?.href ?? new URL("/", origin).href;
}
