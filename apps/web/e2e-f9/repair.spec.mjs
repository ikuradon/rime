/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return, typescript/restrict-template-expressions, typescript/prefer-promise-reject-errors, unicorn/prefer-add-event-listener, eslint/no-await-in-loop -- Standalone Chromium fixture uses Playwright and SQLite values. */
/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, eslint/max-statements -- The scenario follows the product workflow from the incident to the new browser and the R-c2 readers. */
// F9 R-b: 製品の Chromium で、キットの診断 → 回の開始 → 開始の案内（端末一覧）→ 別の適格なキットによる中止 →
// 自分の回 → 対象の確認と同意 → 失効 → 新しいブラウザへの二用途の再共有 → 公開、を通す。固定の 30 分に収まるかを測る。
// R-c2: 公開の後、T の外のブラウザ（X で止まっていた）が H+1 を越えて再開し、残るキットが 4.7 で新しいブラウザを復旧する。
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { createKit, pair, recover, register, replaceKit } from "../e2e-i6/browser.mjs";
import { requestSignature, stage, test, verifySignature } from "../e2e-i6/flow.mjs";
import { kitOrigin, webOrigin } from "../e2e-i6/server.mjs";
import { beginAndRevoke } from "./hold-support.mjs";
import { readDeviceSecret, storage, writer } from "./writer.mjs";

const ROUND_SECONDS = 30 * 60;
const target = join(process.env["CARGO_TARGET_DIR"] ?? "../../target", "f9-rb");
const screens = join(target, "screens");
const sizes = [
  { size: "iphone", viewport: { width: 390, height: 844 } },
  { size: "pc", viewport: { width: 1280, height: 900 } },
];

const button = (page, name) => page.getByRole("button", { name, exact: true });
const status = (page, text) =>
  expect(page.getByRole("status").filter({ hasText: text }).first()).toBeVisible();

async function shoot(page, name, enabled) {
  if (!enabled) return;
  mkdirSync(screens, { recursive: true });
  for (const { size, viewport } of sizes) {
    await page.setViewportSize(viewport);
    await page.screenshot({ path: join(screens, `${name}-${size}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}

async function openKit(page, file) {
  await page.goto(kitOrigin);
  await page.getByLabel("復旧キットのファイル").setInputFiles(file);
  await expect(page.getByRole("heading", { name: "権限ログの復旧" })).toBeVisible();
}

async function oldPermissionStopped(server, client, paired, publicKey) {
  const previous = server.latest(client.key).job;
  const request = await client.sign("F9 does not carry the previous permission");
  await expect
    .poll(async () => {
      const job = server.latest(client.key);
      if (job.job === previous) return client.count(request.id) > 0;
      if (job.state === "queued") {
        await paired.deliver(job);
        return false;
      }
      return ["awaiting_approval", "completed"].includes(job.state) || client.count(request.id) > 0;
    })
    .toBe(true);
  expect(client.verified(request.id, request.draft, publicKey)).toBe(false);
  const latest = server.latest(client.key);
  if (latest.job !== previous) expect(latest.signed).toBe(0);
}

async function signWithNewApproval(world, device, deviceKey, userKey, label) {
  await device.ready(deviceKey);
  const client = await world.connect(device);
  const { request, job } = await requestSignature(world.server, client, label);
  await device.deliver(job);
  await verifySignature(world.server, client, request, userKey, deviceKey);
}

test.use({ protocol: "shared" });

test("a kit repairs a stopped log through a new browser within the fixed round", async ({
  world,
}, info) => {
  const pictures = info.repeatEachIndex === 0;
  const { server } = world;
  const owner = await world.newDevice();
  const paired = await world.newDevice();
  const first = server.kitPath("first.rime");
  const second = server.kitPath("second.rime");
  await stage("register the owner, save two kits and pair a browser outside T", async () => {
    await register(owner.page);
    await createKit(owner.page, await world.kitPage(), first);
    await owner.page.goto(`${webOrigin}/devices`);
    await createKit(owner.page, await world.kitPage(), second);
    await pair(owner.page, paired.page);
  });
  const db = storage(server);
  const author = await writer(await readDeviceSecret(owner.page));
  const originalKeys = server.keys();
  try {
    const account = await author.account();
    const userKey = originalKeys.find(({ purpose }) => purpose === "user").key;
    const existingClient = await stage("verify that the old approval signs before X", async () => {
      await owner.ready(author.key);
      const client = await world.connect(owner);
      const { request, job } = await requestSignature(server, client, "permission before X");
      await owner.deliver(job);
      await verifySignature(server, client, request, userKey, author.key);
      return client;
    });
    await stage("publish the membership with both kits", async () => {
      await expect
        .poll(
          async () => {
            await owner.page.goto(`${webOrigin}/devices`);
            return db.published(account);
          },
          { timeout: 90_000, intervals: [2_000] },
        )
        .toBe(true);
    });
    await stage(
      "a test-only writer records an unreadable entry (X) and a later entry",
      async () => {
        await author.appendMarked(Uint8Array.of(0x7b));
        await author.appendMarked(Uint8Array.of(0x7b));
      },
    );
    const kits = db.devices().filter(({ kit }) => kit !== null);
    expect(kits).toHaveLength(2);

    const stopped = paired.page
      .getByRole("alert")
      .filter({ hasText: "アプリの許可を確認できなかったため" });
    await stage("the paired browser outside T stops at X", async () => {
      // 読取りは読み込みの後に非同期で進むので、読み込みごとに表示を待つ。
      await expect
        .poll(
          async () => {
            await paired.page.goto(webOrigin);
            return stopped
              .first()
              .waitFor({ timeout: 10_000 })
              .then(
                () => true,
                () => false,
              );
          },
          { timeout: 90_000, intervals: [1_000] },
        )
        .toBe(true);
      await shoot(paired.page, "paired-stopped", pictures);
    });

    // L138 により、回の占有中も公開 intent の前なら、T の外の適格なキットは公開鎖を読んで診断・照会・中止できる
    // （下の「a kit never diagnosed before the round」）。ここでは回の前に診断したキットの経路も確かめる。
    await stage("a basis from another account is rejected before F9 (high 2)", async () => {
      const page = await world.kitPage();
      await page.goto(kitOrigin);
      await page.getByText("停止した端末からの照合情報").click();
      await page
        .getByLabel("停止した端末の診断に出る照合情報")
        .fill(`${"ab".repeat(32)}:1:${"cd".repeat(32)}`);
      await page.getByLabel("復旧キットのファイル").setInputFiles(first);
      await expect(page.getByRole("alert")).toContainText(
        "別の端末でも最新の状態を確認できていません。",
      );
      await expect(page.getByRole("heading", { name: "権限ログの復旧" })).toHaveCount(0);
    });

    // The popup shares this profile's IndexedDB and service worker with its original page.
    const recovered = await world.newDevice();
    const firstKit = recovered.page;
    await stage("the first kit diagnoses X before any round", async () => {
      await openKit(firstKit, first);
      await shoot(firstKit, "kit-diagnosed", pictures);
    });

    const secondKit = await world.kitPage();
    await stage("the second kit diagnoses X and begins a round", async () => {
      await openKit(secondKit, second);
      await status(secondKit, "権限ログが最初に読めなくなった位置");
      await button(secondKit, "復旧を始める").click();
      await status(secondKit, "一覧の端末とキットを失効させます。");
    });

    await stage("the owner's device list shows the round and the cancellation route", async () => {
      await owner.page.goto(`${webOrigin}/devices`);
      // 「記録をまだ確認できない」は、この端末がログの読取りの失敗を観測したときだけ（中 5）。
      await expect(
        owner.page
          .getByRole("status")
          .filter({ hasText: /^アカウントの復旧が(始まりました|進行中です)。失効対象は/u })
          .first(),
      ).toBeVisible();
      await expect(
        owner.page.getByText("期限内で、最後の公開の前なら、この復旧を中止できます。"),
      ).toBeVisible();
      await shoot(owner.page, "devices-round", pictures);
      await owner.page.goto(webOrigin);
      await status(
        owner.page,
        "アカウントの復旧が始まりました。失効対象は端末とキットを合わせて 1 件です。心当たりがない場合は、端末一覧で復旧の状況を確認してください。",
      );
      await shoot(owner.page, "home-round", pictures);
    });

    await stage(
      "L138: a kit never diagnosed before the round reads the chain, sees the round and cancels it",
      async () => {
        // 回の前に開いていない、T の外の適格なキット。回の占有中でも公開鎖を読み（L138）、診断し、回を照会して中止する。
        const fresh = await world.kitPage();
        await openKit(fresh, first);
        await status(fresh, "権限ログが最初に読めなくなった位置");
        await button(fresh, "復旧を始める").click();
        await status(
          fresh,
          "別のキットでアカウントの復旧が進行中です。失効対象は端末とキットを合わせて 1 件です。",
        );
        await shoot(fresh, "kit-occupied-undiagnosed", pictures);
        await button(fresh, "この復旧を中止する").click();
        await status(
          fresh,
          "この回は終了しました。履歴の確認が終わるまで署名と設定の変更は止めています。",
        );
      },
    );

    await stage("the second kit begins another round after the cancellation", async () => {
      await secondKit.reload();
      await openKit(secondKit, second);
      await button(secondKit, "復旧を始める").click();
      await status(secondKit, "一覧の端末とキットを失効させます。");
    });

    await stage(
      "an eligible kit diagnosed before the round also cancels the next round before the publish intent",
      async () => {
        await button(firstKit, "復旧を始める").click();
        await status(
          firstKit,
          "別のキットでアカウントの復旧が進行中です。失効対象は端末とキットを合わせて 1 件です。",
        );
        await shoot(firstKit, "kit-occupied", pictures);
        await button(firstKit, "この復旧を中止する").click();
        await status(
          firstKit,
          "この回は終了しました。履歴の確認が終わるまで署名と設定の変更は止めています。",
        );
      },
    );

    const measured = {};
    await stage("the same kit begins, confirms S and D, and revokes after consent", async () => {
      measured.begin = Date.now();
      await button(firstKit, "このキットで復旧を始める").click();
      await status(
        firstKit,
        "一覧の端末とキットを失効させます。対象のキットはすぐ使えなくなります。",
      );
      const authors = firstKit.getByRole("list", { name: "範囲で書込み・委任" });
      await expect(authors.getByRole("listitem")).toHaveCount(1);
      await expect(authors).toContainText(author.key);
      await expect(firstKit.getByRole("list", { name: "範囲内に追加" })).toContainText("なし");
      await shoot(firstKit, "kit-targets", pictures);
      const revoke = button(firstKit, "一覧の端末とキットを失効させる");
      await expect(revoke).toBeDisabled();
      await firstKit
        .getByLabel("判定の見落としや不具合で、自分の端末も一覧に含まれることがあります。")
        .check();
      await firstKit
        .getByLabel("確定した失効は戻せません。失効させた端末は、後で登録し直せます。")
        .check();
      measured.consent = Date.now();
      await revoke.click();
      await status(firstKit, "一覧の失効を確認しました。復旧の完了はまだ確認できていません。");
      await expect
        .poll(() => db.devices().find(({ key }) => key === author.key)?.state)
        .toBe("revoked");
    });

    await stage(
      "a reloaded kit confirms the same round with the stored request (high 1)",
      async () => {
        await firstKit.reload();
        await openKit(firstKit, first);
        await button(firstKit, "復旧を始める").click();
        await status(
          firstKit,
          "この回の失効の要求は、前に同意して保存しています。同じ要求で失効を確かめます。",
        );
        await expect(
          firstKit.getByLabel("確定した失効は戻せません。失効させた端末は、後で登録し直せます。"),
        ).toHaveCount(0);
        await button(firstKit, "前の失効の要求を照合する").click();
        await status(firstKit, "一覧の失効を確認しました。復旧の完了はまだ確認できていません。");
      },
    );

    await stage("a new browser registers both purposes and publishes H+1", async () => {
      const [popup] = await Promise.all([
        firstKit.context().waitForEvent("page"),
        button(firstKit, "新しいブラウザで続ける").click(),
      ]);
      await status(
        popup,
        "この端末で復旧できました。端末一覧で見覚えのない端末がないか確かめ、アプリの許可を確認し直してください。",
      );
      measured.published = Date.now();
      await status(firstKit, "新しいブラウザから、公開の完了の報告を受けました。");
      await shoot(popup, "new-browser-done", pictures);
      await shoot(firstKit, "kit-published", pictures);
      await popup.close();
    });

    await stage("R-c2: N signs with a new approval and the original user key", async () => {
      const key = db.devices().find(({ name }) => name === "Recovered browser").key;
      await signWithNewApproval(world, recovered, key, userKey, "new approval on N");
    });

    await stage("the round ends with the expected members", () => {
      const rows = db.devices();
      const state = (key) => rows.find((row) => row.key === key)?.state;
      const [used, other] = kits;
      // 使ったキットは公開と同じ取引で自己失効し、もう一方のキットは T の外に残る。
      expect(state(used.key)).toBe("revoked");
      expect(state(author.key)).toBe("revoked");
      expect(["active", "revocation_pending"]).toContain(state(other.key));
      expect(
        rows.some(
          ({ name, state: current }) => name === "Recovered browser" && current === "active",
        ),
      ).toBe(true);
      const seconds = (measured.published - measured.begin) / 1000;
      appendFileSync(
        join(target, "measure.jsonl"),
        JSON.stringify({
          run: info.repeatEachIndex,
          beginToPublishedSeconds: seconds,
          consentToPublishedSeconds: (measured.published - measured.consent) / 1000,
        }) + "\n",
      );
      expect(seconds).toBeLessThan(ROUND_SECONDS);
      return expect(author.call("GET", "/v1/sync/records/after/0")).rejects.toThrow(": 403");
    });

    await stage(
      "R-c2: the paired browser verifies X..H itself, saves H+1 and resumes",
      async () => {
        // X で止まった表示のまま（読み込み直さない）のページで確認し直し、表示が消えること（読み直して H+1 を
        // 保存した）を待つ。周期の確認が先に消していれば、押さずに同じ結果を確かめる。
        const retry = button(paired.page, "もう一度確認する");
        await retry.evaluateAll(([present]) => {
          if (present instanceof HTMLButtonElement) present.click();
        });
        await expect(stopped).toHaveCount(0, { timeout: 60_000 });
        await expect(paired.page.getByText("登録し直してください")).toHaveCount(0);
        await paired.page.goto(`${webOrigin}/devices`);
        await expect(paired.page.getByText("Recovered browser").first()).toBeVisible();
        const pairedKey = db.devices().find(({ name }) => name === "Paired browser").key;
        await paired.ready(pairedKey);
        await oldPermissionStopped(server, existingClient, paired, userKey);
        await signWithNewApproval(world, paired, pairedKey, userKey, "new approval outside T");
        await shoot(paired.page, "paired-resumed", pictures);
      },
    );

    const restored = await world.newDevice();
    const replacementFile = server.kitPath("replacement.rime");
    await stage(
      "R-c2: the remaining kit crosses H+1 and recovers a new browser through 4.7",
      async () => {
        const before = new Set(db.devices().map(({ key }) => key));
        await recover(restored, second);
        await shoot(restored.page, "remaining-kit-recovered", pictures);
        const rows = db.devices();
        const [, other] = kits;
        expect(rows.find((row) => row.key === other.key)?.state).toBe("revoked");
        expect(
          rows.filter(
            ({ name, state: current }) => name === "Recovered browser" && current === "active",
          ),
        ).toHaveLength(2);
        const recipient = rows.find(({ key, kit }) => kit === null && !before.has(key));
        await signWithNewApproval(
          world,
          restored,
          recipient.key,
          userKey,
          "new approval after 4.7",
        );
        await restored.page.goto(kitOrigin);
        await replaceKit(restored.page, replacementFile);
        const replacement = db
          .devices()
          .find(({ kit, state }) => kit !== null && state === "active");
        expect(replacement.kit).toBeGreaterThan(other.kit);
        expect(server.keys()).toEqual(originalKeys);
      },
    );

    await stage("R-c2: the replacement kit recovers the account through a second H+1", async () => {
      const newWriter = await restored.context.newPage();
      await expect
        .poll(
          async () => {
            await newWriter.goto(`${webOrigin}/devices`);
            return db.published(account);
          },
          { timeout: 60_000, intervals: [2_000] },
        )
        .toBe(true);
      const fixtureWriter = await writer(await readDeviceSecret(newWriter));
      try {
        await fixtureWriter.appendMarked(Uint8Array.of(0x7b));
        // t460: N is an iPhone Safari tab (no Push API or Notification, not added to the home screen).
        const tab = await world.newTab();
        const kit = await beginAndRevoke(world, replacementFile, tab.page);
        const [next] = await Promise.all([
          kit.context().waitForEvent("page"),
          button(kit, "新しいブラウザで続ける").click(),
        ]);
        await status(
          next,
          "この端末で復旧できました。端末一覧で見覚えのない端末がないか確かめ、アプリの許可を確認し直してください。",
        );
        await next.getByRole("link", { name: "端末一覧を開く", exact: true }).click();
        await expect(next.getByRole("heading", { name: "端末", level: 1 })).toBeVisible();
        await expect(
          next.getByText(/^この Safari のタブでは、署名と通知は使えません。/u),
        ).toBeVisible();
        await expect(next.getByRole("navigation", { name: "メインメニュー" })).toHaveCount(0);
        await expect(next.getByText("この端末", { exact: true })).toBeVisible();
        expect(
          await next.evaluate(
            async () => (await navigator.serviceWorker.getRegistrations()).length,
          ),
        ).toBe(0);
        await shoot(next, "safari-tab-devices", pictures);
        expect(db.devices().find(({ key }) => key === fixtureWriter.key)?.state).toBe("revoked");
        expect(server.keys()).toEqual(originalKeys);
        await paired.page.goto(`${webOrigin}/devices`);
        await expect(paired.page.getByText("Recovered browser").first()).toBeVisible();
        await expect(stopped).toHaveCount(0);
      } finally {
        fixtureWriter.free();
      }
    });
  } finally {
    author.free();
    db.close();
  }
});
