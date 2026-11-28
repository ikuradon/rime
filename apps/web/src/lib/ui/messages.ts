import { ApiFailure, type ClientErrorCode } from "../api/index.ts";
import { permissionLogUpdateMessage, updateRequired } from "../sync/wire.ts";
import { RetainedLost } from "../account/recipient.ts";
import { OfferStopped, OfferWaiting } from "../pairing/offer.ts";
import { PairingLockError } from "../pairing/lock.ts";
import { TrialClosed } from "../pairing/trial.ts";
import { PairingStartError } from "../storage/index.ts";

const texts: Partial<Record<ClientErrorCode, string>> = {
  bad_request: "サーバーが要求を受け付けませんでした。内容を確かめてやり直してください。",
  unauthorized: "この端末の認証に失敗しました。時計のずれか、端末が失効している可能性があります。",
  forbidden: "この操作は許されていません。端末が失効しているか、権限がありません。",
  not_found: "対象が見つかりません。期限が切れたか、すでに片付いています。",
  conflict: "ほかの操作と重なりました。一覧を更新して、もう一度試してください。",
  registration_closed: "このサーバーは新しいアカウントの登録を受け付けていません。",
  invite_invalid: "招待コードが正しくないか、すでに使われたか、期限が切れています。",
  enrollment_closed: "登録の期限が切れたか、取り消されました。最初からやり直してください。",
  key_in_use: "この鍵はすでに別のアカウントで使われています。",
  check_failed: "保存の確認に失敗しました。このブラウザに保存できているか確かめてください。",
  lease_lost: "処理の権利を失いました。もう一度開いてください。",
  job_closed: "この要求はすでに終了しています。",
  rate_limited: "短い間に操作が多すぎます。しばらくしてからやり直してください。",
  unavailable: "サーバーに接続できません。接続を確認して、もう一度試してください。",
  network: "サーバーに接続できません。接続を確認して、もう一度試してください。",
  internal: "サーバーで問題が起きました。しばらくしてからやり直してください。",
  invalid_response: "サーバーの応答を確認できませんでした。時間をおいてやり直してください。",
  invalid_request: "入力の形式が正しくありません。",
  body_too_large: "送る内容が大きすぎます。",
  signing_failed: "要求の署名に失敗しました。",
  storage_failed: "このブラウザにデータを保存、または読み出せませんでした。",
};

function startRefused(error: PairingStartError): string {
  switch (error.code) {
    case "budget_exhausted": {
      const at =
        error.retryAt === undefined
          ? ""
          : `（${new Date(error.retryAt).toLocaleString("ja-JP")} 以降）`;
      return `絵文字で照合する試行は、24 時間に 3 回までです。上限に達しました。しばらくしてからやり直してください${at}。`;
    }
    case "clock_rewound":
      return "この端末の時計が戻っているため、絵文字での照合を始められません。時計を確かめてください。";
    case "sid_reused":
      return "この照合コードはすでに使われています。新しい端末で新しいコードを作ってください。";
    case "history_full":
    case "storage_failed":
      break;
  }
  return "このブラウザに試行の記録を残せないため、絵文字での照合を始められません。";
}

const OFFER_STOPPED: Record<OfferStopped["reason"], string> = {
  pending: "相手の端末に、まだ片付いていない登録があります。しばらくしてからやり直してください。",
  "record-missing":
    "相手の端末の状態をこの端末の記録と照らせませんでした。新しい端末で最初からやり直してください。",
  conflicting: "相手の端末の状態が想定と違います。新しい端末で最初からやり直してください。",
  revoked: "相手の端末はすでに失効しています。",
  "retained-lost":
    "先に保存した署名の鍵（A）が使えなくなりました。新しい端末で最初からやり直してください。",
};

/** 利用者に見せる文。秘密や内部の詳細は含めない。 */
export function describeError(error: unknown): string {
  if (error === updateRequired) return permissionLogUpdateMessage;
  if (error instanceof PairingLockError) {
    return error.reason === "busy"
      ? "別のタブで端末を追加しています。そのタブで終えるか、取り消してください。"
      : "このブラウザでは端末の追加を安全に始められません（タブ間の排他が使えません）。";
  }
  if (error instanceof PairingStartError) return startRefused(error);
  if (error instanceof OfferWaiting) {
    return "前回の追加の結果がまだ確認できません。最大 16 分ほど待ってから、もう一度試してください。";
  }
  if (error instanceof OfferStopped) return OFFER_STOPPED[error.reason];
  if (error instanceof RetainedLost) {
    return "先に保存した署名の鍵（A）が使えなくなりました。この追加は終了しました。最初からやり直してください。";
  }
  if (error instanceof TrialClosed) return "この試行は閉じられました。最初からやり直してください。";
  if (error instanceof ApiFailure) {
    return texts[error.code] ?? "予期しない問題が起きました。";
  }
  // 型の名前だけを添える（内容には秘密が混ざりうるので出さない）。
  const kind = error instanceof Error ? `（${error.name}）` : "";
  return `予期しない問題が起きました${kind}。もう一度試してください。`;
}

export function failureCode(error: unknown): ClientErrorCode | undefined {
  return error instanceof ApiFailure ? error.code : undefined;
}
