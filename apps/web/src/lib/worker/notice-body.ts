import { burstWarning } from "../signer/shared-proposal.ts";
import { isHttpMethod, isZapAmount } from "../sync/policy-display.ts";
import { normalizeHttpUrl, query } from "../sync/scope.ts";
import type { ApprovalDisplay } from "../sync/shared-types.ts";
import type { Pairing } from "../sync/types.ts";
import { shortKey, toMeta, unverifiedText } from "../ui/client-meta.ts";
import { scopeText } from "../ui/scope-text.ts";
import { NOTICE_ASK } from "./notice.ts";

/** Only the two allowlisted kind-specific summaries are projected to the lock screen. */
function detail(display: ApprovalDisplay): string | undefined {
  const { eventKind, summary, method } = display;
  if (method !== "sign_event") return undefined;
  if (display.signDetail?.type === "http" && eventKind === 27235)
    return httpText(display.signDetail.method, display.signDetail.url);
  if (display.signDetail?.type === "zap" && eventKind === 9734)
    return zapText(
      display.signDetail.amount === null ? "金額の申告なし" : `${display.signDetail.amount} msat`,
      display.signDetail.peer,
    );
  if (summary === undefined) return undefined;
  const suffix = ` · ${burstWarning}`;
  const base = summary.endsWith(suffix) ? summary.slice(0, -suffix.length) : summary;
  if (eventKind === 27235) {
    const match = /^kind 27235 · イベント ID [0-9a-f]{64} · ([^ ]+) (.+)$/u.exec(base);
    const [, httpMethod, raw] = match ?? [];
    return httpText(httpMethod, raw);
  }
  if (eventKind === 9734) {
    const match =
      /^kind 9734 · イベント ID [0-9a-f]{64} · (金額の申告なし|[0-9]+ msat) · 相手 ([0-9a-f]{64})$/u.exec(
        base,
      );
    const [, amount, peer] = match ?? [];
    return zapText(amount, peer);
  }
  return undefined;
}

function httpText(method: unknown, raw: unknown): string | undefined {
  const url = normalizeHttpUrl(raw);
  if (!isHttpMethod(method) || url === null) return undefined;
  const path = Array.from(url.pathname);
  const visiblePath =
    path.length <= 64 ? url.pathname : path.slice(0, 32).join("") + "…" + path.slice(-31).join("");
  return `${method} ${url.origin}${visiblePath}${query(url) ? "?…" : ""}`;
}

function zapText(amount: string | undefined, peer: string | undefined): string | undefined {
  if (peer === undefined || amount === undefined || !/^[0-9a-f]{64}$/u.test(peer)) return undefined;
  if (
    amount !== "金額の申告なし" &&
    (!amount.endsWith(" msat") || !isZapAmount(amount.slice(0, -5)))
  )
    return undefined;
  return `${amount} · 相手 ${shortKey(peer)}`;
}

function operationLabel(method: string): string {
  switch (method) {
    case "sign_event":
      return "署名";
    case "nip04_encrypt":
    case "nip44_encrypt":
      return "暗号化";
    case "nip04_decrypt":
    case "nip44_decrypt":
      return "復号";
    case "connect":
      return "接続";
    default:
      return "要求";
  }
}

function claimedApp({ clientMetadata: meta }: ApprovalDisplay, client: string): string {
  return meta === null || meta === undefined
    ? shortKey(client)
    : unverifiedText(toMeta(meta.name, meta.host === null ? null : `https://${meta.host}`), client);
}

/** bunker URI でつながった後の知らせ。つなぐ範囲は URI を作る前に選んであるので、承認は求めない。 */
export function pairingNoticeBody(
  details: boolean,
  { client, display, permissions }: Pick<Pairing, "client" | "display" | "permissions">,
): string {
  if (!details) return "アプリがつながりました。開いて確かめてください";
  const app = display === undefined ? shortKey(client) : claimedApp(display, client);
  return `${app} がつながりました · ${scopeText(permissions)} · 切断はここから`;
}

export function sharedNoticeBody(
  details: boolean,
  automatic: boolean,
  client?: string,
  display?: ApprovalDisplay,
): string {
  if (!details || display === undefined || client === undefined)
    return automatic ? "要求を自動処理しました" : NOTICE_ASK;
  const app = claimedApp(display, client);
  const status = automatic ? "を自動処理しました" : "の承認が必要です";
  const extra = detail(display);
  return `${app} · ${operationLabel(display.method)}${status}${extra === undefined ? "" : ` · ${extra}`}`;
}
