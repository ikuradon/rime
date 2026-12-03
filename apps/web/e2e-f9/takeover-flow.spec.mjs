/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright and SQLite values. */
/* oxlint-disable eslint/max-lines-per-function, eslint/max-statements -- The scenario follows one takeover from the occupied round to the published H+1. */
// F9 結合試験 F3（t374 の F3、t396）: 製品のキットの画面からの原子的な交代を、復旧の完了まで通す
// （docs/i6-log-repair.md 377–380、488–489、497–498、L129 の交代の行）。
// 占有中の回 → 送る直前の照会で、示していた回が別の回（開始したキットが中止して始め直した）に変わっていれば送らない →
// 今の回を一つの要求（`replace` つきの begin）で交代 → 新しい占有者の同意と失効 → 旧い占有者 K1 の開いたままの画面は
// 失効の後も中止・確定ともサーバが 403、開き直しは件数だけ → 新しいブラウザ N が H+1 を一度だけ公開して保存し、新しい
// 許可で元の公開鍵の署名 → 旧い K1 は公開の後も何も中止しない → 回が終われば、退いた K1 は T の外の残るキットとして
// 4.7 で別のブラウザを復旧できる（交代で退くのはその回だけ。C6 の手順と同じ役割）。
// 交代の応答の喪失と再送、一覧の失敗は takeover.spec、保留の回への交代は takeover-hold.spec が扱う（ここでは繰り返さない）。
import { expect } from "@playwright/test";
import { recover } from "../e2e-i6/browser.mjs";
import { requestSignature, stage, test, verifySignature } from "../e2e-i6/flow.mjs";
import { kitOrigin } from "../e2e-i6/server.mjs";
import {
  CANCEL_REFUSED,
  CONFIRM_TARGETS,
  IN_PROGRESS,
  alert,
  button,
  countCancels,
  incident,
  kitPage,
  status,
} from "./hold-support.mjs";

const OCCUPIED =
  "別のキットでアカウントの復旧が進行中です。失効対象は端末とキットを合わせて 1 件です。";
const TAKEOVER = "この回を中止して、このキットで復旧を始める";
const TAKEN_OVER = "前の回を中止して、このキットで復旧を始めました。";
const ENDED = "この回は終了しました。履歴の確認が終わるまで署名と設定の変更は止めています。";
const REVOKED = "一覧の失効を確認しました。復旧の完了はまだ確認できていません。";
const SAVED =
  "この端末で復旧できました。端末一覧で見覚えのない端末がないか確かめ、アプリの許可を確認し直してください。";
const CONFIRM_SELF = "判定の見落としや不具合で、自分の端末も一覧に含まれることがあります。";
const CONFIRM_FINAL = "確定した失効は戻せません。失効させた端末は、後で登録し直せます。";

const isControl = (request) =>
  request.method() === "POST" && request.url().endsWith("/v1/sync/log-repair");
/** 交代の要求（`replace` つきの begin）。 */
const isTakeover = (request) => isControl(request) && request.postDataJSON()?.replace !== undefined;
/** 送る前の照会（世代 0 の begin。新しい回は始めない）。 */
const isQuery = (request) => isControl(request) && isQueryBody(request.postDataJSON());

/** 押した操作が送った制御の要求（POST /v1/sync/log-repair）の応答の状態を返す。 */
async function controlReply(page, press) {
  const [reply] = await Promise.all([
    page.waitForResponse((response) => isControl(response.request())),
    press(),
  ]);
  return reply.status();
}

const isQueryBody = (body) =>
  body?.action === "begin" && body.generation === 0 && body.replace === undefined;

const stateOf = (db, key) => db.devices().find((row) => row.key === key)?.state;

async function consent(page) {
  await page.getByLabel(CONFIRM_SELF).check();
  await page.getByLabel(CONFIRM_FINAL).check();
}

test.use({ protocol: "shared" });

test("F3: another kit takes over the occupied round from the kit screen and completes the repair; the replaced kit cannot take it back", async ({
  world,
}) => {
  const { server } = world;
  const { first, second, db, fixture, close } = await incident(world);
  try {
    const originalKeys = server.keys();
    const userKey = originalKeys.find(({ purpose }) => purpose === "user")?.key;
    expect(userKey).toBeDefined();
    const author = db.devices().find(({ kit }) => kit === null)?.key;
    expect(author).toBeDefined();
    const kitKeys = db.devices().filter(({ kit }) => kit !== null);
    expect(kitKeys).toHaveLength(2);
    const [replacedKit, takingKit] = kitKeys.map(({ key }) => key);

    const starter = await world.kitPage();
    await stage("K1 begins an ordinary round", async () => {
      await starter.goto(kitOrigin);
      await starter.getByLabel("復旧キットのファイル").setInputFiles(first);
      await button(starter, "復旧を始める").click();
      await status(starter, CONFIRM_TARGETS);
      expect(fixture.openGeneration()).toBe(1);
    });

    // N の窓は K2 の窓から開く（同じプロファイル）。K2 は回の前に診断していない T の外のキット（L138）。
    const recovered = await world.newDevice();
    const taker = recovered.page;
    await stage("K2, never diagnosed before the round, is offered the takeover", async () => {
      await taker.goto(kitOrigin);
      await taker.getByLabel("復旧キットのファイル").setInputFiles(second);
      await status(taker, "権限ログが最初に読めなくなった位置");
      await button(taker, "復旧を始める").click();
      await status(taker, OCCUPIED);
      await expect(button(taker, TAKEOVER)).toBeEnabled();
    });

    // K2 が送った制御の要求を順に記録する（照会・交代・同意の後の失効など）。
    const controls = [];
    taker.on("request", (request) => {
      if (isControl(request)) controls.push(request.postDataJSON());
    });
    const takeovers = () => controls.filter(({ replace }) => replace !== undefined);
    const takerCancels = countCancels(taker);

    await stage(
      "K1 cancels and begins again; K2's query before sending finds the other round and sends nothing",
      async () => {
        await button(starter, "中止する").click();
        await status(starter, ENDED);
        await button(starter, "このキットで復旧を始める").click();
        await status(starter, CONFIRM_TARGETS);
        expect(fixture.openGeneration()).toBe(2);
        // K2 の画面は世代 1 の回を示したまま。押すと送る前の照会が世代 2 の回を返し、交代は送らずにその回を示す。
        const from = controls.length;
        const [query] = await Promise.all([
          taker.waitForResponse((response) => isQuery(response.request())),
          button(taker, TAKEOVER).click(),
        ]);
        expect(query.status()).toBe(200);
        expect((await query.json()).round.generation).toBe(2);
        await status(taker, OCCUPIED);
        await expect(button(taker, TAKEOVER)).toBeEnabled();
        await expect(taker.getByText(TAKEN_OVER)).toHaveCount(0);
        await expect(taker.getByRole("alert")).toHaveCount(0);
        // この押下が送ったのは世代 0 の照会一つだけ。
        expect(controls.slice(from)).toHaveLength(1);
        expect(isQueryBody(controls[from])).toBe(true);
        expect(takeovers()).toHaveLength(0);
        expect(fixture.openGeneration()).toBe(2);
      },
    );

    const replaced = fixture.openRound();
    await stage("K2 replaces the current round in one request", async () => {
      const from = controls.length;
      // 送る直前の照会（世代 0）と、その応答の回を replace にした交代の応答を、それぞれの要求に絞って待つ。
      const [query, reply] = await Promise.all([
        taker.waitForResponse((response) => isQuery(response.request())),
        taker.waitForResponse((response) => isTakeover(response.request())),
        button(taker, TAKEOVER).click(),
      ]);
      expect(query.status()).toBe(200);
      expect(reply.status()).toBe(200);
      const found = (await query.json()).round;
      expect(found.generation).toBe(2);
      expect(found.repair_id.toUpperCase()).toBe(replaced.id);
      await status(taker, TAKEN_OVER);
      await status(taker, CONFIRM_TARGETS);
      // この押下では、世代 0 の照会一つが replace つきの begin 一つに先行する（その間に他の制御の要求は無い）。
      const sent = controls.slice(from);
      expect(sent.findIndex(({ replace }) => replace !== undefined)).toBe(1);
      expect(isQueryBody(sent[0])).toBe(true);
      expect(takeovers()).toHaveLength(1);
      const [body] = takeovers();
      expect(body.replace).toEqual(found);
      expect(body.action).toBe("begin");
      expect(body.generation).toBe(3);
      expect(body.replace.generation).toBe(2);
      expect(body.replace.repair_id.toUpperCase()).toBe(replaced.id);
      expect(takerCancels()).toBe(0);
      expect(fixture.openGeneration()).toBe(3);
      expect(fixture.openRound().id).not.toBe(replaced.id);
    });

    const round = fixture.openRound();
    await stage("K2 confirms its targets after consent and revokes them", async () => {
      const authors = taker.getByRole("list", { name: "範囲で書込み・委任" });
      await expect(authors.getByRole("listitem")).toHaveCount(1);
      await expect(authors).toContainText(author);
      await consent(taker);
      await button(taker, "一覧の端末とキットを失効させる").click();
      await status(taker, REVOKED);
      await expect
        .poll(() => db.devices().find(({ key }) => key === author)?.state)
        .toBe("revoked");
      expect(fixture.openRound()).toEqual(round);
    });

    await stage(
      "K1's open screen of the replaced round cannot cancel or confirm after K2's revocation",
      async () => {
        const starterCancels = countCancels(starter);
        // 中止の前の照会を、サーバは交代で退いた鍵（引継ぎ先の記録）として拒否する。中止は送らない。
        expect(await controlReply(starter, () => button(starter, "中止する").click())).toBe(403);
        await alert(starter, CANCEL_REFUSED);
        await expect(button(starter, TAKEOVER)).toHaveCount(0);
        await consent(starter);
        expect(
          await controlReply(starter, () =>
            button(starter, "一覧の端末とキットを失効させる").click(),
          ),
        ).toBe(403);
        await expect(starter.getByText(REVOKED)).toHaveCount(0);
        expect(starterCancels()).toBe(0);
        expect(fixture.openRound()).toEqual(round);
      },
    );

    await stage("K1 reopened shows only the count of the round", async () => {
      const reopened = await kitPage(world, first);
      await status(reopened, IN_PROGRESS);
      await expect(button(reopened, "もう一度確認する")).toBeVisible();
      for (const name of ["復旧を始める", "この復旧を中止する", "中止できる回を確かめる", TAKEOVER])
        // oxlint-disable-next-line eslint/no-await-in-loop -- each absent action is checked on the same screen
        await expect(button(reopened, name)).toHaveCount(0);
      await reopened.close();
      expect(fixture.openRound()).toEqual(round);
    });

    const head = fixture.head();
    await stage("N publishes H+1 once in K2's round and saves it", async () => {
      const [popup] = await Promise.all([
        taker.context().waitForEvent("page"),
        button(taker, "新しいブラウザで続ける").click(),
      ]);
      await status(popup, SAVED);
      await status(taker, "新しいブラウザから、公開の完了の報告を受けました。");
      await popup.close();
      expect(fixture.publications()).toEqual([{ id: round.id, seq: head + 1 }]);
      expect(fixture.head()).toBe(head + 1);
      expect(fixture.pending()).toBe(false);
      expect(fixture.openRound()).toBeUndefined();
    });

    await stage("N signs with a new approval and the original user key", async () => {
      const key = db.devices().find(({ name }) => name === "Recovered browser")?.key;
      expect(key).toBeDefined();
      await recovered.ready(key);
      const client = await world.connect(recovered);
      const { request, job } = await requestSignature(server, client, "new approval on N (F3)");
      await recovered.deliver(job);
      await verifySignature(server, client, request, userKey, key);
    });

    await stage("K1's open screen still cancels nothing after the publication", async () => {
      const starterCancels = countCancels(starter);
      // 中止の前の照会は、公開で回が終わり head が H+1 に進んだので、K1 の古い範囲を照合できない（409）。
      expect(await controlReply(starter, () => button(starter, "中止する").click())).toBe(409);
      await alert(starter, CANCEL_REFUSED);
      expect(starterCancels()).toBe(0);
      expect(fixture.publications()).toEqual([{ id: round.id, seq: head + 1 }]);
      // 使ったキット K2 は公開と同じ取引で自己失効し、退いた K1 は T の外に残る。
      expect(stateOf(db, takingKit)).toBe("revoked");
      expect(stateOf(db, author)).toBe("revoked");
      expect(["active", "revocation_pending"]).toContain(stateOf(db, replacedKit));
      expect(server.keys()).toEqual(originalKeys);
    });

    await stage(
      "the round is over: K1, which was replaced only in that round, recovers another browser through 4.7",
      async () => {
        const before = new Set(db.devices().map(({ key }) => key));
        await recover(await world.newDevice(), first);
        expect(stateOf(db, replacedKit)).toBe("revoked");
        expect(
          db
            .devices()
            .filter(
              ({ key, kit, state }) => kit === null && state === "active" && !before.has(key),
            ),
        ).toHaveLength(1);
        expect(server.keys()).toEqual(originalKeys);
      },
    );
  } finally {
    close();
  }
});
