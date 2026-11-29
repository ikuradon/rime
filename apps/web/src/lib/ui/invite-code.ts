// 登録の招待コード。サーバが `rime-server invite create` で発行する値は、32 バイトの乱数の
// 小文字 hex（64 文字、rime-api の Hex32）。サーバは受け取った文字列の hash を照合するだけなので、
// 画面の入力欄は空でなければ何でも受けるが、QR から読んだ値はこの形のものだけを欄に入れる。
// 別用途の QR（nostrconnect://・bunker://・rime-pair: など）や、改行・タブ・制御・ゼロ幅・長すぎる
// 文字列は形が合わず拒否される。正規化（大文字の小文字化など）はしない。コードは別の値になるため。
const INVITE_CODE = /^[0-9a-f]{64}$/u;
// QR の原文の禁止文字: 制御文字（CR・LF・タブを含む）、ゼロ幅・方向制御・BOM。
// 前後でも内側でも、trim の前に原文で見る（trim が落とす CR/LF・BOM を黙って受けない）。
const FORBIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
// 長すぎる入力を正規表現に渡さない上限。
const MAX_SCANNED_LENGTH = 256;

/** QR の文字列が招待コードなら、その値。違えば undefined。許すのは前後の半角スペースだけ。内容は返さず、記録もしない。 */
export function scannedInviteCode(text: string): string | undefined {
  if (text.length > MAX_SCANNED_LENGTH || FORBIDDEN.test(text)) return undefined;
  const code = text.replaceAll(/^ +| +$/gu, "");
  return INVITE_CODE.test(code) ? code : undefined;
}
