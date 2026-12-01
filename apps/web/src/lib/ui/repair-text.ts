// F9 の画面の文（docs/i6-log-repair.md「L73 の画面」と、PR #154 の L129 の「利用者に見えるもの」）。
// 確かめた事実だけを言う（L73）。通知・503・一般の 403 だけでは、失効・終了・完了を言い切らない。

/** オーナーが承認した利用者への説明（N10 の補足を含む）。 */
export const REPAIR_OWNER_NOTICE =
  "復旧する範囲で記録を書いた端末、書込みを委ねた端末と、その間にそこから追加された端末・キットは、一覧で確認してから使えなくします。" +
  "対象のキットは通常の 72 時間を待たずに使えなくなるため、有効なキットを手に入れた他人が範囲を早めて申告すると、その範囲で正しく追加されたキットもすぐに使えなくされることがあります。" +
  "記録の読み取りを厳しくする更新を出した後は、それより前の記録で止まったアカウントをこの方法では復旧できません。" +
  "その範囲より前に作った別のキットが無いと、そのアカウントを取り戻せないことがあります。";

export const REPAIR_STOPPED =
  "アプリの許可を確認できなかったため、署名と設定の変更を止めています。";
export const REPAIR_UNUSABLE = "このキットや記録では、復旧に必要な条件を確認できていません。";
export const REPAIR_KIT_TARGET = "このキットは、今回の失効の対象に含まれることを確認しました。";
export const REPAIR_READABLE =
  "更新すると読める記録でした。アプリを更新して履歴をもう一度読み直してください。";
export const REPAIR_SERIES =
  "この記録より後に読み取りの規則が変わったため、この方法での復旧はできません。署名と設定の変更は止めています。";
export const REPAIR_CONFIRM_TARGETS =
  "一覧の端末とキットを失効させます。対象のキットはすぐ使えなくなります。";
export const REPAIR_CONFIRM_SELF =
  "判定の見落としや不具合で、自分の端末も一覧に含まれることがあります。";
export const REPAIR_CONFIRM_FINAL =
  "確定した失効は戻せません。失効させた端末は、後で登録し直せます。";
export const REPAIR_REVOKED = "一覧の失効を確認しました。復旧の完了はまだ確認できていません。";
export const REPAIR_REVOKE_UNKNOWN = "失効をまだ確認できていません。";
/** 同じ回の失効の要求を、前の読み込みや別のタブで同意の後に保存している（送ったかは照合で確かめる）。同じ要求で確定を照合する。 */
export const REPAIR_REVOKE_STORED =
  "この回の失効の要求は、前に同意して保存しています。同じ要求で失効を確かめます。";
export const REPAIR_EXPIRED_KITS =
  "予約時刻を過ぎたキットは使えなくなりました。同じ復旧を続けます。";
export const REPAIR_ENDED =
  "この回は終了しました。履歴の確認が終わるまで署名と設定の変更は止めています。";
export const REPAIR_DONE =
  "この端末で復旧できました。端末一覧で見覚えのない端末がないか確かめ、アプリの許可を確認し直してください。";
/** L129: N が公開の結果を確かめられない（同じ再送が 503）。 */
export const REPAIR_UNCONFIRMED =
  "復旧の最後の確定を、まだ確認できていません。このブラウザとキットのファイルはそのまま保ってください。しばらく待ってから確認し直してください。";
/** L129: 上の状態を、その端末が初めて観測してから 30 分以上。 */
export const REPAIR_OVERDUE =
  "30 分以上、確定を確認できていません。サーバーの運営者に連絡してください。";
/** L129: 上の状態の 30 分（端末自身が測る）。 */
export const REPAIR_OVERDUE_MS = 30 * 60 * 1000;

export function repairStarted(count: number): string {
  return `アカウントの復旧が始まりました。失効対象は端末とキットを合わせて ${count} 件です。心当たりがない場合は、端末一覧で復旧の状況を確認してください。`;
}

/** 一覧で回と件数を照合したとき（L129 の「一覧に件数があり、ログの読取りが 503」の行と同じ文）。 */
export function repairInProgress(count: number): string {
  return `アカウントの復旧が進行中です。失効対象は ${count} 件です。記録をまだ確認できないため、署名と設定の変更は止めたままです。`;
}

/** 心当たりがない場合の案内（T の外の適格なキットで、期限内・公開の前に中止できる）。 */
export const REPAIR_CANCEL_GUIDE =
  "心当たりがない場合は、この復旧の範囲より前に作った有効な復旧キットを、復旧キットのページで開いてください。期限内で、最後の公開の前なら、この復旧を中止できます。";

export function repairReservation(at: number): string {
  return `このキットは ${new Date(at * 1000).toLocaleString("ja-JP")} に使えなくなる予定です。まだ有効なら、失効の予約を取り消せます。`;
}

/** 別のキットが回を占有していると照会できたとき（キットの画面）。 */
export function repairOccupied(count: number): string {
  return `別のキットでアカウントの復旧が進行中です。失効対象は端末とキットを合わせて ${count} 件です。心当たりがない場合は、このキットでこの復旧を中止できます。`;
}
