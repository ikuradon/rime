import { cleanup, render, screen, waitFor } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { RegistrationUnverified } from "../../lib/ui/registration-unverified.ts";
import { NotStarted } from "../../lib/ui/not-started.ts";
import { RegistrationInviteNeeded } from "../../lib/ui/registration-invite-needed.ts";

const mocks = vi.hoisted(() => ({
  run: vi.fn<(nsec?: string, invite?: string) => Promise<unknown>>(),
  start: vi.fn<(rt: unknown, input: { kind: string }) => Promise<unknown>>(),
  resume: vi.fn<(...args: unknown[]) => unknown>(),
  adopt: vi.fn<() => Promise<void>>(),
  abandon: vi.fn<() => Promise<string>>(),
  resuming: false,
}));

vi.mock("$app/navigation", () => ({
  beforeNavigate: vi.fn<() => void>(),
  goto: vi.fn<() => void>(),
}));
vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));
vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: {
    get phase() {
      return mocks.resuming ? "registering" : "none";
    },
    get info() {
      return { registration: mocks.resuming ? "invite" : "open" };
    },
    rt: {},
    get boot() {
      return mocks.resuming
        ? { kind: "registering", key: {}, saved: { kind: "dkg" } }
        : { kind: "none" };
    },
    adopt: mocks.adopt,
  },
}));
vi.mock("../../lib/ui/registration-flow.ts", () => ({
  Registration: { start: mocks.start, resume: mocks.resume },
}));

const { default: Page } = await import("./+page.svelte");

beforeEach(() => {
  mocks.run.mockResolvedValue({ account: {}, persistent: true });
  mocks.start.mockResolvedValue({ kind: "import", step: "user", run: mocks.run });
  mocks.resume.mockReturnValue({
    kind: "dkg",
    step: "account",
    run: mocks.run,
    abandon: mocks.abandon,
  });
});
afterEach(() => {
  cleanup();
  mocks.resuming = false;
  vi.clearAllMocks();
});

test("a verified registration asks for the existing invite field and reuses its registration", async () => {
  mocks.resuming = true;
  mocks.run.mockRejectedValueOnce(new RegistrationInviteNeeded());
  render(Page);
  const user = userEvent.setup();
  expect(screen.queryByLabelText("招待コード")).toBeNull();
  await user.click(screen.getByRole("button", { name: "続ける" }));
  const invite = await screen.findByLabelText<HTMLInputElement>("招待コード");
  const submit = screen.getByRole("button", { name: "続ける" });
  expect(submit).toHaveProperty("disabled", true);
  await user.type(invite, "  retry-code  ");
  await user.click(submit);
  expect(await screen.findByText(/復旧キットを作って安全な場所/u)).toBeTruthy();
  expect(mocks.resume).toHaveBeenCalledTimes(1);
  expect(mocks.start).not.toHaveBeenCalled();
  expect(mocks.run).toHaveBeenLastCalledWith(undefined, "retry-code");
});

test("a registration already bound to its account continues without asking again", async () => {
  mocks.resuming = true;
  render(Page);
  await userEvent.setup().click(screen.getByRole("button", { name: "続ける" }));
  expect(await screen.findByText(/復旧キットを作って安全な場所/u)).toBeTruthy();
  expect(screen.queryByLabelText("招待コード")).toBeNull();
  expect(mocks.run.mock.calls).toEqual([[undefined]]);
  expect(mocks.start).not.toHaveBeenCalled();
});

test("an unverifiable reservation shows a stop message without asking for an invite", async () => {
  mocks.resuming = true;
  mocks.run.mockRejectedValueOnce(new RegistrationUnverified());
  render(Page);
  await userEvent.setup().click(screen.getByRole("button", { name: "続ける" }));
  expect((await screen.findByRole("alert")).textContent).toContain("処理を停止しました");
  expect(screen.queryByLabelText("招待コード")).toBeNull();
  expect(mocks.start).not.toHaveBeenCalled();
});

test("start over reports checking when the previous creation has an uncertain result", async () => {
  mocks.resuming = true;
  mocks.abandon.mockResolvedValue("checking");
  render(Page);
  await userEvent.setup().click(screen.getByRole("button", { name: "最初からやり直す" }));
  expect(mocks.abandon).toHaveBeenCalledOnce();
  expect((await screen.findByRole("alert")).textContent).toContain(
    "確認のため「続ける」を押してください。",
  );
  await userEvent.setup().click(screen.getByRole("button", { name: "続ける" }));
  expect(mocks.run).toHaveBeenCalledOnce();
  expect(mocks.start).not.toHaveBeenCalled();
});

test("import shows the limits first and stays disabled until they are acknowledged", async () => {
  render(Page);
  const user = userEvent.setup();
  await user.click(screen.getByLabelText(/いま使っている鍵（nsec）を取り込む/u));
  expect(screen.getByRole("note").textContent).toContain("同じ鍵で署名できます");
  expect(screen.getByRole("note").textContent).toContain("新しい鍵を作ってください");
  const nsec = screen.getByLabelText("nsec");
  await user.type(nsec, "nsec1example");
  const submit = screen.getByRole("button", { name: "取り込んで登録する" });
  expect(submit).toHaveProperty("disabled", true);
  await user.click(screen.getByLabelText(/この限界を理解したうえで/u));
  expect(submit).toHaveProperty("disabled", false);
});

test("the nsec field switches off autocomplete, spellcheck and password managers", async () => {
  render(Page);
  await userEvent.setup().click(screen.getByLabelText(/いま使っている鍵（nsec）を取り込む/u));
  const nsec = screen.getByLabelText<HTMLInputElement>("nsec");
  expect(nsec.getAttribute("type")).toBe("password");
  expect(nsec.getAttribute("autocomplete")).toBe("off");
  expect(nsec.getAttribute("spellcheck")).toBe("false");
  expect(nsec.getAttribute("autocapitalize")).toBe("off");
  expect(nsec.getAttribute("autocorrect")).toBe("off");
  expect("1pIgnore" in nsec.dataset).toBe(true);
  expect(nsec.dataset["lpignore"]).toBe("true");
});

test("the nsec is passed once to the registration and cleared from the field", async () => {
  mocks.run.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "unavailable" }));
  render(Page);
  const user = userEvent.setup();
  await user.click(screen.getByLabelText(/いま使っている鍵（nsec）を取り込む/u));
  await user.click(screen.getByLabelText(/この限界を理解したうえで/u));
  await user.type(screen.getByLabelText("nsec"), "  nsec1example  ");
  await user.click(screen.getByRole("button", { name: "取り込んで登録する" }));
  await waitFor(() => {
    expect(mocks.run).toHaveBeenCalledWith("nsec1example");
  });
  expect(mocks.start).toHaveBeenCalledWith(
    {},
    expect.objectContaining({ kind: "import" }),
    expect.any(AbortSignal),
  );
  const fields = document.querySelectorAll<HTMLInputElement>("input[type=password]");
  expect([...fields].every((field) => field.value === "")).toBe(true);
});

test("switching back to a new key clears the typed nsec and the acknowledgement", async () => {
  render(Page);
  const user = userEvent.setup();
  await user.click(screen.getByLabelText(/いま使っている鍵（nsec）を取り込む/u));
  await user.type(screen.getByLabelText("nsec"), "nsec1example");
  await user.click(screen.getByLabelText(/この限界を理解したうえで/u));
  await user.click(screen.getByLabelText(/新しい鍵を作る/u));
  await user.click(screen.getByLabelText(/いま使っている鍵（nsec）を取り込む/u));
  expect(screen.getByLabelText<HTMLInputElement>("nsec").value).toBe("");
  expect(screen.getByLabelText<HTMLInputElement>(/この限界を理解したうえで/u).checked).toBe(false);
});

test("a failing start leaves no nsec in the field", async () => {
  mocks.start.mockRejectedValueOnce(new Error("boom"));
  render(Page);
  const user = userEvent.setup();
  await user.click(screen.getByLabelText(/いま使っている鍵（nsec）を取り込む/u));
  await user.click(screen.getByLabelText(/この限界を理解したうえで/u));
  await user.type(screen.getByLabelText("nsec"), "nsec1example");
  await user.click(screen.getByRole("button", { name: "取り込んで登録する" }));
  await screen.findByRole("alert");
  const fields = document.querySelectorAll<HTMLInputElement>("input[type=password]");
  expect([...fields].every((field) => field.value === "")).toBe(true);
});

test("a start that the browser ended says so and names only the inputs it cleared", async () => {
  mocks.start.mockRejectedValue(new NotStarted());
  render(Page);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "登録する" }));
  const begun = "登録を始められませんでした。まだ何も登録していません。";
  expect((await screen.findByRole("alert")).textContent).toBe(`${begun}もう一度お試しください。`);

  await user.click(screen.getByLabelText(/いま使っている鍵（nsec）を取り込む/u));
  await user.click(screen.getByLabelText(/この限界を理解したうえで/u));
  await user.type(screen.getByLabelText("nsec"), "nsec1example");
  await user.click(screen.getByRole("button", { name: "取り込んで登録する" }));
  await screen.findByText(`${begun}入力した nsecは消したので、もう一度入れてください。`);
  mocks.start.mockReset();
});

test("a continuation that the browser ended does not say that nothing is registered", async () => {
  mocks.resuming = true;
  mocks.run.mockRejectedValueOnce(new NotStarted());
  render(Page);
  await userEvent.setup().click(screen.getByRole("button", { name: "続ける" }));
  const text = (await screen.findByRole("alert")).textContent;
  expect(text).toContain("登録の続きを始められませんでした。前に済んだところは変わっていません。");
  expect(text).not.toContain("何も登録していません");
});
