/**
 * 確認ページの契約（P8 の通知・サービスワーカーと P9 の確認ページが共有する）。
 *
 * 流れ:
 * 1. ロック画面の通知は一般の文言だけ（詳細・クライアント名・権限は載せない）。クリックで
 *    {@link confirmUrl} の URL（`/confirm?account=&job=&deadline=<UNIX 秒>`）を開く。auth_url は使わない。
 *    URL に載せるのは公開してよい値だけで、秘密・要求の中身は載せない。
 * 2. 保留中の要求の詳細は、SW が保持している ApprovalRequest（lib/signer の `approve(notice, signal)` に
 *    渡されたもの）を BroadcastChannel {@link APPROVAL_CHANNEL} 経由で、ページが `approval.get` で取り寄せる。
 *    SW は `approval.pending`、判断の受付は `approval.accepted`、待ちの終わり（ジョブは続く）は
 *    `approval.released`、ジョブの終わりは `approval.closed` で答える。
 * 3. ページは詳細を見せ、利用者が選んだ権限（既定は公開鍵を教えることだけ。要求の権限は「求めている内容」の
 *    表示だけ）を `approval.decide` で返す。SW は `approve` の Promise を `Approval` で解決する。
 * 4. SW の待ちがリース終了・再起動の準備などで終わったがジョブは続くときは `approval.released`、ジョブが終わった
 *    （完了・締め切り・取り消し）ときだけ `approval.closed`。どちらも SW はロックを放す前に送る。
 *    判断を受け付けたあとの abort は後片付けで、ページは終了と見なさない。
 * 5. ジョブごとの Web Locks の排他 {@link jobLockName} で、処理する側（SW かページ）だけが進む:
 *    - SW は job を処理する間 `navigator.locks.request(jobLockName(...), {ifAvailable: true}, …)` で
 *      ロックを保持する。取れなければ（ページが処理中なら）そのジョブは処理しない。
 *    - ページは締め切りまで、同じ名前を `{ifAvailable: true}` で繰り返し要求する。取れたら SW はいない
 *      （または止められた）ので、ページ自身が lib/signer の `Signer.handlePush({type:"job", …})` で
 *      ジョブを確かめ直して（claim し直し）、ページの承認フォームを `approve` として応答まで進める。
 *      ロックは処理が終わる（または画面を離れる）まで保持する。離脱・締め切りでは、判断待ちを reject し、進行中の
 *      claim・renew の通信を打ち切り、上限つきの release を試してからロックを放す。ロックを取ったページは、そのジョブの SW の通知
 *      （pending・accepted・released・closed）で状態を変えない。取れない間は SW が処理中なので
 *      `approval.get` を繰り返して `pending` を待つ。画面を離れたら待ちを解いてリースとロックを放す。
 *    - ジョブの締め切りは URL の deadline（API の時刻で比べる）。代行の可否と closed{expired} の表示はこれで決める。
 *      署名器の ask の期限（ApprovalRequest.deadline）は SW が表示しているフォームの期限にすぎず、過ぎたら
 *      フォームを捨てて looking に戻り、ロックの取得を続ける（released と同じ扱い。L19）。
 * 6. 受け取るメッセージは、必須項目・値の形・対象のアカウントとジョブ・現在の状態を検査してから使う。
 *    検査の上限は署名器の受理範囲（各文字列 4096 バイトまで）にそろえる。契約外のものは無視する。
 */
import type { Approval, ApprovalRequest } from "../signer/index.ts";

/** 通知のクリックで開く確認ページのパス。 */
export const CONFIRM_PATH = "/confirm";

/** 同じオリジンのページとサービスワーカーの間で使う BroadcastChannel の名前。 */
export const APPROVAL_CHANNEL = "rime-approval";

/** ジョブごとの排他ロックの名前（SW とページが同じ名前を使う）。 */
export function jobLockName(accountId: string, jobId: string): string {
  return `rime-job:${accountId}:${jobId}`;
}

/**
 * 例: `/confirm?account=<64hex>&job=<64hex>&deadline=<秒>`。
 * `deadline` は PushMessage の job の deadline（UNIX 秒）。クエリは公開してよい値だけ。
 */
export function confirmUrl(accountId: string, jobId: string, deadline: number): string {
  const query = new URLSearchParams({
    account: accountId,
    job: jobId,
    deadline: String(deadline),
  });
  return `${CONFIRM_PATH}?${query.toString()}`;
}

/** 確認ページが URL から取り出す値。形式が違えば null。 */
export function parseConfirmQuery(
  query: Pick<URLSearchParams, "get">,
): { accountId: string; jobId: string; deadline: number } | null {
  const accountId = query.get("account") ?? "";
  const jobId = query.get("job") ?? "";
  const deadline = Number(query.get("deadline"));
  const hex32 = /^[0-9a-f]{64}$/u;
  return hex32.test(accountId) &&
    hex32.test(jobId) &&
    Number.isSafeInteger(deadline) &&
    deadline > 0
    ? { accountId, jobId, deadline }
    : null;
}

/** BroadcastChannel で流す全メッセージ。 */
export type ApprovalMessage =
  /** ページ → SW: 保留中の要求の詳細を求める。 */
  | { type: "approval.get"; accountId: string; jobId: string }
  /** SW → ページ: 詳細。`request.deadline` は秒（UNIX 時刻）。 */
  | { type: "approval.pending"; request: ApprovalRequest }
  /** ページ → SW: 利用者の判断。承認の権限は利用者が確認ページで選んだもの。 */
  | { type: "approval.decide"; accountId: string; jobId: string; approval: Approval }
  /** SW → ページ: decide を受け付けた。 */
  | { type: "approval.accepted"; accountId: string; jobId: string }
  /**
   * SW → ページ: SW の待ちが終わったが、ジョブはまだ終わっていない（リースの終わり・SW の再起動の準備など）。
   * ページは今のフォームを捨て、締め切りまでロックの取得を試し続ける。SW はロックを放す前に送る。
   */
  | { type: "approval.released"; accountId: string; jobId: string }
  /**
   * SW → ページ: **ジョブが終わった**ときだけ（decided = 完了、expired = 締め切り、unknown = SW がそのジョブを
   * 知らない）。リースの終わりには使わない（approval.released）。SW はロックを放す前に送る。
   */
  | {
      type: "approval.closed";
      accountId: string;
      jobId: string;
      reason: "unknown" | "expired" | "decided";
    };

export type { Approval, ApprovalRequest };

const HEX32 = /^[0-9a-f]{64}$/u;
const CLOSED_REASONS = new Set(["unknown", "expired", "decided"]);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 署名器（rime-core の NIP-46 パーサー）が受理する、connect の各文字列の上限（バイト）。 */
const MAX_FIELD_BYTES = 4096;
const encoder = new TextEncoder();

function text(value: unknown): value is string | null {
  return (
    value === null || (typeof value === "string" && encoder.encode(value).length <= MAX_FIELD_BYTES)
  );
}

function asText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function closedReason(value: unknown): value is "unknown" | "expired" | "decided" {
  return typeof value === "string" && CLOSED_REASONS.has(value);
}

function parseRequest(value: unknown, ids: { accountId: string; jobId: string }) {
  if (!record(value) || !record(value["request"])) return null;
  const inner = value["request"];
  const metadata = inner["metadata"];
  const deadline = value["deadline"];
  if (
    value["accountId"] !== ids.accountId ||
    value["jobId"] !== ids.jobId ||
    typeof value["client"] !== "string" ||
    !HEX32.test(value["client"]) ||
    typeof deadline !== "number" ||
    !Number.isSafeInteger(deadline) ||
    deadline <= 0 ||
    !text(inner["requestedPermissions"]) ||
    (metadata !== null && !record(metadata)) ||
    (record(metadata) && !["name", "url", "image"].every((key) => text(metadata[key] ?? null)))
  ) {
    return null;
  }
  const meta = record(metadata)
    ? {
        name: asText(metadata["name"]),
        url: asText(metadata["url"]),
        image: asText(metadata["image"]),
      }
    : null;
  return {
    accountId: ids.accountId,
    jobId: ids.jobId,
    client: value["client"],
    deadline,
    request: { metadata: meta, requestedPermissions: asText(inner["requestedPermissions"]) },
  } satisfies ApprovalRequest;
}

/**
 * SW → ページの BroadcastChannel のメッセージを、契約どおりの形・対象 ID だけ通して作り直す。
 * 契約外・別のジョブ・欠けた項目は null（無視する）。ページが受け取る型だけを扱う。
 */
export function parseApprovalMessage(
  data: unknown,
  ids: { accountId: string; jobId: string },
): Extract<
  ApprovalMessage,
  { type: "approval.pending" | "approval.accepted" | "approval.released" | "approval.closed" }
> | null {
  if (!record(data)) return null;
  if (data["type"] === "approval.pending") {
    const request = parseRequest(data["request"], ids);
    return request === null ? null : { type: "approval.pending", request };
  }
  const named = data["accountId"] === ids.accountId && data["jobId"] === ids.jobId;
  if (!named) return null;
  if (data["type"] === "approval.accepted") return { type: "approval.accepted", ...ids };
  if (data["type"] === "approval.released") return { type: "approval.released", ...ids };
  const reason = data["reason"];
  return data["type"] === "approval.closed" && closedReason(reason)
    ? { type: "approval.closed", ...ids, reason }
    : null;
}

/** `rime-account` の知らせ。契約外のものは null。 */
export function parseAccountMessage(data: unknown): AccountMessage | null {
  if (!record(data)) return null;
  const type = data["type"];
  return type === "devices_changed" ||
    type === "enrollment" ||
    type === "sync" ||
    type === "revoked"
    ? { type }
    : null;
}

/**
 * SW → 開いている画面への知らせ（P8 が送り、P9 の画面が受ける）。
 * 受けた画面は GET /v1/devices などを取り直す。届かなくても画面は 30 秒おきと
 * 前面に戻ったときに取り直すので、取りこぼしても壊れない（enrollment の push は捨てられうる）。
 */
export const ACCOUNT_CHANNEL = "rime-account";

export type AccountMessage = { type: "devices_changed" | "enrollment" | "sync" | "revoked" };
