/**
 * 確認ページの契約（P8 の通知・サービスワーカーと P9 の確認ページが共有する。状態表 v2、docs/architecture.md 5 章）。
 *
 * **ジョブを処理するのは常に SW だけ**。確認ページは判断を SW に渡すだけで、ジョブの手順（claim・steps・complete・
 * release）も Web Lock も持たない。ページがサーバに送るのは、状態を見る `GET /v1/jobs/{id}/outcome` だけ。
 * SW が止められたら、サーバの再配送（リースの満了の 30 秒の後の push）で SW が起き直して確認をやり直す
 * （iPhone では確認が最大 30 秒ほど遅れうる。ジョブの締め切り 120 秒の中）。
 *
 * 1. ロック画面の通知は一般の文言だけ。クリックで {@link confirmUrl}（`/confirm?account=&job=&deadline=<UNIX 秒>`）を開く。
 *    auth_url は使わない。URL は公開してよい値だけ。`deadline` はジョブの締め切りで、補正した API の時刻で比べる。
 * 2. 同一オリジンの IndexedDB（更新前のページとの互換用に BroadcastChannel {@link APPROVAL_CHANNEL} も使う）:
 *    - ページ → SW: `approval.get`（開いたとき・待っている間）、`approval.decide{attempt, approval}`。
 *    - SW → ページ: `approval.pending{request, attempt}`、`approval.accepted{attempt}`（**署名器が判断を受け取った後**だけ）、
 *      `approval.released{attempt}`（SW の待ちが終わったがジョブは開いている。リースの終わり・ask の期限）、
 *      `approval.closed{reason: decided|expired}`（**ジョブの終わり**だけ）。
 *    - `attempt` は SW の一回の試行（claim のリース）を識別する文字列。ページは今のフォームの attempt と合わない
 *      accepted / released で状態を変えず、新しい `pending` は新しいフォームとして受ける（再配送で来た確認をやり直せる）。
 *    - SW は released / closed を、ジョブのロックを放す**前**に送る。放した後、その試行は何も送らない。
 *      SW が知らないジョブの `get`・`decide` には答えない。
 * 3. ページは `accepted` を受けた後も、`closed` か `outcome` が completed/closed になるまで見続け、成功の表示は完了まで
 *    出さない。`accepted` が一定時間来ない `decide` は、成功と見なさず `waiting` に戻る。
 * 4. 受け取るメッセージは、必須項目・値の形・対象のアカウントとジョブ・現在の状態を検査してから使う。文字列は署名器の受理範囲
 *    （各 4096 バイトまで）にそろえる。契約外のものは無視する。
 * 5. `jobLockName` は **SW だけ**がジョブの処理の間に使う排他の名前。ページは使わない。
 */
import type { Approval, ApprovalRequest } from "../signer/index.ts";
import { isPermissions } from "../sync/wire.ts";

/** 通知のクリックで開く確認ページのパス。 */
export const CONFIRM_PATH = "/confirm";

/** 同じオリジンのページとサービスワーカーの間で使う BroadcastChannel の名前。 */
export const APPROVAL_CHANNEL = "rime-approval";

/** ジョブごとの排他ロックの名前（SW だけが、ジョブの処理の間に使う）。 */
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
  const digits = query.get("deadline");
  if (digits === null || /[^0-9]/u.test(digits)) return null;
  const deadline = Number(digits);
  const hex32 = /^[0-9a-f]{64}$/u;
  return hex32.test(accountId) &&
    hex32.test(jobId) &&
    Number.isSafeInteger(deadline) &&
    deadline > 0
    ? { accountId, jobId, deadline }
    : null;
}

export const CONFIRM_NAVIGATION = "rime.navigate";
export const CONFIRM_ROUTE = "rime.confirm-route";
export const CONFIRM_WAKE = "rime.confirm-wake";
export const CONFIRM_CLICK_CHANNEL = "rime-confirm-click";

export interface ConfirmationClickMessage {
  type: typeof CONFIRM_NAVIGATION;
  url: string;
  attempt: string;
}

export function confirmationWakeAttempt(data: unknown): string | undefined {
  return data !== null &&
    typeof data === "object" &&
    "type" in data &&
    data.type === CONFIRM_WAKE &&
    "attempt" in data &&
    typeof data.attempt === "string"
    ? data.attempt
    : undefined;
}

/** 通知と SW のメッセージからは、同じオリジンの確認リンクだけを受け付ける。 */
export function confirmationTarget(path: unknown, origin: string): URL | null {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) return null;
  try {
    const url = new URL(path, origin);
    if (url.origin !== origin || url.pathname !== CONFIRM_PATH) return null;
    const query = parseConfirmQuery(url.searchParams);
    return query === null
      ? null
      : new URL(confirmUrl(query.accountId, query.jobId, query.deadline), origin);
  } catch {
    return null;
  }
}

/** 共有確認の表示先はジョブで決まる。URL の期限は outcome を読むための目印。 */
export function sameSharedConfirmation(href: string, target: URL): boolean {
  if (target.pathname !== CONFIRM_PATH) return false;
  try {
    const current = new URL(href);
    if (current.origin !== target.origin || current.pathname !== CONFIRM_PATH) return false;
    const shown = parseConfirmQuery(current.searchParams);
    const requested = parseConfirmQuery(target.searchParams);
    return (
      shown !== null &&
      requested !== null &&
      shown.accountId === requested.accountId &&
      shown.jobId === requested.jobId
    );
  } catch {
    return false;
  }
}

/** ページと SW が使う全メッセージ。 */
export type ApprovalMessage =
  /** ページ → SW: 保留中の要求の詳細を求める。 */
  | { type: "approval.get"; accountId: string; jobId: string }
  /** SW → ページ: 詳細と、この試行の識別子。`request.deadline`（ask の期限）は SW のフォームの期限。 */
  | { type: "approval.pending"; request: ApprovalRequest; attempt: string }
  /** ページ → SW: 利用者の判断。attempt は今表示しているフォームのもの。 */
  | {
      type: "approval.decide";
      accountId: string;
      jobId: string;
      attempt: string;
      approval: Approval;
    }
  /** SW → ページ: 判断を署名器の待ちに渡した（この後に限る）。採用されるとは限らず、受け付けた後でも再入力が要ることがある。 */
  | { type: "approval.accepted"; accountId: string; jobId: string; attempt: string }
  /** SW → ページ: SW の待ちが終わったが、ジョブはまだ開いている。ロックを放す前に送る。 */
  | { type: "approval.released"; accountId: string; jobId: string; attempt: string }
  /** SW → ページ: ジョブが終わった（decided = 完了、expired = 締め切り）。ロックを放す前に送る。 */
  | {
      type: "approval.closed";
      accountId: string;
      jobId: string;
      reason: "expired" | "decided";
    };

export type { Approval, ApprovalRequest };

const HEX32 = /^[0-9a-f]{64}$/u;
const CLOSED_REASONS = new Set(["expired", "decided"]);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Match the permission log's validation and copy only the decision fields. */
export function parseApproval(value: unknown): Approval | null {
  if (!record(value)) return null;
  if (value["kind"] === "deny") return { kind: "deny" };
  const granted = value["permissions"];
  if (value["kind"] !== "allow" || !isPermissions(granted)) return null;
  return {
    kind: "allow",
    permissions: {
      methods: [...granted.methods],
      kinds: granted.kinds.map(({ from, to }) => ({ from, to })),
    },
  };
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

function closedReason(value: unknown): value is "expired" | "decided" {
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
 * SW → ページのメッセージを、契約どおりの形・対象 ID だけ通して作り直す。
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
  const attempt = data["attempt"];
  const hasAttempt = typeof attempt === "string" && attempt.length > 0 && attempt.length <= 128;
  if (data["type"] === "approval.pending") {
    const request = parseRequest(data["request"], ids);
    return request === null || !hasAttempt ? null : { type: "approval.pending", request, attempt };
  }
  const named = data["accountId"] === ids.accountId && data["jobId"] === ids.jobId;
  if (!named) return null;
  if (data["type"] === "approval.accepted" && hasAttempt)
    return { type: "approval.accepted", ...ids, attempt };
  if (data["type"] === "approval.released" && hasAttempt)
    return { type: "approval.released", ...ids, attempt };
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
