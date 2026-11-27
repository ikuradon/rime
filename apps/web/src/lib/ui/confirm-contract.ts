/**
 * 確認ページの契約（P8 の通知・サービスワーカーと P9 の確認ページが共有する）。
 *
 * 流れ:
 * 1. ロック画面の通知は一般の文言だけ（詳細・クライアント名・権限は載せない）。
 *    クリックで {@link confirmUrl} の URL を開く。auth_url は使わない。
 * 2. 確認ページ（/confirm）は URL の account と job だけを受け取る。秘密・要求の中身は URL に載せない。
 *    ページ自身は job を claim しない（リースは署名器だけが持つ）。
 * 3. 保留中の要求の詳細は、サービスワーカーが保持している ApprovalRequest（lib/signer の
 *    `approve(notice, signal)` に渡されたもの）を、BroadcastChannel {@link APPROVAL_CHANNEL} 経由で
 *    ページが取り寄せる。
 * 4. ページは詳細（クライアント鍵・名前・URL・要求権限・残り時間）を見せ、
 *    承認なら利用者が選んだ Permissions を、拒否なら deny を {@link ApprovalMessage} の decide で返す。
 *    サービスワーカーは `approve` の Promise を `Approval` で解決する（承認: `{kind:"allow",permissions}`、
 *    拒否: `{kind:"deny"}`）。ページはそれ以外に署名器を呼ばない。
 * 5. 締め切りまたはリース終了（approve の signal が abort）では、サービスワーカーが `closed` を送る。
 *    ページは「この要求はすでに終了しました」と表示し、ボタンを無効にする。
 * 6. iPhone では SW が承認待ちの間に止められうる。そこでジョブごとに Web Locks の排他
 *    {@link jobLockName} を使い、ジョブを処理する側（SW またはページ）だけが進む:
 *    - SW は job を処理する間 `navigator.locks.request(jobLockName(...), {ifAvailable: true}, …)` で
 *      ロックを保持する。取れなければ（すでにページが処理中なら）そのジョブは処理しない。
 *    - ページは同じ名前を `{ifAvailable: true}` で要求する。取れたら SW はいない（または止められた）
 *      ので、ページ自身が lib/signer の `Signer.handlePush({type:"job", …})` で同じジョブを
 *      claim し直し（同じ端末のリース再取得は設計書 4.4.3 で可）、ページの承認フォームを
 *      `approve` コールバックとして、判断の記録から応答までを進める。ロックは処理が終わるまで保持する。
 *      取れなければ SW が処理中なので、ページは approval.get を繰り返して pending を待つ。
 *    - 締め切り（URL の deadline）を過ぎていれば、どちらの経路でも「終了済み」。
 */
import type { Approval, ApprovalRequest } from "../signer/index.ts";

/** 通知のクリックで開く確認ページのパス。 */
export const CONFIRM_PATH = "/confirm";

/** 同じオリジンのページとサービスワーカーの間で使う BroadcastChannel の名前。 */
export const APPROVAL_CHANNEL = "rime-approval";

/** ページが `pending` を待つ時間。これを過ぎたら「すでに終了」と見なす。 */
export const APPROVAL_LOOKUP_MS = 3000;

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
  /** SW → ページ: 保留がない・締め切り・リース終了・すでに判断済み。 */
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

function text(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && value.length <= 2048);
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
  { type: "approval.pending" | "approval.accepted" | "approval.closed" }
> | null {
  if (!record(data)) return null;
  if (data["type"] === "approval.pending") {
    const request = parseRequest(data["request"], ids);
    return request === null ? null : { type: "approval.pending", request };
  }
  const named = data["accountId"] === ids.accountId && data["jobId"] === ids.jobId;
  if (!named) return null;
  if (data["type"] === "approval.accepted") return { type: "approval.accepted", ...ids };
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
