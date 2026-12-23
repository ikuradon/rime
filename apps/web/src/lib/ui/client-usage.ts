import type { HistoryCandidate, SharedState } from "../sync/shared-types.ts";

/** 「最後に使った日時」（5.6）。端末の記録にある、許可して処理した新規の署名・暗号の最大時刻と、そのメソッド。 */
export interface LastUsed {
  at: number;
  method: string;
  eventKind?: number;
}

/** 数える操作（5.6: 署名・暗号化・復号）。connect・ping・get_public_key・switch_relays などの制御は数えない。 */
const USES = new Set([
  "sign_event",
  "nip44_encrypt",
  "nip44_decrypt",
  "nip04_encrypt",
  "nip04_decrypt",
]);

/**
 * 端末の記録から分かる範囲だけ。再公開・拒否・失敗を除く。確定の要約（`history`）は世代交代のときにしか作られないので、
 * その後の利用は候補から読む。候補は、アプリの要求を受けて応答を作った端末が書くので、アプリが実際に使ったことの証拠になる。
 * サーバが応答を受け付けたかは問わない（それを一覧に出すのは「履歴」）。
 */
export function lastUsedOf(
  shared: Pick<SharedState, "history" | "historyCandidates"> | undefined,
): Map<string, LastUsed> {
  const last = new Map<string, LastUsed>();
  if (shared === undefined) return last;
  const uses = new Map<string, { at: number; record: HistoryCandidate }>();
  // 許可が途中で狭まった要求は、成功の候補のあとにエラーの候補を書く。記録の順に、あとのものを採る。
  const candidates = [...shared.historyCandidates.values()].toSorted(
    (a, b) => a.originSeq - b.originSeq,
  );
  for (const { record, createdAt } of candidates) uses.set(record.jobId, { at: createdAt, record });
  for (const [job, { record, occurredAt }] of shared.history) {
    if (record.kind === "job_history") uses.set(job, { at: occurredAt, record });
    else uses.delete(job);
  }
  for (const { at, record } of uses.values()) {
    const { method, eventKind } = record.display;
    if (record.result !== "ok" || record.mode === "replay" || !USES.has(method)) continue;
    const previous = last.get(record.client);
    if (previous !== undefined && previous.at >= at) continue;
    last.set(record.client, { at, method, ...(eventKind === undefined ? {} : { eventKind }) });
  }
  return last;
}
