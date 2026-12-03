// 照合コードの欄（SAS-C 7.1・7.2）。
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vite-plus/test";
import SasCodeEntry from "./SasCodeEntry.svelte";
import { deriveSasSid } from "../../pairing/sas-code.ts";

afterEach(cleanup);

test("passes the lower-case sid of an upper-case code with spaces; only the sid leaves the field", async () => {
  const onSubmit = vi.fn<(sid: string) => void>();
  render(SasCodeEntry, { disabled: false, onSubmit });
  const code = screen.getByLabelText<HTMLInputElement>("照合コード（8 桁の数字）");
  const submit = screen.getByRole<HTMLButtonElement>("button", { name: "絵文字で照合する" });
  expect(code.id).toBe("sas-code");
  expect(code.getAttribute("autocapitalize")).toBe("off");
  expect(submit.disabled).toBe(true);
  const user = userEvent.setup();
  await user.click(code);
  await user.paste(`  ${"AB".repeat(16)}  `);
  expect(submit.disabled).toBe(false);
  await fireEvent.click(submit);
  expect(onSubmit.mock.calls).toEqual([["ab".repeat(16)]]);
});

test("disabled (busy, full, or a stopping attempt) refuses even a direct submit", async () => {
  const onSubmit = vi.fn<(sid: string) => void>();
  render(SasCodeEntry, { disabled: true, onSubmit });
  const code = screen.getByLabelText<HTMLInputElement>("照合コード（8 桁の数字）");
  await fireEvent.input(code, { target: { value: "cd".repeat(16) } });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "絵文字で照合する" }).disabled).toBe(
    true,
  );
  await fireEvent.submit(screen.getByRole("form", { name: "照合コード" }));
  expect(onSubmit).not.toHaveBeenCalled();
});

test("F2: typing a ninth digit preserves the eight digits and the ability to submit", async () => {
  const onSubmit = vi.fn<(sid: string) => void>();
  render(SasCodeEntry, { disabled: false, onSubmit });
  const code = screen.getByRole<HTMLInputElement>("textbox");
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "絵文字で照合する" });
  const user = userEvent.setup();
  await user.type(code, "012345678");
  expect(code.value).toBe("01234567");
  expect(button.disabled).toBe(false);
  expect(screen.queryByText("8 桁より多い数字が貼り付けられました。")).toBeNull();
  await user.click(button);
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith(deriveSasSid("01234567"));
});

test("F3: describes one field and announces each transition to eight digits", async () => {
  const onSubmit = vi.fn<(sid: string) => void>();
  render(SasCodeEntry, { disabled: false, onSubmit });
  const code = screen.getByRole<HTMLInputElement>("textbox", { name: "照合コード（8 桁の数字）" });
  const user = userEvent.setup();
  expect(screen.getAllByRole("textbox")).toEqual([code]);
  expect(code.getAttribute("inputmode")).toBe("numeric");
  expect(code.getAttribute("autocomplete")).toBe("one-time-code");
  expect(code.getAttribute("pattern")).toBe("[0-9]*");
  expect(code.getAttribute("autocorrect")).toBe("off");
  expect(code.getAttribute("spellcheck")).toBe("false");
  expect(code.getAttribute("enterkeyhint")).toBe("go");
  expect(code.getAttribute("aria-describedby")).toBe("sas-code-help");
  expect(document.querySelector("#sas-code-help")?.textContent?.trim()).toBe(
    "追加する端末の画面に出ている 8 桁の数字を入力してください。",
  );
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "絵文字で照合する" });
  await user.type(code, "0123456");
  await fireEvent.submit(screen.getByRole("form", { name: "照合コード" }));
  expect(button.disabled).toBe(true);
  expect(screen.queryByText("8 桁を入力しました")).toBeNull();
  await user.keyboard("7");
  const announcement = screen.getByText("8 桁を入力しました");
  expect(announcement.getAttribute("aria-live")).toBe("polite");
  expect(document.querySelectorAll(".cells[aria-hidden=true] span")).toHaveLength(8);
  expect(button.disabled).toBe(false);
  await user.keyboard("{Backspace}");
  expect(code.value).toBe("0123456");
  expect(button.disabled).toBe(true);
  expect(announcement.textContent).toBe("");
  await user.keyboard("8");
  expect(screen.getByText("8 桁を入力しました")).toBe(announcement);
  expect(onSubmit).not.toHaveBeenCalled();
  await user.click(button);
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith(deriveSasSid("01234568"));
  await user.click(
    screen.getByRole("button", { name: "32 桁の英数字のコードを入力する（古い形）" }),
  );
  expect(announcement.textContent).toBe("");
});

test("handles normalized clipboard and selection, preserves valid digits when rejecting a paste", async () => {
  const onSubmit = vi.fn<(sid: string) => void>();
  render(SasCodeEntry, { disabled: false, onSubmit });
  const input = screen.getByRole<HTMLInputElement>("textbox");
  const user = userEvent.setup();
  await user.click(input);
  await user.paste("０１２３−４５６７");
  expect(input.value).toBe("01234567");
  expect(input.selectionStart).toBe(8);
  input.setSelectionRange(2, 5);
  await user.paste("⑦");
  expect(screen.getByText("数字だけを入力してください。").getAttribute("aria-live")).toBe("polite");
  expect(input.value).toBe("01234567");
  expect([input.selectionStart, input.selectionEnd]).toEqual([2, 5]);
  await user.paste("123456789");
  expect(screen.getByText("8 桁より多い数字が貼り付けられました。")).toBeDefined();
  await fireEvent.submit(screen.getByRole("form", { name: "照合コード" }));
  expect(onSubmit).not.toHaveBeenCalled();
  await user.keyboard("{Backspace}");
  expect(input.value).toBe("01567");
  await user.paste("0000-0000");
  expect(input.value).toBe("00000000");
  await user.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith(deriveSasSid("00000000"));
});

test("explicit legacy entry supports typing and refuses a zero sid", async () => {
  const onSubmit = vi.fn<(sid: string) => void>();
  render(SasCodeEntry, { disabled: false, onSubmit });
  const user = userEvent.setup();
  await user.click(
    screen.getByRole("button", { name: "32 桁の英数字のコードを入力する（古い形）" }),
  );
  const code = screen.getByRole<HTMLInputElement>("textbox", {
    name: "照合コード（32 桁の英数字）",
  });
  expect(code.getAttribute("inputmode")).toBe("text");
  await user.paste("0".repeat(32));
  expect(code.value).toBe("");
  await fireEvent.submit(screen.getByRole("form", { name: "照合コード" }));
  expect(onSubmit).not.toHaveBeenCalled();
  await user.type(code, "Ab".repeat(16));
  await user.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith("ab".repeat(16));
});
