import { expect, test } from "vite-plus/test";
import { ApiFailure } from "../api/index.ts";
import { InvalidLog } from "../sync/wire.ts";
import { RecoveryPeerFailed } from "./recovery-peer-failed.ts";
import { MembershipPublishInterrupted } from "./membership-interrupted.ts";
import {
  recoveryError,
  replacementRegisteredMessage,
  replacementUnconfirmedMessage,
} from "./recovery-runtime.ts";

const unconfirmed =
  "復旧の引き継ぎをまだ確認できていません。キットを保管して、もう一度お試しください。";
const version = "アプリとサーバの版が合いません。アプリを更新して、もう一度お試しください。";
const resume = "使用したキットが失効済みなら WebApp の復旧ページで再開してください。";

// L118 の N1: 失効の段に入った後の 503・版の不一致・未検証のログは、L73 の文を保ったまま、
// キットが失効済みでも受取側の WebApp で再開できることを案内する（1b の前の版が出していた案内）。
test.each([
  { name: "HTTP unavailable", error: new ApiFailure("unavailable"), base: unconfirmed },
  { name: "an unverified log", error: new InvalidLog(), base: unconfirmed },
  { name: "a protocol mismatch", error: new ApiFailure("protocol_mismatch"), base: version },
])(
  "after the retiring step, $name keeps the L73 text and adds the WebApp resume",
  ({ error, base }) => {
    expect(recoveryError(error)).toBe(base);
    expect(recoveryError(error, true)).toBe(`${base}${resume}`);
  },
);

test("other failures after the retiring step keep the interrupted-recovery guidance", () => {
  const interrupted = `復旧が中断されました。キットを選び直すか、${resume}`;
  expect(recoveryError(new ApiFailure("network"), true)).toBe(interrupted);
  expect(recoveryError(new Error("recovery_channel"), true)).toBe(interrupted);
  expect(recoveryError(new ApiFailure("network"))).toBe(
    "サーバーに接続できません。接続を確認して再試行してください。",
  );
});

test("an interrupted publication and a failure reported by the other window say only what is known", () => {
  const interrupted = recoveryError(new MembershipPublishInterrupted("replacement"));
  expect(interrupted).toBe(
    "権限ログの公開が中断されました。復旧キットのページから、もう一度お試しください。",
  );
  // Not the registration conflict text, and no claim about a device stored in this browser.
  expect(interrupted).not.toContain("競合");
  expect(interrupted).not.toContain("保存されています");
  // The 4.7 receipt: the kit is already retired, so it points to the WebApp's recovery page.
  expect(recoveryError(new MembershipPublishInterrupted("receipt"))).toBe(
    `権限ログの公開が中断されました。${resume}`,
  );
  // t485 P3-2: the peer's own failure has its own guidance (not the closed-window or generic verification text).
  const peer = recoveryError(new RecoveryPeerFailed());
  expect(peer).toBe(
    "相手のウィンドウで処理を完了できませんでした。そちらの表示を確認してください。",
  );
  expect(peer).not.toContain("閉じた");
  expect(recoveryError(new Error("recovery_channel"))).toContain("閉じたか");
  expect(recoveryError(new ApiFailure("conflict"))).toContain("競合");
});

test("the kit page's texts after activation claim nothing about a previous kit", () => {
  for (const text of [replacementRegisteredMessage, replacementUnconfirmedMessage]) {
    expect(text).not.toContain("猶予");
    expect(text).not.toContain("前のキット");
    expect(text).toContain("このページを開いたまま");
  }
  // Only the unconfirmed text stays silent about the new kit's registration.
  expect(replacementRegisteredMessage).toContain("登録済み");
  expect(replacementUnconfirmedMessage).not.toContain("登録済み");
});
