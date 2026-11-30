import { redirect } from "@sveltejs/kit";

// 古い URL（docs/ui-sheets.md 3.5・3.2 の「古い URL」の行）: 接続はシートに移った。`/clients?sheet=connect` に
// 置き換える（起動の `enter` では履歴の項目を置き換え、アプリの中のリンクでは `/connect` の項目を積まない）。
// 問い合わせとハッシュは引き継がない（シートの URL に入れるのは種類だけ。3.1）。
export function load(): never {
  redirect(307, "/clients?sheet=connect");
}
