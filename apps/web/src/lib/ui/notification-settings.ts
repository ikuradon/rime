import { sharedNoticeBody } from "../worker/notice-body.ts";
import { NOTICE_ASK, NOTICE_JOB, NOTICE_TITLE } from "../worker/notice.ts";
import type { PushStatus } from "./push.ts";

/** 通知の許可の状態の表示（設定の一覧と通知の設定で同じ文にする）。 */
export function pushState(status: PushStatus | undefined): {
  text: string;
  label: string;
  chip: string;
} {
  if (status === "granted") return { text: "オン", label: "許可済み", chip: "chip ok" };
  if (status === "denied")
    return { text: "ブラウザで拒否されています", label: "拒否", chip: "chip bad" };
  if (status === "unsupported")
    return { text: "このブラウザでは使えません", label: "使えません", chip: "chip warn" };
  return { text: "まだ許可していません", label: "未許可", chip: "chip warn" };
}

/** この端末の通知の既定値（SW が設定を読めないときの値と同じ。`lib/worker/notification-mailbox.ts`）。 */
export const NOTIFICATION_DEFAULTS = { details: true, automatic: false } as const;

/** 実際の通知を作る関数で、ロック画面の見え方の例を作る。鍵・名前は例の値。 */
const EXAMPLE_CLIENT = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

export interface NoticePreview {
  title: string;
  body: string;
}

export function noticePreview(details: boolean, automatic: boolean): NoticePreview {
  const body = sharedNoticeBody(details, automatic, EXAMPLE_CLIENT, {
    appName: "Example Notes",
    method: "sign_event",
    eventKind: 7,
    clientMetadata: { name: "Example Notes", host: "notes.example" },
  });
  return { title: NOTICE_TITLE, body };
}

/** 版 1（既定のビルド）の通知。設定は読まず、いつも一般の文言（`lib/worker/notice.ts` の `jobNotice`）。 */
export const v1Notices: readonly (NoticePreview & { label: string })[] = [
  { label: "自動で処理する要求（処理の前に出ます）", title: NOTICE_TITLE, body: NOTICE_JOB },
  { label: "確認が必要な要求", title: NOTICE_TITLE, body: NOTICE_ASK },
];

/**
 * iPhone のプレビューの案内。「設定」アプリに Rime と該当の項目が表示される場合の手順として書く。
 * 項目の名前・選択肢は iOS の版で違うことがあり、実機では未確認なので例として扱う。
 */
export const IOS_PREVIEW = {
  title: "iPhone では、プレビューの設定も確かめられます",
  body: "iPhone の「設定」アプリの通知の一覧に Rime が表示され、「プレビューを表示」の項目があるときは、ロック解除後だけに見せる選択肢（例:「ロックされていないとき」）にしておくと、iPhone がロックされている間は内容が隠れます。項目の名前や選択肢は iOS の版で違うことがあり、Rime では実機で確かめていません。Rime の設定とは別に、iPhone 側の設定が優先されます。",
} as const;
