import { SAS_EMOJI, type SasEmoji } from "./emoji-table.ts";

export interface ShownEmoji extends SasEmoji {
  /** 1-based position on screen, so both users read the same order. */
  position: number;
  /** The Matrix table number, 0-63. */
  number: number;
}

/** Seven table entries in display order. Duplicates and order are kept. */
export function shownEmoji(indices: Uint8Array): ShownEmoji[] {
  if (indices.length !== 7) throw new Error("expected seven emoji indices");
  return Array.from(indices, (index, at) => {
    const entry = SAS_EMOJI[index];
    if (entry === undefined || index > 63) throw new Error("emoji index out of range");
    return { ...entry, position: at + 1, number: index };
  });
}

/** One line per emoji for a screen reader, in the same order as the screen. */
export function spokenEmoji(shown: readonly ShownEmoji[]): string {
  return shown.map((item) => `${item.position}番目 ${item.ja}（${item.name}）`).join("、");
}
