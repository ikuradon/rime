// Every sentence shown on the landing page lives here, so the wording can be
// replaced without touching the markup. `basis` names the section of the design
// docs (docs/architecture.md unless noted) each block is taken from; it is not
// rendered. Do not add a claim here that those sections do not make.

export type Section = {
  id: string;
  heading: string;
  /** Paragraphs, in order. */
  body: readonly string[];
  /** Optional bullet list shown after the paragraphs. */
  items?: readonly string[];
  /** Where the facts come from (not rendered). */
  basis: string;
};

export const TAGLINE = "NIP-46 のリモート署名器。鍵を端末とサーバで半分ずつ持つ。";

export const STATUS = "設計段階・未公開です。まだ使えるサービスではありません。";

/** Shown right under the lead: everything below describes the design, not a shipped feature. */
export const DESIGN_NOTE =
  "このページに書いてあるのは、設計上の動作です。現時点で使える機能の説明ではありません（WebApp は未完成で、復旧キット用のページもまだありません）。";

export const LEAD =
  "Rime は、Nostr の秘密鍵を一か所に置かずに、NIP-46（Nostr Connect）で署名を任せるためのリモート署名器として設計しています。" +
  "鍵は FROST 2-of-2 で端末とサーバに分かれ、サーバだけでは署名も復号もできません。";

export const SECTIONS: readonly Section[] = [
  {
    id: "what",
    heading: "Rime とは",
    body: [
      "各端末とサーバが、鍵の持ち分を一つずつ持ちます（FROST 2-of-2）。Nostr クライアントの署名要求が届くと、サーバは Web Push で端末の WebApp（PWA）を起こし、Service Worker が、利用者が許可した範囲の要求に自動で署名します。端末は権限に応じて、要求を拒否したり、利用者に確認したりします。",
      "要求の内容は端末が読んで、署名してよいかを端末が決めます。サーバはその判断に加わりません。",
    ],
    basis: "README.md 冒頭、1 章 部品と信頼境界、4.4.1",
  },
  {
    id: "server-blind",
    heading: "サーバは要求を読めない",
    body: [
      "NIP-46 の通信に使う鍵も、持ち分に分かれています。クライアントの要求は NIP-44 で暗号化されているので、サーバ単独では復号できず、応答に署名することもできません。",
      "サーバがするのは、要求を受け取って端末に届け、端末が決めた応答に自分の持ち分を足して Relay に出すことです。要求や応答の中身は知りません。",
      "利用者のイベントに署名するとき、サーバに渡すのはイベント本文ではなくイベントの ID だけです。",
    ],
    basis: "0 章、4.4.2、9.2 (a)",
  },
  {
    id: "devices",
    heading: "複数の端末で使う",
    body: [
      "署名要求が来ると、アカウントの全端末が起こされ、先に処理を引き受けた 1 台が処理します。どの端末が先でも同じ判断になるよう、許可した内容は端末間で同期します。",
      "端末を足すときは、新しい端末が QR を出し、既存の端末が確認して承認します。QR はサーバを通りません。失った端末は別の端末から失効させられます。",
    ],
    basis: "4.4.1、4.5、4.6、9.2 (b)",
  },
  {
    id: "recovery",
    heading: "全端末を失ったとき",
    body: [
      "あらかじめ作っておく復旧キット（ファイル）から、新しい端末に引き継げます。",
      "キットも失うと、キットからの引き継ぎはできません。サーバは鍵の半分しか持っていないからです。",
      "ただし、nsec を取り込んで作った鍵で、元の nsec が手元に残っている場合は、nsec を持っている証明で新しいアカウントに移管する設計があります。取り込んでいない鍵や、nsec がない場合にはこの経路はありません。",
    ],
    basis: "1 章 鍵と秘密の表、4.2（全端末を失った所有者の再登録・移管）、4.7、9.2 (c)",
  },
  {
    id: "assumptions",
    heading: "守るもの、守らないもの",
    body: [
      "守るもの: 正規の手順で作った鍵から、サーバ単独で完全な鍵や端末の持ち分を得る方法はありません。サーバが嘘をついても、端末は自分で決めた内容にしか署名しません。",
      "ただし、これには前提と例外があります。",
    ],
    items: [
      "端末に配られるコード（WebApp・Service Worker・wasm）が信頼できることが前提です。配布元が侵害されれば、端末に保存した秘密は漏れます。",
      "既存の nsec を取り込む間だけは、端末に完全な鍵があります。このとき、サーバは自分の持ち分と署名するイベントの ID を見ます。",
      "サーバは、どのクライアントがいつ要求したかを知ります。暗号化の処理（NIP-04/44）では、相手の公開鍵も知ります。",
      "端末が一台も応答しないと、サーバはクライアントにエラーも返せません。クライアントはタイムアウトで知ります。",
      "悪意あるサーバは、自分で作った新しいクライアントになりすませます。そのため、未知のクライアントの接続は利用者の承認が必要です。",
    ],
    basis: "0 章、4.4.2、1 章 信頼の前提（保証の前提と例外）、4.7、5 章",
  },
  {
    id: "status",
    heading: "いまの状態",
    body: [
      "Rime は設計段階で、公開されたサービスはありません。設計の詳細はリポジトリの docs にあります。このページの内容は、そこにある設計を平易に書き直したものです。",
    ],
    basis: "README.md、docs/architecture.md 全体",
  },
];

export const FOOTER = "Rime — 設計段階";
