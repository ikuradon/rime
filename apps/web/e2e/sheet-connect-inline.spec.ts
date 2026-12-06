/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- Playwright の試験: 利用者の一つの流れを一つの試験に順に書き、ブラウザの中の値を読む */
// 接続のシートの中の承認（docs/ui-sheets.md 4.5、t418）。本物の入口（ホームの接続のシート、`+layout.svelte` の
// 見張りと帯）と本物の承認待ちの箱（IndexedDB）で動かす。SW の代わりに、試験が箱に行を置き（SW が延ばしたときと
// 同じ形。印 `connectTag` を付けるかを選ぶ）、判断の後のサーバの状態（outcome）と権限ログの結果を決める。
// - 印が合う行だけをシートの中に出し、その間は上の帯から除く。「つなぐ」「拒否」は箱の行を submitted にするだけ。
// - 印が無い・違う行は出さない（帯と確認ページのまま）。閉じたら帯と確認ページへ戻る。
// - 二度押し・確認ページとの競合・二つの窓: 保存される判断は一つだけ。負けた画面は確かめたことだけを言う。
import { expect, test, type Page } from "@playwright/test";
import { dialog, iPhone, settled, useHarnessApp } from "./real-entry.ts";

const ACCOUNT = "a".repeat(64);
const DEVICE = "1".repeat(64);
const JOB = "c".repeat(64);
const DEADLINE = 4_102_444_800;
const TITLE = "アプリをつなぐ";
const FORM = "この URI からの接続の要求";
const WAITING =
  "アプリに貼り付けたら、このシートを開いたままお待ちください。この URI からの接続の要求がこの端末に届くと、ここで承認できます。";
const SAVED = "判断を保存しました。共有の確認を待っています。";
const LOST = "先に判断が保存されていたため、この操作は保存されませんでした。";
const CONNECTED = "つながりました。クライアントの画面で確かめてください。";
const confirmQuery = new URLSearchParams({
  account: ACCOUNT,
  job: JOB,
  deadline: String(DEADLINE),
}).toString();
const confirmPage = new RegExp(`/confirm\\?${confirmQuery}$`, "u");

test.use(iPhone);

function hookCall(page: Page, name: string, ...args: unknown[]): Promise<unknown> {
  return page.evaluate(
    async ([key, values]) => {
      const hooks = Reflect.get(globalThis, "rimeUiHarness") as
        | Record<string, (...rest: unknown[]) => unknown>
        | undefined;
      return await hooks?.[key]?.(...values);
    },
    [name, args] as const,
  );
}

/** 同じ保存（IndexedDB の `rime`）で一回の書き込み。 */
function write(
  page: Page,
  writes: { store: string; key: unknown; value?: unknown }[],
): Promise<void> {
  return page.evaluate(
    (entries) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("rime");
        open.addEventListener("error", () => {
          reject(new Error("storage unavailable"));
        });
        open.addEventListener("success", () => {
          const db = open.result;
          const transaction = db.transaction(
            [...new Set(entries.map((entry) => entry.store))],
            "readwrite",
          );
          for (const { store, key, value } of entries) {
            const target = transaction.objectStore(store);
            // oxlint-disable-next-line vitest/no-conditional-in-test -- 消すか置くか
            if (value === undefined) target.delete(key as IDBValidKey);
            else target.put(value, key as IDBValidKey);
          }
          transaction.addEventListener("complete", () => {
            db.close();
            resolve();
          });
          transaction.addEventListener("error", () => {
            db.close();
            reject(new Error("write failed"));
          });
        });
      }),
    writes,
  );
}

/** 作り物のアカウントの端末を、この保存の「今の端末」にする（判断の保存は今の端末を確かめる）。 */
async function seedDevice(page: Page): Promise<void> {
  await page.evaluate(
    ([key, account]) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("rime");
        open.addEventListener("success", () => {
          const db = open.result;
          const transaction = db.transaction(
            ["device_keys", "meta", "device_accounts"],
            "readwrite",
          );
          transaction
            .objectStore("device_keys")
            .put({ publicKey: key, bytes: new Uint8Array(32).fill(1), createdAt: 0 }, key);
          transaction.objectStore("meta").put(key, "current_device_key");
          transaction
            .objectStore("device_accounts")
            .put({ publicKey: key, accountId: account, boundAt: 0 }, key);
          transaction.addEventListener("complete", () => {
            db.close();
            resolve();
          });
          transaction.addEventListener("error", () => {
            db.close();
            reject(new Error("seed failed"));
          });
        });
        open.addEventListener("error", () => {
          reject(new Error("storage unavailable"));
        });
      }),
    [DEVICE, ACCOUNT] as const,
  );
}

interface RowFields {
  tag?: string | null;
  phase?: "ready" | "submitted" | "accepted";
  other?: boolean;
  job?: string;
}

/** SW がこの端末で延ばした（`tag` あり）、または別の端末が延ばした（`tag: null`）接続の承認待ちの行。 */
async function putRow(page: Page, { tag, phase = "ready", other, job = JOB }: RowFields = {}) {
  const connectTag = tag === undefined ? ((await hookCall(page, "bunkerTag")) as string) : tag;
  const origin = new URL(page.url()).origin;
  await write(page, [
    {
      store: "approval_mailbox",
      key: ["shared", ACCOUNT, DEVICE, job],
      value: {
        account: ACCOUNT,
        device: DEVICE,
        job,
        fence: 1,
        deadline: DEADLINE,
        expiresAt: DEADLINE,
        client: "d".repeat(64),
        digest: "e".repeat(64),
        display: { appName: "試しのアプリ", method: "connect" },
        phase,
        revision: 0,
        origin,
        ...(other === true ? { other } : {}),
        ...(connectTag === null ? {} : { connectTag }),
      },
    },
  ]);
}

function removeRow(page: Page, job = JOB): Promise<void> {
  return write(page, [{ store: "approval_mailbox", key: ["shared", ACCOUNT, DEVICE, job] }]);
}

function readRow(page: Page, job = JOB): Promise<Record<string, unknown> | undefined> {
  return page.evaluate(
    ([key]) =>
      new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
        const open = indexedDB.open("rime");
        open.addEventListener("success", () => {
          const db = open.result;
          const request = db
            .transaction("approval_mailbox", "readonly")
            .objectStore("approval_mailbox")
            .get([...key]);
          request.addEventListener("success", () => {
            db.close();
            resolve(request.result as Record<string, unknown> | undefined);
          });
        });
        open.addEventListener("error", () => {
          reject(new Error("storage unavailable"));
        });
      }),
    [["shared", ACCOUNT, DEVICE, job]] as const,
  );
}

/** SW の知らせ（`approval.changed`）。ページは箱とサーバの状態を読み直す。 */
async function changed(page: Page, job = JOB): Promise<void> {
  await page.evaluate(
    ([account, id]) => {
      const channel = new BroadcastChannel("rime-shared-approval");
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a BroadcastChannel has no target origin
      channel.postMessage({ type: "approval.changed", account, job: id });
      channel.close();
    },
    [ACCOUNT, job] as const,
  );
}

/** サーバはまだ承認待ち（判断の保存・受付の後も、SW が実行し終えるまで）。 */
async function awaiting(page: Page): Promise<void> {
  await hookCall(page, "setOutcome", JOB, {
    state: "awaiting_approval",
    job_id: JOB,
    approval: { fence: 1, deadline: DEADLINE },
    session_applied: false,
  });
}

/** SW が判断を実行し終えた: サーバは completed、行は消え、権限ログの結果は `result`。 */
async function finish(page: Page, result: unknown): Promise<void> {
  await hookCall(page, "inlineResult", result);
  await hookCall(page, "setOutcome", JOB, {
    state: "completed",
    job_id: JOB,
    session_applied: true,
  });
  await removeRow(page);
  await changed(page);
}

async function start(page: Page, path = "/"): Promise<void> {
  await useHarnessApp(page, { phase: "ready", approvals: true, connect: { shared: true } });
  await page.goto(path);
  await expect.poll(() => hookCall(page, "watching")).toBe(true);
  await seedDevice(page);
}

/** シートを開き、bunker URI を作る。 */
async function openWithUri(page: Page) {
  await page.getByRole("button", { name: TITLE, exact: true }).click();
  const sheet = dialog(page, TITLE);
  await settled(page);
  await sheet.getByRole("button", { name: "bunker URI を作る" }).click();
  await expect(sheet.getByText(WAITING)).toBeVisible();
  return sheet;
}

const band = (page: Page) => page.locator("dialog.sheet .sheet-approvals");

test("印の合う要求をシートの中で承認する: 帯から除き、判断は箱の行に保存するだけ。結果は確かめた後だけ", async ({
  page,
}) => {
  await start(page);
  const sheet = await openWithUri(page);
  await putRow(page);
  const form = sheet.getByRole("region", { name: FORM });
  await expect(form).toBeVisible({ timeout: 5000 });
  await expect(
    form.getByText("この bunker URI を使った接続の要求が、この端末に届きました。"),
  ).toBeVisible();
  await expect(form.getByText("名前とサイトは、アプリが自分で名乗った値です")).toBeVisible();
  // シートの中に出している一件は、上の帯に数えない（帯の枠は空のまま）。
  await page.waitForTimeout(2500);
  await expect(band(page)).toHaveText("");
  await expect(page).toHaveURL(/\/\?sheet=connect$/u);
  await form.getByRole("button", { name: /^つなぐ（最小）/u }).click();
  await expect(form.getByText(SAVED)).toBeVisible();
  await expect(
    form.getByText("このシートを閉じても、保存した判断は取り消されません。"),
  ).toBeVisible();
  expect(await readRow(page)).toMatchObject({
    phase: "submitted",
    selection: { action: "once", template: "minimal" },
  });
  // ページは「つながりました」を自分では言わない。権限ログとサーバの状態を確かめてから言う。
  await expect(sheet.getByText(CONNECTED)).toHaveCount(0);
  expect(await hookCall(page, "inlineReads")).toBe(0);
  await finish(page, { kind: "connected" });
  await expect(sheet.getByText(CONNECTED)).toBeVisible();
  await expect(form).toHaveCount(0);
  // secret を使い切ったので、この URI での次の要求は待たない。
  await expect(sheet.getByText(WAITING)).toHaveCount(0);
});

test("拒否: 拒否されたことと、URI がまだ使えることを言い、次の要求を待つ", async ({ page }) => {
  await start(page);
  const sheet = await openWithUri(page);
  await putRow(page);
  const form = sheet.getByRole("region", { name: FORM });
  await form.getByRole("button", { name: "拒否" }).click();
  await expect(form.getByText(SAVED)).toBeVisible();
  expect(await readRow(page)).toMatchObject({ phase: "submitted", selection: { action: "deny" } });
  await finish(page, { kind: "denied", unspent: true });
  await expect(sheet.getByText("この接続の要求は拒否されました。")).toBeVisible();
  await expect(
    sheet.getByText("結果を確かめた時点では、この URI はまだ使える状態でした。"),
  ).toBeVisible();
  await expect(sheet.getByText(WAITING)).toBeVisible();
  // 同じ URI からの次の要求（別のジョブ）も、ここに出る。
  await hookCall(page, "setOutcome", JOB, null);
  const next = "f".repeat(64);
  await putRow(page, { job: next });
  await expect(form).toBeVisible({ timeout: 5000 });
  await expect(form.getByRole("button", { name: "拒否" })).toBeVisible();
});

for (const [label, tag] of [
  ["印の無い行（別の端末が延ばした）", null],
  ["別の secret の印", "0".repeat(64)],
] as const) {
  test(`${label}はシートの中に出さず、帯から確認ページへ`, async ({ page }) => {
    await start(page);
    const sheet = await openWithUri(page);
    await putRow(page, { tag });
    const link = page
      .locator("dialog.sheet")
      .getByRole("link", { name: "承認待ちが 1 件あります" });
    await expect(link).toBeVisible({ timeout: 5000 });
    await page.waitForTimeout(2500);
    await expect(sheet.getByRole("region", { name: FORM })).toHaveCount(0);
    await expect(sheet.getByRole("button", { name: "拒否" })).toHaveCount(0);
    await expect(sheet.getByText(WAITING)).toBeVisible();
    await link.click();
    await expect(page).toHaveURL(confirmPage);
    await expect(page.getByRole("button", { name: "拒否" })).toBeVisible();
  });
}

test("決めずに閉じると、帯と確認ページの今の流れに戻る", async ({ page }) => {
  await start(page);
  const sheet = await openWithUri(page);
  await putRow(page);
  await expect(sheet.getByRole("region", { name: FORM })).toBeVisible({ timeout: 5000 });
  await sheet.getByRole("button", { name: "閉じる" }).click();
  await expect(sheet).toHaveCount(0);
  // ホームは、閉じた後の見直しで確認ページへ案内する（シートの間は止めていた）。
  await expect(page).toHaveURL(confirmPage, { timeout: 8000 });
  await expect(page.getByRole("button", { name: "拒否" })).toBeVisible();
  expect(await readRow(page)).toMatchObject({ phase: "ready" });
});

test("別の端末で受け付けられた要求は、そのとおりに言い、つながったとは言わない", async ({
  page,
}) => {
  await start(page);
  const sheet = await openWithUri(page);
  await putRow(page);
  const form = sheet.getByRole("region", { name: FORM });
  await expect(form).toBeVisible({ timeout: 5000 });
  await awaiting(page);
  await putRow(page, { phase: "accepted", other: true });
  await changed(page);
  await expect(form.getByText("別の端末で受け付けました。", { exact: true }).last()).toBeVisible();
  await expect(form.getByRole("button", { name: "拒否" })).toHaveCount(0);
  await expect(sheet.getByText(CONNECTED)).toHaveCount(0);
});

test("L113 二度押し: 保存される判断は一つで、自分の二度目を「先に保存されていた」とは言わない", async ({
  page,
}) => {
  await start(page);
  const sheet = await openWithUri(page);
  await putRow(page);
  const form = sheet.getByRole("region", { name: FORM });
  await form.getByRole("button", { name: /^つなぐ（最小）/u }).dblclick();
  await expect(form.getByText(SAVED)).toBeVisible();
  await page.waitForTimeout(500);
  await expect(sheet.getByText(LOST)).toHaveCount(0);
  expect(await readRow(page)).toMatchObject({
    phase: "submitted",
    selection: { action: "once", template: "minimal" },
  });
});

test("L113 シートの中と確認ページ（別の窓）: 先の判断だけが保存され、負けたシートは保存されなかったことだけを言う", async ({
  context,
  page,
}) => {
  await start(page);
  const sheet = await openWithUri(page);
  await putRow(page);
  const form = sheet.getByRole("region", { name: FORM });
  await expect(form).toBeVisible({ timeout: 5000 });
  await awaiting(page);
  const other = await context.newPage();
  await useHarnessApp(other, { phase: "ready", approvals: true, connect: { shared: true } });
  await other.goto(`/confirm?${confirmQuery}`);
  await awaiting(other);
  await other.getByRole("button", { name: "拒否" }).click();
  await expect(other.getByText(SAVED)).toBeVisible();
  // シートの中のボタンは、その前に出ていたもの。押しても二つ目の判断は保存されない。
  await form.getByRole("button", { name: /^つなぐ（最小）/u }).click();
  await expect(form.getByText(LOST)).toBeVisible();
  await expect(
    form.getByText("この端末で判断が保存されています。共有の確認を待っています。"),
  ).toBeVisible();
  await expect(form.getByText(SAVED)).toHaveCount(0);
  expect(await readRow(page)).toMatchObject({ phase: "submitted", selection: { action: "deny" } });
});

test("L113 二つの窓のシートで同時に押す: 保存は一つだけで、負けた窓は保存されなかったことを言う", async ({
  context,
  page,
}) => {
  const second = await context.newPage();
  await second.setViewportSize(iPhone.viewport);
  await start(page);
  await start(second);
  const sheets = [await openWithUri(page), await openWithUri(second)];
  await putRow(page);
  const forms = sheets.map((sheet) => sheet.getByRole("region", { name: FORM }));
  await Promise.all(forms.map((form) => expect(form).toBeVisible({ timeout: 5000 })));
  await awaiting(page);
  await awaiting(second);
  await Promise.all([
    forms[0]?.getByRole("button", { name: /^つなぐ（最小）/u }).click(),
    forms[1]?.getByRole("button", { name: "拒否" }).click(),
  ]);
  // One window says it saved, the other that its choice was not saved (never both saved).
  const count = async (text: string) =>
    (await Promise.all(forms.map((form) => form.getByText(text).count()))).reduce(
      (sum, value) => sum + value,
      0,
    );
  await expect.poll(async () => [await count(SAVED), await count(LOST)]).toEqual([1, 1]);
  const saved = await readRow(page);
  expect(saved?.["phase"]).toBe("submitted");
  // 勝った窓が「保存しました」と言った判断が、箱に残っている。
  const winner = (await forms[0]?.getByText(SAVED).count()) === 1 ? "once" : "deny";
  expect((saved?.["selection"] as { action: string } | undefined)?.action).toBe(winner);
});
