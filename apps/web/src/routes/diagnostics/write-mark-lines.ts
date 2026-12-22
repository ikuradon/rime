// t511 (M1): 保存の印（`storage/write-marks.ts`）を、診断の文の先頭の行にする。スマホで読めるように、一件を数行に分ける。
import { sortWriteMarks, type WriteMark } from "../../lib/storage/index.ts";

/** A build ID is the time of the build unless it was set to something else. */
export function buildLabel(id: string | undefined): string {
  if (id === undefined) return "不明";
  return /^\d{13}$/u.test(id) ? new Date(Number(id)).toISOString() : id;
}

function iso(at: number): string {
  return new Date(at).toISOString();
}

function markLines(mark: WriteMark): string[] {
  const name = mark.context === "page" ? "画面" : "サービスワーカー";
  const after = Math.round((mark.aliveAt - mark.since) / 1000);
  return [
    `  ${name} label=${mark.label ?? "-"} stores=${mark.stores}`,
    `    開始 ${iso(mark.since)} 最後の応答 ${iso(mark.aliveAt)}（開始の ${after} 秒後）`,
    `    id=${mark.instance} 版=${buildLabel(mark.build)}`,
    ...(mark.releasedAt === undefined
      ? []
      : [`    後の書き込みが始まったのを確認 ${iso(mark.releasedAt)}`]),
  ];
}

function block(title: string, marks: readonly WriteMark[]): string[] {
  return marks.length === 0 ? [] : ["", title, ...marks.flatMap((mark) => markLines(mark))];
}

/** Who had a started write (the holder), who waited, and writes that only lack their end. Empty without marks. */
export function writeMarkLines(marks: readonly WriteMark[], now: number): string[] {
  const { holders, waiting, unfinished } = sortWriteMarks(marks, now);
  const lines = [
    ...block("保存を持っていたもの（始まって終わっていない書き込み）", holders),
    ...(holders.length === 0 && waiting.length > 0
      ? [
          "",
          "保存を持っていたもの: 始まった書き込みの記録はありません（待っていた書き込みだけがあります）",
        ]
      : []),
    ...block("待っていた書き込み（始まっていない）", waiting),
    ...block("終わりの記録がない書き込み（後で解消。持ち主かは分かりません）", unfinished),
  ];
  return lines.length === 0 ? [] : [...lines, ""];
}
