import { expect, test } from "vite-plus/test";
import { ApiFailure } from "../api/index.ts";
import { describeError, describeKitFailure } from "./messages.ts";
import { KIT_STORAGE_LOST, storageLost } from "./storage-lost.ts";

const SECRET = "secret-detail-from-the-platform";
const lost = new DOMException(
  `Connection to Indexed Database server lost. ${SECRET}`,
  "UnknownError",
);
const closing = new DOMException(
  "Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing.",
  "InvalidStateError",
);

test("only a lost storage connection is classified, by the exception's name", () => {
  expect(storageLost(lost)).toBe("UnknownError");
  expect(storageLost(closing)).toBe("InvalidStateError");
  expect(storageLost(new DOMException("other", "InvalidStateError"))).toBeUndefined();
  expect(storageLost(new DOMException("quota", "QuotaExceededError"))).toBeUndefined();
  expect(storageLost(new DOMException("gone", "AbortError"))).toBeUndefined();
  // A plain Error that only borrows the name is not a DOMException from the storage layer.
  expect(storageLost(Object.assign(new Error("x"), { name: "UnknownError" }))).toBeUndefined();
  expect(storageLost(new ApiFailure("storage_failed"))).toBeUndefined();
  expect(storageLost(null)).toBeUndefined();
});

test("a lost storage connection does not claim the publication failed or ask for a plain retry (L73)", () => {
  for (const error of [lost, closing]) {
    const text = describeKitFailure(error);
    expect(text).toBe(KIT_STORAGE_LOST);
    expect(text).toContain("まだ確認できていません");
    expect(text).toContain("再読み込み");
    expect(text).not.toContain("公開できませんでした");
    expect(text).not.toContain("もう一度試してください");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("UnknownError");
  }
});

test("every other kit failure keeps its text, and the generic message is untouched", () => {
  expect(describeKitFailure(new Error("offline"))).toBe(
    "キットの権限ログを公開できませんでした。予期しない問題が起きました（Error）。もう一度試してください。",
  );
  expect(describeKitFailure(new ApiFailure("unavailable"))).toBe(
    `キットの権限ログを公開できませんでした。${describeError(new ApiFailure("unavailable"))}`,
  );
  expect(describeKitFailure(new DOMException("quota", "QuotaExceededError"))).toBe(
    "キットの権限ログを公開できませんでした。予期しない問題が起きました（QuotaExceededError）。もう一度試してください。",
  );
  // The shared describeError does not know the kit context, so it is unchanged for this class too.
  expect(describeError(lost)).toBe(
    "予期しない問題が起きました（UnknownError）。もう一度試してください。",
  );
});
