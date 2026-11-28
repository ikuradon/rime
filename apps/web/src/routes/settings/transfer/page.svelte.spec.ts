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

test("separates the wait, the server's confirmation and finishing the import on this device", () => {
  render(Transfer);
  const steps = within(screen.getByRole("list", { name: "移管のながれ" })).getAllByRole("listitem");
  expect(
    steps.map((step) => step.querySelector("b")?.textContent?.replace(/（[^（）]*）$/u, "")),
  ).toEqual(["証明を送る（申請）", "待つ", "サーバで確定する", "この端末で取り込みを終える"]);
  expect(steps[0]?.textContent).toContain("nsec そのものはサーバに送りません");
  expect(steps[0]?.textContent).toContain("まだ移管は終わっていません");
  // 待機期間は、元のアカウントに使える端末があるときだけ
  expect(steps[1]?.textContent).toContain("使える端末があるときは、申請から 72 時間待ちます");
  expect(steps[1]?.textContent).toContain("元の端末から取り消せます");
  expect(steps[1]?.textContent).toContain("使える端末がないときは、待機期間はありません");
  // サーバでの確定は条件つき
  expect(steps[2]?.textContent).toContain("条件");
  expect(steps[2]?.textContent).toContain("24 時間以内に確定できなかったときは期限切れ");
  // 確定のあと、この端末で nsec を入れ直す
  expect(steps[3]?.textContent).toContain("nsec をもう一度入力して、取り込みを完了します");
  expect(steps[3]?.textContent).toContain("完了するまで、この端末ではこの鍵を使えません");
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
  expect(screen.getByText(/取り消せる 72 時間が、唯一の防御です/u)).toBeTruthy();
  expect(screen.getByText(/新しい鍵への乗り換えをおすすめします/u)).toBeTruthy();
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
