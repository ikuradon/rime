/**
 * t542: did opening the page again fail to end a difference of the sync rules (`rules_mismatch`)?
 *
 * The page that meets the difference keeps when it did so, and under which rules it runs itself. A document that was
 * loaded after that and still runs under the same rules got the old files again: another reload is no advice then. The
 * document that made the mark, and one that was open before it, are not such a document, so a first meeting never says
 * so. A log that this version can use again removes the mark. Without `localStorage` every meeting is a first one.
 */
import { currentSyncRules } from "@rime/api-types";

const MARK = "rime.rules-mismatch";

function markedAt(): number | undefined {
  try {
    const [rules, at] = (localStorage.getItem(MARK) ?? "").split(" ");
    return rules === currentSyncRules().rules_id && Number(at) > 0 ? Number(at) : undefined;
  } catch {
    return undefined;
  }
}

export function markRulesMismatch(): void {
  if (markedAt() !== undefined) return;
  try {
    localStorage.setItem(MARK, `${currentSyncRules().rules_id} ${Date.now()}`);
  } catch {
    // The next document says what this one says.
  }
}

export function forgetRulesMismatch(): void {
  try {
    localStorage.removeItem(MARK);
  } catch {
    // As above.
  }
}

/** `openedAt`: when this document was loaded. */
export function openedAgainInVain(openedAt = performance.timeOrigin): boolean {
  const at = markedAt();
  return at !== undefined && at < openedAt;
}
