/* oxlint-disable typescript/no-unsafe-type-assertion -- only the account fields used by the component */
/* oxlint-disable eslint/max-lines -- one file renders every kind of confirmation from the same projected mailbox row */
/* oxlint-disable import/max-dependencies -- renders each kind of confirmation from a projected mailbox row */
import type { JobOutcome } from "@rime/api-types";
import { cleanup, render, screen, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { freshFactory, hex, tab } from "../../storage/test-support.ts";
import { approvalFixture, seedCurrentAccount } from "../../storage/test-job-support.ts";
import { displayHash } from "../../sync/shared-wire.ts";
import type { ApprovalDisplay } from "../../sync/shared-types.ts";
import type { Account } from "../account-flow.ts";
import type * as SharedNavigation from "../shared-navigation.ts";
import { OUTCOME_UNAVAILABLE_NOTICE } from "../shared-choice.ts";

const accountId = hex(1);
const device = hex(2);
const job = hex(3);
const client = hex(4);
const peer = hex(7);
const deadline = 2000;
const wait: JobOutcome = {
  job_id: job,
  state: "awaiting_approval",
  approval: { fence: 1, deadline },
  session_applied: false,
};
const mocks = vi.hoisted(() => ({
  outcome: vi.fn<() => Promise<JobOutcome>>(),
  wake: vi.fn<() => Promise<void>>(() => Promise.resolve()),
}));

vi.mock("$app/paths", () => ({ resolve: (url: string) => url }));
vi.mock("../shared-navigation.ts", async (original) => ({
  ...(await original<typeof SharedNavigation>()),
  approvalOutcome: mocks.outcome,
  wakeApproval: mocks.wake,
}));

const { default: SharedConfirmation } = await import("./SharedConfirmation.svelte");

beforeEach(() => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  mocks.outcome.mockResolvedValue(wait);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const ids = { account: accountId, device, job };

async function setup(
  display: ApprovalDisplay,
  options: { now?: () => number; acceptedBy?: string } = {},
): Promise<ReturnType<typeof approvalFixture>> {
  const db = tab(freshFactory());
  await seedCurrentAccount(db, device, accountId);
  const mailbox = approvalFixture(db);
  await mailbox.project(
    accountId,
    device,
    wait,
    {
      kind: "approval_pending",
      jobId: job,
      approvalFence: 1,
      display,
      displayHash: displayHash(display),
      client,
      requestId: "request",
      requestHash: hex(5),
      expiryResponseEventId: hex(6),
      validUntilMax: 3000,
    },
    options.acceptedBy,
    new AbortController().signal,
  );
  const account = {
    accountId,
    key: { publicKey: device },
    rt: { db },
    api: { now: options.now ?? (() => 1000) },
    log: {},
  } as unknown as Account;
  render(SharedConfirmation, { account, job });
  return mailbox;
}

const connect = (requestedPermissions?: string): ApprovalDisplay => ({
  appName: "app",
  method: "connect",
  ...(requestedPermissions === undefined ? {} : { requestedPermissions }),
});
const sign = (eventKind: number): ApprovalDisplay => ({
  appName: "app",
  method: "sign_event",
  eventKind,
  summary: `kind ${eventKind}`,
});
const crypto = (method: string, recipient: "self" | "other"): ApprovalDisplay => ({
  appName: "app",
  method,
  peer,
  recipient,
});

/** A decision button, once the page's probe of the main database has committed (B1, t443: until then disabled). */
const button = async (name: string | RegExp) => {
  await vi.waitFor(() => {
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "拒否" }).disabled).toBe(false);
  });
  return screen.findByRole<HTMLButtonElement>("button", { name });
};

// ───── 接続（テンプレートのカード） ─────

test("connect: three template cards from the real definitions, basic preselected, minimal still selectable", async () => {
  const mailbox = await setup(connect());
  const title = await screen.findByText("アプリがつなぐことを求めています");
  expect(title.tagName).toBe("H1");
  const radios = screen.getAllByRole<HTMLInputElement>("radio");
  expect(radios.map((radio) => radio.value)).toEqual(["minimal", "basic", "broad"]);
  expect(radios.map((radio) => radio.checked)).toEqual([false, true, false]);
  // 各カードの「追加する自動署名」は、署名器が付与する kind（テンプレートの定義）と同じ。
  const grants = [...document.querySelectorAll(".choice .grants")].map((node) => node.textContent);
  expect(grants[0]).toBe("追加する自動署名: なし");
  expect(grants[1]).toContain("kind 1、6、7、16、1111");
  expect(grants[2]).toContain("kind 1、6、7、16、20、21、22、1063、1111、30023");
  expect(screen.getByText("おすすめ")).toBeTruthy();
  // 選ばなくても、押すボタンが、確認なしで署名する種類を言う。
  expect((await button(/^つなぐ（基本）/u)).textContent).toContain("kind 1、6、7、16、1111");
  const user = userEvent.setup();
  await user.click(screen.getByRole("radio", { name: /^最小/u }));
  const connectButton = await button(/^つなぐ（最小）/u);
  expect(connectButton.textContent).toContain("追加する自動署名: なし");
  expect(screen.queryByRole("button", { name: /^つなぐ（基本）/u })).toBeNull();
  await user.click(connectButton);
  await vi.waitFor(async () => {
    const row = await mailbox.read(ids);
    expect(row?.phase).toBe("submitted");
    expect(row?.selection).toEqual({ action: "once", template: "minimal" });
  });
  expect(mocks.wake).toHaveBeenCalledTimes(1);
});

test("connect: the cards follow what the app asked for, and the unverified client is shown by its key", async () => {
  await setup(connect("sign_event:1,sign_event:7,nip44_decrypt"));
  await screen.findByText("未検証のアプリ");
  const grants = [...document.querySelectorAll(".choice .grants")].map((node) => node.textContent);
  expect(grants[0]).toBe("追加する自動署名: なし");
  expect(grants[1]).toBe("追加する自動署名: ノート（投稿）、リアクション（kind 1、7）");
  expect(grants[2]).toBe(grants[1]);
  // カード全体の文面が、実際の付与（expandTemplate）と一致する。静的な例示（リポスト・画像など）は出さない。
  const cardText = [...document.querySelectorAll(".choice")].map((node) => node.textContent);
  expect(cardText.join("\n")).not.toMatch(/リポスト|コメント|画像|動画|ファイル情報|長文/u);
  expect(cardText[1]).toContain("申告された操作のうち、次の種類は、確認なしで署名します。");
  // 求めた操作（自己申告）と、初回確認の暗号メソッド
  expect(screen.getByText("署名 kind 1、7")).toBeTruthy();
  expect(screen.getByText("復号する（NIP-44）（初回確認）")).toBeTruthy();
  // DM を読む申告は、選ぶ場所への案内だけ。ここには選ぶ欄を出さない。
  expect(screen.getByTestId("dm-claim").textContent).toContain("ここでは許可しません");
  expect(screen.queryByRole("switch")).toBeNull();
  // 未検証の名前・サイト・鍵（5.5）
  expect(screen.getByText("未検証のアプリ")).toBeTruthy();
  // 共有の確認の行（表示 v2）には名前・サイトが入らない。鍵だけを出し、名前は作らない。
  expect(screen.queryByText(/『/u)).toBeNull();
  expect(screen.getByText(/名前とサイトは、アプリが自分で名乗った値です/u)).toBeTruthy();
  expect(screen.getByText(client)).toBeTruthy();
});

test("connect without a declaration: a plain sentence instead of 申告なし (iPhone 2026-11-29, bug 1)", async () => {
  await setup(connect());
  const note = await screen.findByTestId("no-claims");
  expect(note.textContent).toContain("このアプリは、求める操作を申告していません");
  expect(note.textContent).toContain("テンプレートの範囲をそのまま使います");
  expect(document.body.textContent).not.toMatch(/申告なし/u);
});

test("connect with a declaration Rime cannot automate says so, not 申告なし", async () => {
  await setup(connect(","));
  const note = await screen.findByTestId("no-claims");
  // 整形で改行が入っても、表示は一つの空白になる。
  expect(note.textContent?.replaceAll(/\s+/gu, " ")).toContain(
    "Rime が自動にできる操作は含まれていません",
  );
  expect(document.body.textContent).not.toMatch(/申告なし/u);
});

const picked = () =>
  [...document.querySelectorAll(".choice")].map((card) => card.querySelector(".picked") !== null);

test("the chosen card is named in words, not only by colour (bug 2)", async () => {
  await setup(connect());
  await screen.findByText("アプリがつなぐことを求めています");
  expect(picked()).toEqual([false, true, false]);
  await userEvent.setup().click(screen.getByRole("radio", { name: /^最小/u }));
  expect(picked()).toEqual([true, false, false]);
  // 文字の「選択中」は読み上げに重ねない（ラジオの checked が状態を伝える）。
  expect(document.querySelector(".picked")?.getAttribute("aria-hidden")).toBe("true");
  expect(screen.getByRole<HTMLInputElement>("radio", { name: /^最小/u }).checked).toBe(true);
});

// ───── 署名の初めての種類 ─────

test("first-time signing kind: once / always / deny, no checkbox, plain explanation", async () => {
  const mailbox = await setup(sign(7));
  expect(await screen.findByText("署名してよいですか？")).toBeTruthy();
  expect(screen.getByText("リアクション · kind 7")).toBeTruthy();
  expect(screen.getByText(/「リアクション」に署名しようとしています/u)).toBeTruthy();
  expect(screen.queryByRole("checkbox")).toBeNull();
  const always = await button(/^今後自動/u);
  expect(always.disabled).toBe(false);
  expect(always.textContent).toContain("「リアクション」だけ・あとで取り消せます");
  expect((await button("今回だけ")).disabled).toBe(false);
  await userEvent.setup().click(always);
  await vi.waitFor(async () => {
    expect((await mailbox.read(ids))?.selection).toEqual({ action: "always" });
  });
});

// ───── 他人宛ての DM（強い警告・チェック必須） ─────

test("DM to another person: strong warning, 今後自動 stays disabled until the checkbox is ticked", async () => {
  const mailbox = await setup(crypto("nip44_encrypt", "other"));
  expect(await screen.findByText("他の人宛ての DM を暗号化します")).toBeTruthy();
  const warning = screen.getByRole("group", { name: /「今後自動」は慎重に/u });
  expect(warning.className).toContain("strong");
  expect(within(warning).getByText(/確認なしでこのアプリに渡る/u)).toBeTruthy();
  expect(screen.getByText("他人宛て")).toBeTruthy();
  expect(screen.getByText(peer)).toBeTruthy();
  const always = await button(/^今後自動/u);
  expect(always.disabled).toBe(true);
  expect(always.textContent).toContain("上のチェックを入れると選べます");
  const user = userEvent.setup();
  await user.click(always);
  expect((await mailbox.read(ids))?.phase).toBe("ready");
  await user.click(
    screen.getByRole("checkbox", {
      name: "この相手との内容がアプリに渡り得ることを確認しました。",
    }),
  );
  expect(always.disabled).toBe(false);
  expect(always.textContent).toContain("この相手・DM の暗号化（NIP-44）だけ");
  await user.click(always);
  await vi.waitFor(async () => {
    expect((await mailbox.read(ids))?.selection).toEqual({
      action: "always",
      peerWarningAccepted: true,
    });
  });
});

test("DM to another person: 今回だけ and 拒否 never need the checkbox", async () => {
  const mailbox = await setup(crypto("nip44_encrypt", "other"));
  await userEvent.setup().click(await button("今回だけ"));
  await vi.waitFor(async () => {
    expect((await mailbox.read(ids))?.selection).toEqual({ action: "once" });
  });
});

// ───── 自分宛ての復号（警告の表示だけ） ─────

test("decrypting data addressed to me: warning is shown, no checkbox, 今後自動 is available", async () => {
  await setup(crypto("nip44_decrypt", "self"));
  expect(await screen.findByText("データを復号します")).toBeTruthy();
  const warning = screen.getByRole("group", { name: /復号は、強めの警告です/u });
  expect(within(warning).getByText(/他の自分宛てのデータも渡り得ます/u)).toBeTruthy();
  expect(screen.getByText("自分宛て")).toBeTruthy();
  expect(screen.queryByRole("checkbox")).toBeNull();
  const always = await button(/^今後自動/u);
  expect(always.disabled).toBe(false);
  expect(always.textContent).toContain("このアプリの復号（NIP-44・自分宛て）だけ");
});

test("encrypting data addressed to me needs no strong warning", async () => {
  await setup(crypto("nip44_encrypt", "self"));
  expect(await screen.findByText("データを暗号化します")).toBeTruthy();
  expect(screen.queryByRole("group", { name: /強めの警告|慎重/u })).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
});

test.each([
  ["other", 1],
  ["self", 0],
] as const)(
  "t508: the way to DM reading is offered for another person's message only (%s)",
  async (recipient, hints) => {
    await setup(crypto("nip44_decrypt", recipient));
    await button("今回だけ");
    expect(screen.queryAllByTestId("dm-hint")).toHaveLength(hints);
  },
);

// ───── 常に確認する種類 ─────

test("always-confirm kinds offer no 今後自動 and list the kinds that are always confirmed", async () => {
  await setup(sign(3));
  expect(await screen.findByText("毎回確認する種類の署名です")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /今後自動/u })).toBeNull();
  expect(screen.getByText(/いつも毎回確認/u, { selector: "strong" })).toBeTruthy();
  const list = screen.getByRole("list", { name: "いつも毎回確認する種類の一覧" });
  expect(within(list).getByText("プロフィール · kind 0")).toBeTruthy();
  expect(within(list).getByText("フォロー · kind 3")).toBeTruthy();
  expect(within(list).getByText("gift wrap · kind 1059")).toBeTruthy();
  expect((await button("今回だけ")).disabled).toBe(false);
  expect((await button("拒否")).disabled).toBe(false);
});

// ───── 縦のステップ ─────

test("after choosing: vertical steps show 選びました done and 受け付けました in progress", async () => {
  const mailbox = await setup(sign(7));
  await userEvent.setup().click(await button("今回だけ"));
  const steps = await screen.findByRole("list", { name: "判断の進み具合" });
  await vi.waitFor(() => {
    expect(within(steps).getAllByRole("listitem")).toHaveLength(3);
  });
  const items = within(steps).getAllByRole("listitem");
  expect(items.map((item) => item.className)).toEqual(["step done", "step now", "step todo"]);
  expect(items[1]?.getAttribute("aria-current")).toBe("step");
  expect(items[0]?.textContent).toContain("選びました");
  expect(items[0]?.textContent).toContain("この端末に保存しました。");
  expect(items[1]?.textContent).toContain("共有の確認を待っています。");
  expect(items[2]?.textContent).toContain("完了");
  expect(screen.getByText("判断を保存しました。共有の確認を待っています。")).toBeTruthy();
  // 選んだあとは、判断ボタンを出さない
  expect(screen.queryByRole("button")).toBeNull();
  expect((await mailbox.read(ids))?.phase).toBe("submitted");
});

test("accepted is not complete: steps show 受け付けました done and 完了 still waiting", async () => {
  await setup(sign(7), { acceptedBy: device });
  const steps = await screen.findByRole("list", { name: "判断の進み具合" });
  const items = within(steps).getAllByRole("listitem");
  expect(items.map((item) => item.className)).toEqual(["step done", "step done", "step now"]);
  expect(items[1]?.textContent).toContain("判断を受け付けました。");
  expect(items[2]?.textContent).toContain("途中で、確認し直しになることがあります");
  expect(screen.queryByText("承認か拒否かは、まだ確認できていません")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});

test("accepted by another device says so and never claims this device saved the choice", async () => {
  await setup(sign(7), { acceptedBy: hex(9) });
  expect(await screen.findByText("別の端末で受け付けました。", { selector: "span" })).toBeTruthy();
  const steps = screen.getByRole("list", { name: "判断の進み具合" });
  const items = within(steps).getAllByRole("listitem");
  expect(items[0]?.textContent).toContain("判断が確定しています。");
  expect(steps.textContent).not.toContain("この端末");
});

test("accepted from this device's own choice still says it was saved on this device", async () => {
  await setup(sign(7), { acceptedBy: device });
  const steps = await screen.findByRole("list", { name: "判断の進み具合" });
  expect(within(steps).getAllByRole("listitem")[0]?.textContent).toContain(
    "この端末に保存しました。",
  );
});

test("completed: every step is done", async () => {
  mocks.outcome.mockResolvedValue({ job_id: job, state: "completed", session_applied: false });
  await setup(sign(7));
  await screen.findByText("承認か拒否かは、まだ確認できていません");
  const steps = screen.getByRole("list", { name: "判断の進み具合" });
  expect(
    within(steps)
      .getAllByRole("listitem")
      .map((item) => item.className),
  ).toEqual(["step done", "step done", "step done"]);
  expect(screen.getByText("承認か拒否かは、まだ確認できていません")).toBeTruthy();
  // 完了後に初めて開いた（この端末の送信を確かめていない）ので、端末は言わない。
  expect(steps.textContent).not.toContain("この端末");
  expect(within(steps).getAllByRole("listitem")[0]?.textContent).toContain(
    "判断が確定しています。",
  );
});

// ───── 残り時間（棒＋あと N 秒） ─────

test("the countdown shows a bar and 'あと N 秒', and the bar shrinks as time passes", async () => {
  let now = 1000;
  await setup(sign(7), { now: () => now });
  const timer = await screen.findByRole("timer");
  expect(within(timer).getByText("あと 1000 秒")).toBeTruthy();
  const bar = timer.querySelector("progress");
  expect(bar?.getAttribute("max")).toBe("1000");
  expect(bar?.getAttribute("value")).toBe("1000");
  expect(bar?.getAttribute("aria-hidden")).toBe("true");
  now = 1990;
  expect(await within(timer).findByText("あと 10 秒", {}, { timeout: 2500 })).toBeTruthy();
  expect(timer.querySelector("progress")?.getAttribute("max")).toBe("1000");
  expect(timer.querySelector("progress")?.getAttribute("value")).toBe("10");
  expect(timer.className).toContain("low");
});

// ───── 他人宛ての DM: キーボード・fence の更新・期限・二重押し ─────

test("DM to another person by keyboard: Tab to the checkbox, Space ticks it, Enter on 今後自動 submits once", async () => {
  const mailbox = await setup(crypto("nip44_encrypt", "other"));
  const always = await button(/^今後自動/u);
  const check = screen.getByRole<HTMLInputElement>("checkbox");
  const user = userEvent.setup();
  // 先頭から Tab で進むと、本文の鍵の展開のあと、帯のボタンより前にチェックへ着く。
  await user.tab();
  expect(document.activeElement?.tagName).toBe("SUMMARY");
  await user.tab();
  expect(document.activeElement).toBe(check);
  await user.keyboard("[Enter]");
  expect(check.checked).toBe(false);
  expect(always.disabled).toBe(true);
  await user.keyboard(" ");
  expect(check.checked).toBe(true);
  expect(always.disabled).toBe(false);
  await user.tab();
  expect(document.activeElement).toBe(await button("今回だけ"));
  await user.tab();
  expect(document.activeElement).toBe(always);
  // Enter を続けて二度押しても、送信は一度だけ。
  await user.keyboard("[Enter][Enter]");
  await vi.waitFor(async () => {
    expect((await mailbox.read(ids))?.selection).toEqual({
      action: "always",
      peerWarningAccepted: true,
    });
  });
  expect(mocks.wake).toHaveBeenCalledTimes(1);
});

test("double-clicking 今後自動 after the checkbox submits once", async () => {
  const mailbox = await setup(crypto("nip44_encrypt", "other"));
  const user = userEvent.setup();
  await user.click(
    await screen.findByRole("checkbox", {
      name: "この相手との内容がアプリに渡り得ることを確認しました。",
    }),
  );
  await user.dblClick(await button(/^今後自動/u));
  await vi.waitFor(async () => {
    expect((await mailbox.read(ids))?.phase).toBe("submitted");
  });
  expect(mocks.wake).toHaveBeenCalledTimes(1);
});

test("a new fence clears the ticked checkbox and 今後自動 is disabled again", async () => {
  const mailbox = await setup(crypto("nip44_encrypt", "other"));
  const user = userEvent.setup();
  const check = await screen.findByRole<HTMLInputElement>("checkbox");
  await user.click(check);
  expect(check.checked).toBe(true);
  // サーバが承認待ちを作り直した（fence 2）。端末の行も同じ fence に更新される。
  const display = crypto("nip44_encrypt", "other");
  const second: JobOutcome = { ...wait, approval: { fence: 2, deadline } };
  mocks.outcome.mockResolvedValue(second);
  await mailbox.project(
    accountId,
    device,
    second,
    {
      kind: "approval_pending",
      jobId: job,
      approvalFence: 2,
      display,
      displayHash: displayHash(display),
      client,
      requestId: "request",
      requestHash: hex(5),
      expiryResponseEventId: hex(6),
      validUntilMax: 3000,
    },
    undefined,
    new AbortController().signal,
  );
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => {
    expect(screen.getByRole<HTMLInputElement>("checkbox").checked).toBe(false);
  });
  expect((await button(/^今後自動/u)).disabled).toBe(true);
  await user.click(await button(/^今後自動/u));
  expect((await mailbox.read(ids))?.phase).toBe("ready");
});

test("right after the deadline no choice can be made even with the checkbox ticked", async () => {
  let now = 1000;
  const mailbox = await setup(crypto("nip44_encrypt", "other"), { now: () => now });
  await userEvent.setup().click(await screen.findByRole("checkbox"));
  now = deadline;
  expect(
    await screen.findByText(
      "受付期限を過ぎました。要求の状態を確認しています。",
      {},
      { timeout: 2500 },
    ),
  ).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
  expect((await mailbox.read(ids))?.phase).toBe("ready");
  expect(mocks.wake).not.toHaveBeenCalled();
});

// ───── 操作の帯は本文のあと（重ならない）・保存の失敗の位置 ─────

function before(first: Node, second: Node): boolean {
  return (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

test("the re-send note comes before the action bar, and a short note at the top says the buttons are below", async () => {
  await setup(sign(7));
  const bar = (await screen.findByRole("button", { name: "今回だけ" })).closest(".actionbar");
  expect(bar).not.toBeNull();
  const note = screen.getByText(/依頼元が先に時間切れになった場合/u);
  expect(before(note, bar as Node)).toBe(true);
  const hint = screen.getByTestId("buttons-below");
  expect(hint.textContent).toBe("操作のボタンは、内容の下にあります。");
  // 案内は本文の上のほう（見出しの直後）、帯より前。
  expect(before(hint, note)).toBe(true);
});

test("a failed check before the save shows the notice before the action bar and keeps the buttons usable", async () => {
  await setup(sign(7));
  const user = userEvent.setup();
  const once = await button("今回だけ");
  // 送る直前の outcome の照合が失敗する（t464: 保存はしていない、と専用の文で言う）。
  mocks.outcome.mockRejectedValue(new Error("network"));
  await user.click(once);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe(OUTCOME_UNAVAILABLE_NOTICE);
  const bar = once.closest(".actionbar");
  expect(bar).not.toBeNull();
  expect(before(alert, bar as Node)).toBe(true);
  expect(before(screen.getByText(/依頼元が先に時間切れになった場合/u), alert)).toBe(true);
  expect(once.disabled).toBe(false);
  expect(mocks.wake).not.toHaveBeenCalled();
});
