/**
 * 署名器の処理の段階。値（ID・内容・鍵・時刻）を持たない通知で、観測が所要時間と状態を測るためだけに使う。
 * 呼び出しは処理の流れを変えない（観測の例外は握りつぶす）。ジョブ ID は観測の側でメモリ上の相関にだけ使い、送らない。
 */
export type JobStage =
  /** claim に成功した。 */
  | "claimed"
  /** 承認待ちの再開（承認後の claim、または承認の確定後）。 */
  | "resumed"
  /** 承認が要る（同じ処理の中で承認を待つ）。 */
  | "approval_requested"
  /** 承認待ちを保存して、この処理は終わる（shared）。 */
  | "deferred"
  | "signing"
  | "signed"
  /** サーバーへの complete（または republish）が済んだ。 */
  | "completed"
  /** ジョブを手放した、または別の端末・期限で処理しなかった。 */
  | "released"
  /** 想定外の失敗（例外は呼び出し元へそのまま出る）。 */
  | "failed";

export type StageNotifier = (stage: JobStage, jobId: string) => void;

export function notify(
  options: { readonly stage?: StageNotifier | undefined },
  stage: JobStage,
  jobId: string,
): void {
  try {
    options.stage?.(stage, jobId);
  } catch {
    // 観測の失敗で署名の処理を止めない。
  }
}
