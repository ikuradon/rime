import { cleanup, render, screen, waitFor } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  run: vi.fn<(nsec?: string) => Promise<unknown>>(),
  start: vi.fn<(rt: unknown, input: { kind: string }) => Promise<unknown>>(),
  adopt: vi.fn<() => Promise<void>>(),
}));

vi.mock("$app/navigation", () => ({ goto: vi.fn<() => void>() }));
vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));
vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: {
    phase: "none",
    info: { registration: "open" },
    rt: {},
    boot: { kind: "none" },
    adopt: mocks.adopt,
  },
}));
vi.mock("../../lib/ui/registration-flow.ts", () => ({
  Registration: { start: mocks.start, resume: vi.fn<() => void>() },
  forgetRegistration: vi.fn<() => void>(),
}));

const { default: Page } = await import("./+page.svelte");

beforeEach(() => {
  mocks.run.mockResolvedValue({ account: {}, persistent: true });
  mocks.start.mockResolvedValue({ kind: "import", step: "user", run: mocks.run });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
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
  expect(mocks.start).toHaveBeenCalledWith({}, expect.objectContaining({ kind: "import" }));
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
