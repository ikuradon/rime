import { acquireRegistration, type RegistrationLease } from "../storage/index.ts";
import { storageLost } from "./storage-lost.ts";

/**
 * The browser ended the first write of an add or a registration (iOS does so around a time in the background), and
 * nobody asked to stop. This start sent and saved nothing, so the user can start again at once. An earlier start may have
 * added a half already, so the text speaks of this one only (t549).
 */
export class NotStarted extends Error {
  constructor() {
    super("the storage ended before anything started");
    this.name = "NotStarted";
  }
}

export const NOT_STARTED_TEXT =
  "この端末の保存が止まったため、始められませんでした。この操作では何も変わっていません。もう一度お試しください。";

/** `acquireRegistration` for the pages: tells a start that the storage ended from one that the user stopped. */
export async function startRegistration(
  ...[db, options]: Parameters<typeof acquireRegistration>
): Promise<RegistrationLease> {
  try {
    return await acquireRegistration(db, options);
  } catch (error) {
    const ended = error instanceof DOMException && error.name === "AbortError";
    if (options.signal?.aborted !== true && (ended || storageLost(error) !== undefined))
      throw new NotStarted();
    throw error;
  }
}
