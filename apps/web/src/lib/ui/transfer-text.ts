/**
 * nsec の移管の説明の文言。根拠は docs/architecture.md の 4.2（アカウント作成と最初の鍵）と docs/nsec-import.md の 2 章。
 * 表示だけで、移管の手続きそのもの（`lib/account/transfer.ts`・登録画面）は変えない。
 */

/** 4.2 の「取り込みの前に表示する案内」と同じ文。 */
export const TRANSFER_RANGE = {
  title: "nsec で戻せるのは、あなたの npub の鍵だけです",
  body: "以前の bunker URI、接続済みのクライアント、許可した操作を戻すには復旧キットが必要です。キットがない場合はクライアントをつなぎ直し、権限を設定し直してください。",
} as const;

/** 移管の流れ。4.2 の確定（72 時間・取り消し・旧アカウントの A の組の失効）に合わせる。 */
export interface TransferStep {
  title: string;
  detail: string;
  state: "todo";
}

export const TRANSFER_STEPS: readonly TransferStep[] = [
  {
    title: "証明を送る",
    detail: "nsec を持っていることを、この端末が証明します。nsec そのものはサーバに送りません。",
    state: "todo",
  },
  {
    title: "72 時間待つ",
    detail:
      "元のアカウントに使える端末があるときだけです。その間は、元の端末から取り消せます。取り消されると移管は止まり、元のアカウントは何も失いません。",
    state: "todo",
  },
  {
    title: "移管が確定する",
    detail:
      "この鍵は、新しいアカウントのものになります。元のアカウントの、この鍵の端末はすべて失効します。元のアカウントの接続用の鍵（B）とほかのデータは残ります。確定の予定から 24 時間以内に確定できなかったときは期限切れになり、元のアカウントは何も失いません。",
    state: "todo",
  },
];

/** 4.2 の「nsec を知る人は誰でも移管を求められる」。 */
export const TRANSFER_DANGER = {
  title: "nsec を知っている人は、だれでも移管を求められます",
  body: "取り消せる 72 時間が、唯一の防御です。元の持ち主も nsec を持っているなら、鍵はすでに漏れています。新しい鍵への乗り換えをおすすめします。",
} as const;

/** docs/nsec-import.md 2 章の取り込みの限界。 */
export const TRANSFER_LIMIT = {
  title: "取り込む前の nsec を知っている人は、そのあとも署名できます",
  body: "この nsec を入れたことのあるアプリ・端末・メモは、取り込み後も同じ鍵で署名でき、暗号文も（過去も未来も）読めます。Rime の失効や端末の管理は、その人たちには効きません。取り込んだあとは、ほかのアプリ・保管場所から nsec を消してください（Rime はそれを確かめられません）。",
} as const;
