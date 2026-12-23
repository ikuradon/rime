/** 入れかけの内容がある欄（文字の欄・選択）。スイッチや読み取り専用の欄は、送るのを待つ入力ではない。 */
export function hasUnsentInput(root: ParentNode): boolean {
  const texts = root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    "input:not([type=checkbox], [type=radio], [type=button], [type=submit], [type=hidden]), textarea",
  );
  return (
    [...texts].some(
      ({ readOnly, value, defaultValue }) => !readOnly && value !== "" && value !== defaultValue,
    ) || [...root.querySelectorAll("select")].some(({ selectedIndex }) => selectedIndex > 0)
  );
}
