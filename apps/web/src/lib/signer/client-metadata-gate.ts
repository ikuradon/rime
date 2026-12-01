/**
 * L50 の書き手の門（I6 PR 2、docs/i6-shared-switch.md §3）。製品では常に無効で、環境変数を含めて
 * 外からの入力を読まない（有効にする印がビルドに入らない）。隔離した試験だけが、このモジュールを
 * `vi.mock` で差し替えて、試験の実行のあいだだけ有効にする。
 *
 * PR 4 では、この関数を、配備の条件（§1.3 の対応版の照合と、旧 API 2 の停止の確認）に連動する製品の門に
 * 置き換える。有効にした後の戻し先は、PR 2 以降の読み手に限る。
 */
export function clientMetadataWriterEnabled(): boolean {
  return false;
}
