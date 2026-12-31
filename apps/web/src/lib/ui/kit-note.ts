/**
 * The open kit attempt of this tab, kept over a reload in `sessionStorage` (t549). It holds ids only: no secret and no
 * invite code. Anything in it may be old or changed by hand, so `restoreKit` checks it before a cancel can use it.
 */
import { isRecord } from "../api/error.ts";
import type { KitScope } from "./devices.ts";

const NOTE = "rime-kit-attempt";

export type PerPurpose = { readonly user: string; readonly signer: string };

export interface KitNote extends KitScope {
  account: string;
  pairs: PerPurpose;
  /** The device that offered the kit. A browser that was added again is another one. */
  device: string;
  enrollments: PerPurpose;
}

function hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function perPurpose(value: unknown): value is PerPurpose {
  return isRecord(value) && hex(value["user"]) && hex(value["signer"]);
}

export function saveKitNote({ account, device, key, pairs, enrollments }: KitNote): void {
  try {
    sessionStorage.setItem(NOTE, JSON.stringify({ account, device, key, pairs, enrollments }));
  } catch {
    // Without the note, a reload shows the kit from the list only.
  }
}

export function dropKitNote(): void {
  try {
    sessionStorage.removeItem(NOTE);
  } catch {
    // Nothing was kept.
  }
}

export function readKitNote(): KitNote | undefined {
  try {
    const note: unknown = JSON.parse(sessionStorage.getItem(NOTE) ?? "null");
    if (!isRecord(note)) return undefined;
    const { account, device, key, pairs, enrollments } = note;
    if (hex(account) && hex(device) && hex(key) && perPurpose(pairs) && perPurpose(enrollments))
      return { account, device, key, pairs, enrollments };
  } catch {
    // Not a note of this app.
  }
  return undefined;
}
