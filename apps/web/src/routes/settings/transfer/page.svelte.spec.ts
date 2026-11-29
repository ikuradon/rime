import { cleanup, render, screen, within } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

const app = vi.hoisted(() => ({ phase: "ready" }));
vi.mock("../../../lib/ui/app.svelte.ts", () => ({ app }));
vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));

const { default: Transfer } = await import("./+page.svelte");

beforeEach(() => {
  app.phase = "ready";
});
afterEach(cleanup);

test("limits the single transfer path to a key already in use, and says a free key needs no transfer", () => {
  render(Transfer);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("nsec の移管について");
  expect(screen.getByText(/別のアカウントですでに使われているときの手続きです/u)).toBeTruthy();
  expect(
    screen.getByText(/別のアカウントで使われている鍵を移す手続きは、この移管の 1 本です/u),
  ).toBeTruthy();
  expect(screen.getByText(/どのアカウントでも使われていない nsec は、移管なしで/u)).toBeTruthy();
  expect(screen.queryByText(/nsec を扱う手続きは、この移管の 1 本です/u)).toBeNull();
});

test("separates the wait, the server's confirmation and finishing the import on the new account’s device", () => {
  render(Transfer);
  const steps = within(screen.getByRole("list", { name: "移管のながれ" })).getAllByRole("listitem");
  expect(
    steps.map((step) => step.querySelector("b")?.textContent?.replace(/（[^（）]*）$/u, "")),
  ).toEqual([
    "証明を送る（申請）",
    "待つ",
    "サーバで確定する",
    "新しいアカウントの端末で取り込みを終える",
  ]);
  expect(steps[0]?.textContent).toContain("nsec そのものはサーバに送りません");
  expect(steps[0]?.textContent).toContain(
    "新しいアカウントの登録画面で、nsec を持っていることを証明します",
  );
  expect(steps[0]?.textContent).toContain("まだ移管は終わっていません");
  // 取り消しの条件と期限は同じ場所に書く
  const wait = steps[1]?.textContent;
  expect(wait).toContain(
    "申請した時点で、元のアカウントにサーバ上で現役として登録されている端末があるときは、申請から 72 時間（確定の予定の時刻まで）待ちます",
  );
  expect(wait).toContain("確定の予定の時刻より前なら、元の端末から取り消せます");
  expect(wait).toContain("予定の時刻を過ぎると、まだ確定していなくても取り消せません");
  expect(wait).toContain(
    "現役として登録されている端末がないときは、待機期間がなく、取り消せません",
  );
  // 「確定していないあいだは取り消せる」とは書かない
  expect(document.body.textContent).not.toMatch(/まだ確定していない(?:あいだ|間)は取り消せ/u);
  expect(document.body.textContent).not.toContain("効く前に取り消せます");
  const start = document.body.textContent.replaceAll(/\s+/gu, " ");
  expect(start).toContain(
    "確定の予定の時刻より前なら取り消せます（予定の時刻を過ぎると取り消せません）",
  );
  // サーバでの確定は条件つきで、予定の時刻ちょうどとは約束しない
  const confirm = steps[2]?.textContent;
  expect(confirm).toContain("確定の予定の時刻のあと");
  expect(confirm).toContain(
    "鍵の持ち主が途中で変わっておらず、取り込みの準備が整っているなどの条件を満たせば",
  );
  expect(confirm).toContain("予定の時刻ちょうどに確定するとは限りません");
  expect(confirm).toContain("24 時間以内に確定できなかったときは期限切れ");
  // 確定のあと、新しいアカウントの端末で nsec を入れ直す
  expect(steps[3]?.textContent).toContain(
    "新しいアカウントの端末の登録画面で nsec をもう一度入力して、取り込みを完了します",
  );
  expect(steps[3]?.textContent).toContain(
    "完了するまで、新しいアカウントの端末ではこの鍵を使えません",
  );
});

test("says what stops on the old account: signing with this key, not the devices themselves", () => {
  render(Transfer);
  const text = document.body.textContent;
  expect(text).toContain("元の端末では、この鍵で署名できなくなります");
  expect(text).toContain("元の端末そのものは失効せず");
  expect(text).toContain("接続用の鍵（B）とほかのデータも残ります");
  // 端末全体が失効するように読める文は書かない
  expect(text).not.toContain("この鍵の端末はすべて失効");
  expect(text).not.toContain("待たずにすぐ移管します");
});

test("says the architecture's sentence about what an nsec can and cannot bring back", () => {
  render(Transfer);
  expect(screen.getByText("nsec で戻せるのは、あなたの npub の鍵だけです")).toBeTruthy();
  expect(
    screen.getByText(
      /以前の bunker URI、接続済みのクライアント、許可した操作を戻すには復旧キットが必要です。キットがない場合はクライアントをつなぎ直し、権限を設定し直してください。/u,
    ),
  ).toBeTruthy();
});

test("warns that anyone who knows the nsec can ask, and that the first holder keeps signing", () => {
  render(Transfer);
  expect(screen.getByText("nsec を知っている人は、だれでも移管を求められます")).toBeTruthy();
  // 唯一の防御は、申請時点で元のアカウントに現役として登録された端末がある場合の話。ない場合は取り消せない
  const danger = screen.getByText("nsec を知っている人は、だれでも移管を求められます").closest("p");
  expect(danger?.textContent).toContain(
    "申請した時点で、元のアカウントにサーバ上で現役として登録されている端末があるときは、確定の予定の時刻より前に",
  );
  expect(danger?.textContent).toContain(
    "現役として登録されている端末がないときは、待機期間がなく、取り消せません",
  );
  expect(document.body.textContent).not.toContain("唯一の防御");
  // 第三者が知っている場合に限る。同じ本人の正当な再登録には当てはめない
  expect(
    screen.getByText(
      /ほかの人もこの nsec を知っている場合は、新しい鍵への乗り換えを検討してください/u,
    ),
  ).toBeTruthy();
  expect(document.body.textContent).not.toContain("鍵はすでに漏れています");
  expect(
    screen.getByText("取り込む前の nsec を知っている人は、そのあとも署名できます"),
  ).toBeTruthy();
  expect(screen.getByText(/ほかのアプリ・保管場所から nsec を消してください/u)).toBeTruthy();
});

test("is an explanation only: no field takes an nsec, and the only links go to the devices page", () => {
  render(Transfer);
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(document.querySelector("input, textarea, form, button")).toBeNull();
  expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
    "/settings",
    "/devices",
  ]);
});

test("is closed to a device that has not registered", () => {
  app.phase = "none";
  render(Transfer);
  expect(screen.getByText("登録済みの端末でだけ使えます。")).toBeTruthy();
  expect(screen.queryByRole("list", { name: "移管のながれ" })).toBeNull();
});
