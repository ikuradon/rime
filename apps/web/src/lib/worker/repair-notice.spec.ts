// F9 の開始通知（docs/i6-log-repair.md「L73 の画面」）。件数だけを持つ devices_changed を、一般の更新と
// 置き換え合わない通知にする。件数の形が違えば、通常の一覧の更新として扱う。
import { readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";
import { repairStarted } from "../ui/repair-text.ts";
import { REPAIR_TAG, repairNotice, UPDATE_TAG } from "./notice.ts";
import { parsePushMessage } from "./payload.ts";

const id = "ab".repeat(32);
const fixture = new URL(
  "../../../../../packages/api-types/fixtures/PushMessage.repair_start.json",
  import.meta.url,
);

it("keeps the repair target count of the shared fixture", () => {
  const message: unknown = JSON.parse(readFileSync(fixture, "utf8"));
  expect(parsePushMessage(message)).toEqual(message);
});

it.each([-1, 1.5, "3", null])("drops a malformed count (%j) but keeps the update", (count) => {
  expect(
    parsePushMessage({ type: "devices_changed", account_id: id, repair_target_count: count }),
  ).toEqual({ type: "devices_changed", account_id: id });
});

it("says only that a round started and how many targets, in its own tag", () => {
  const notice = repairNotice(3);
  expect(notice.options.body).toBe(repairStarted(3));
  expect(notice.options.body).toBe(
    "アカウントの復旧が始まりました。失効対象は端末とキットを合わせて 3 件です。心当たりがない場合は、端末一覧で復旧の状況を確認してください。",
  );
  expect(notice.options.tag).toBe(REPAIR_TAG);
  expect(REPAIR_TAG).not.toBe(UPDATE_TAG);
  expect(notice.approval).toBeUndefined();
});
