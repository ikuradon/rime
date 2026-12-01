import { expect, test } from "vite-plus/test";
import { ApiFailure } from "../api/index.ts";
import { InvalidLog } from "../sync/wire.ts";
import { recoveryError } from "./recovery-runtime.ts";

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
