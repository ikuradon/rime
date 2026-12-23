// API の origin と、ページの origin を分ける。API の origin は、要求の署名・招待コード・照合コード・キットのファイル・
// 保存の見出しに刻まれる名前。ビルドの設定（`PUBLIC_RIME_API_ORIGIN`）だけから決まり、URL・メッセージ・保存からは取らない。
declare const RIME_API_ORIGIN: string | null;

/** ビルドで分けた API の origin。設定しないビルドでは null（API はアプリと同じ origin）。 */
export const separateApiOrigin = typeof RIME_API_ORIGIN === "string" ? RIME_API_ORIGIN : null;

export interface ApiEndpoint {
  /** 署名と保存の見出しに使う、API の origin。 */
  origin: string;
  /** 開発用: 署名する origin と実際の送信先が違うとき（http の localhost から https の公開 origin へ）。 */
  requestOrigin?: string;
}

/**
 * アプリのページと Service Worker から見た API。分けたビルドではその origin だけを使う。分けないビルドでは、
 * `page`（いまのページか SW の origin）が API を兼ねる。開発サーバー（http）だけは、アプリの公開 origin（`web`）で
 * 署名して `page` に送る。
 */
export function apiEndpoint(page: string, web: string, separate = separateApiOrigin): ApiEndpoint {
  if (separate !== null) return { origin: separate };
  return page.startsWith("http:") && page !== web
    ? { origin: web, requestOrigin: page }
    : { origin: page };
}
