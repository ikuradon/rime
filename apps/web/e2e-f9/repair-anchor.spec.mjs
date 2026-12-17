/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, eslint/max-lines-per-function, eslint/max-statements -- This Chromium scenario follows the real F9 repair, kit and pairing workflow. */
// t468 (C6 F-7): after an F9 repair, N's pairing anchor is at or before P. A key that N adds holds no wrap in X's
// epoch, so from that anchor it follows X..H publicly and then meets H+1, which the ordinary read refuses without
// independent repair evidence. N now seals the H+1 anchor it holds (docs/i6-log-repair.md, 新しい端末とキットに渡す
// アンカー). The fixture's positions: P=3, X=4, H=5, H+1=6.
import { expect } from "@playwright/test";
import { createKit, pair, recover } from "../e2e-i6/browser.mjs";
import { stage, test } from "../e2e-i6/flow.mjs";
import { kitOrigin, webOrigin } from "../e2e-i6/server.mjs";
import { beginAndRevoke, button, incident, status } from "./hold-support.mjs";

test.use({ protocol: "shared" });

const VERIFY_FAILED = "復旧データの検証を完了できませんでした。";
const STOPPED = "アプリの許可を確認できなかったため";

/** The sync record pages a page requests (to show where its reader starts). */
function recordPages(page) {
  const pages = [];
  page.on("request", (request) => {
    const match = /^\/v1\/sync\/records\/after\/(\d+)$/u.exec(new URL(request.url()).pathname);
    if (match) pages.push(Number(match[1]));
  });
  return pages;
}

async function repairToN(world) {
  const setup = await incident(world);
  const n = await world.newDevice();
  await beginAndRevoke(world, setup.first, n.page);
  await stage("N publishes H+1", async () => {
    const [popup] = await Promise.all([
      n.context.waitForEvent("page"),
      button(n.page, "新しいブラウザで続ける").click(),
    ]);
    await status(popup, "この端末で復旧できました。");
    await popup.close();
  });
  return { ...setup, n };
}

/** The replacement kit made by a recovered browser, read back on its kit page (C6 step 12). */
async function replacementFrom(device, path) {
  await device.page.goto(kitOrigin);
  const [popup] = await Promise.all([
    device.context.waitForEvent("page"),
    button(device.page, "復旧済みのブラウザで新しいキットを作成").click(),
  ]);
  const [download] = await Promise.all([
    device.page.waitForEvent("download"),
    device.page.getByRole("link", { name: "新しいキットを保存", exact: true }).click(),
  ]);
  await download.saveAs(path);
  await device.page.getByLabel("保存したファイル").setInputFiles(path);
  const outcome = await Promise.race([
    device.page
      .getByRole("status")
      .filter({ hasText: "新しいキットを確認しました。" })
      .waitFor({ timeout: 120_000 })
      .then(() => "verified"),
    device.page
      .getByRole("alert")
      .filter({ hasText: VERIFY_FAILED })
      .waitFor({ timeout: 120_000 })
      .then(() => "failed"),
  ]);
  await popup.close().catch(() => {});
  return outcome;
}

/** A check-only open of the saved kit in a fresh kit page (C6 step 13). */
async function checkOnly(world, path) {
  const page = await world.kitPage();
  const pages = recordPages(page);
  await page.goto(kitOrigin);
  await page.getByLabel("復旧キットのファイル").setInputFiles(path);
  const outcome = await Promise.race([
    page
      .getByRole("status")
      .filter({ hasText: "キットを確認しました。" })
      .waitFor()
      .then(() => "verified"),
    page
      .getByRole("alert")
      .filter({ hasText: VERIFY_FAILED })
      .waitFor()
      .then(() => "failed"),
  ]);
  return { outcome, pages };
}

async function expectUsableKit(world, created, path) {
  expect(created).toBe("verified");
  const { outcome, pages } = await stage("check-only open of the replacement", () =>
    checkOnly(world, path),
  );
  expect(outcome).toBe("verified");
  // The kit reads from H+1 (its anchor), not from N's pairing anchor at or before P.
  expect(pages.length).toBeGreaterThan(0);
  expect(Math.min(...pages)).toBeGreaterThanOrEqual(5);
}

test("A: a replacement kit made by N right after F9 verifies on read-back and on a check-only open", async ({
  world,
}) => {
  const { n, close } = await repairToN(world);
  try {
    const path = world.server.kitPath("replacement-from-n.rime");
    const created = await stage("N makes a replacement kit", () => replacementFrom(n, path));
    await expectUsableKit(world, created, path);
  } finally {
    close();
  }
});

test("B: C6 order - F9 to N, 4.7 takeover with the other kit, then a replacement from N verifies", async ({
  world,
}) => {
  const { n, second, close } = await repairToN(world);
  try {
    const restored = await world.newDevice();
    await stage("the other kit crosses H+1 and recovers a fresh browser (4.7)", () =>
      recover(restored, second),
    );
    const path = world.server.kitPath("replacement-after-takeover.rime");
    const created = await stage("N makes a replacement kit", () => replacementFrom(n, path));
    await expectUsableKit(world, created, path);
  } finally {
    close();
  }
});

test("C: a browser that N pairs after F9 reads past H+1 and makes a kit that verifies", async ({
  world,
}) => {
  const { n, close } = await repairToN(world);
  try {
    const child = await world.newDevice();
    const pages = recordPages(child.page);
    await stage("N pairs a new browser", () => pair(n.page, child.page));
    await stage("the new browser reads the log and adds its own kit", async () => {
      await child.page.goto(`${webOrigin}/devices`);
      await createKit(child.page, await world.kitPage(), world.server.kitPath("from-child.rime"));
    });
    await child.page.goto(webOrigin);
    await expect(child.page.getByRole("alert").filter({ hasText: STOPPED })).toHaveCount(0);
    // The new browser never read from N's pairing anchor (at or before P).
    expect(pages.length).toBeGreaterThan(0);
    expect(Math.min(...pages)).toBeGreaterThanOrEqual(5);
  } finally {
    close();
  }
});

test("D (control): the same replacement made by the 4.7 browser (anchor H+1) verifies", async ({
  world,
}) => {
  const { second, close } = await repairToN(world);
  try {
    const restored = await world.newDevice();
    await stage("the other kit recovers a fresh browser (4.7)", () => recover(restored, second));
    const path = world.server.kitPath("replacement-from-m.rime");
    const created = await stage("M makes a replacement kit", () => replacementFrom(restored, path));
    await expectUsableKit(world, created, path);
  } finally {
    close();
  }
});
