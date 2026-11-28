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

test("explains the single transfer path with the 72-hour wait and cancellation", () => {
  render(Transfer);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("nsec の移管について");
  expect(screen.getByText(/nsec を扱う手続きは、この移管の 1 本です/u)).toBeTruthy();
  const steps = within(screen.getByRole("list", { name: "移管のながれ" })).getAllByRole("listitem");
  expect(
    steps.map((step) => step.querySelector("b")?.textContent?.replace(/（.*）$/u, "")),
  ).toEqual(["証明を送る", "72 時間待つ", "移管が確定する"]);
  expect(steps[0]?.textContent).toContain("nsec そのものはサーバに送りません");
  expect(steps[1]?.textContent).toContain("元の端末から取り消せます");
  expect(steps[2]?.textContent).toContain("元のアカウントの、この鍵の端末はすべて失効します");
  expect(
    screen.getByText("元のアカウントに使える端末がないときは、待たずにすぐ移管します。"),
  ).toBeTruthy();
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
