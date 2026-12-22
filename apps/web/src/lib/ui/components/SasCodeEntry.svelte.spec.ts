// 照合コードの欄（SAS-C 7.1・7.2）。
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vite-plus/test";
import SasCodeEntry from "./SasCodeEntry.svelte";
import { deriveSasSid } from "../../pairing/sas-code.ts";

afterEach(cleanup);

/** The eight boxes are not the default: the field takes the code as the other screen shows it. */
async function openBoxes(): Promise<void> {
  await fireEvent.click(screen.getByRole("button", { name: "8 桁の数字を枠に入力する" }));
}

test.each([
  ["32 characters", "3f0a".repeat(8), "3f0a".repeat(8)],
  ["32 characters that start with eight digits", "01234567".repeat(4), "01234567".repeat(4)],
  ["8 digits", "01234567", deriveSasSid("01234567")],
])("the default field takes %s as the new device shows them", async (_form, shown, sid) => {
  const onSubmit = vi.fn<(sid: string) => void>();
  render(SasCodeEntry, { disabled: false, onSubmit });
  const code = screen.getByRole<HTMLInputElement>("textbox");
  const user = userEvent.setup();
  await user.type(code, shown);
  expect(code.value).toBe(shown);
  await user.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith(sid);
});

test("passes the lower-case sid of an upper-case code with spaces; only the sid leaves the field", async () => {
  const onSubmit = vi.fn<(sid: string) => void>();
  render(SasCodeEntry, { disabled: false, onSubmit });
  const code = screen.getByLabelText<HTMLInputElement>("照合コード（32 桁の英数字）");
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
  const code = screen.getByLabelText<HTMLInputElement>("照合コード（32 桁の英数字）");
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
  await openBoxes();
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
  await openBoxes();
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
  await user.click(screen.getByRole("button", { name: "32 桁の英数字を入力する" }));
  expect(announcement.textContent).toBe("");
});

test("handles normalized clipboard and selection, preserves valid digits when rejecting a paste", async () => {
  const onSubmit = vi.fn<(sid: string) => void>();
  render(SasCodeEntry, { disabled: false, onSubmit });
  await openBoxes();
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

test("the default field supports typing and refuses a zero sid", async () => {
  const onSubmit = vi.fn<(sid: string) => void>();
  render(SasCodeEntry, { disabled: false, onSubmit });
  const user = userEvent.setup();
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

function must<T>(value: T | null): T {
  if (value === null) throw new Error("missing element");
  return value;
}

// Device check 2026-12-06 (iPhone): a tap on a middle box did not move the caret, and the compare button sat below the keyboard.
function paintBoxes(form: HTMLElement): void {
  // jsdom has no layout: eight 40px boxes side by side, the first starting at x=0.
  form.querySelectorAll(".cells span").forEach((span, index) => {
    span.getBoundingClientRect = () => new DOMRect(index * 40, 0, 40, 42);
  });
}

test("tapping a box moves the caret to that position, so the user can edit in the middle", async () => {
  render(SasCodeEntry, { disabled: false, onSubmit: vi.fn<(sid: string) => void>() });
  await openBoxes();
  const code = screen.getByRole<HTMLInputElement>("textbox");
  paintBoxes(screen.getByRole("form", { name: "照合コード" }));
  const user = userEvent.setup();
  await user.type(code, "0123456");
  // Box 2 (x 80-120): the caret goes before it when the tap is left of its centre, after it when right.
  code.setSelectionRange(7, 7);
  await fireEvent.click(code, { clientX: 90 });
  expect([code.selectionStart, code.selectionEnd]).toEqual([2, 2]);
  await user.keyboard("9");
  expect(code.value).toBe("01923456");
  await user.keyboard("{Backspace}");
  expect(code.value).toBe("0123456");
  expect(code.selectionStart).toBe(2);
  await fireEvent.click(code, { clientX: 130 });
  expect([code.selectionStart, code.selectionEnd]).toEqual([3, 3]);
  await fireEvent.click(code, { clientX: 5 });
  expect(code.selectionStart).toBe(0);
  // A tap past the typed digits stops after the last one.
  await fireEvent.click(code, { clientX: 300 });
  expect(code.selectionStart).toBe(7);
});

test("a tap keeps a range selection (long press, double tap, drag) as it is", async () => {
  render(SasCodeEntry, { disabled: false, onSubmit: vi.fn<(sid: string) => void>() });
  await openBoxes();
  const code = screen.getByRole<HTMLInputElement>("textbox");
  paintBoxes(screen.getByRole("form", { name: "照合コード" }));
  await userEvent.setup().type(code, "01234567");
  code.setSelectionRange(1, 4);
  await fireEvent.click(code, { clientX: 250 });
  expect([code.selectionStart, code.selectionEnd]).toEqual([1, 4]);
});

test("the tapped caret is applied again on the next frame when iOS moves it after the click", async () => {
  render(SasCodeEntry, { disabled: false, onSubmit: vi.fn<(sid: string) => void>() });
  await openBoxes();
  const code = screen.getByRole<HTMLInputElement>("textbox");
  paintBoxes(screen.getByRole("form", { name: "照合コード" }));
  await userEvent.setup().type(code, "0123456");
  code.focus();
  await fireEvent.click(code, { clientX: 90 });
  // iOS places its own caret after the click event.
  code.setSelectionRange(7, 7);
  await vi.waitFor(() => {
    expect(code.selectionStart).toBe(2);
  });
});

test("the compare button follows the boxes and is kept in view with them while the field has focus", async () => {
  render(SasCodeEntry, { disabled: false, onSubmit: vi.fn<(sid: string) => void>() });
  await openBoxes();
  const form = screen.getByRole("form", { name: "照合コード" });
  const code = screen.getByRole<HTMLInputElement>("textbox");
  const submit = screen.getByRole<HTMLButtonElement>("button", { name: "絵文字で照合する" });
  const toggle = screen.getByRole("button", { name: "32 桁の英数字を入力する" });
  const cells = must(form.querySelector<HTMLElement>(".cells"));
  // Order: boxes, then the compare button, then the switch to the old form.
  expect(cells.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(submit.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect([...form.querySelectorAll("button")].map((button) => button.textContent?.trim())).toEqual([
    "絵文字で照合する",
    "32 桁の英数字を入力する",
  ]);

  // The scroll container is the sheet body: 100..400 on screen. Only its own scrollTop moves.
  let scrollTop = 0;
  const port = document.body;
  Object.defineProperty(port, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = value;
    },
  });
  port.style.overflowY = "auto";
  port.getBoundingClientRect = () => new DOMRect(0, 100, 390, 300);
  try {
    // The button ends 30px below the visible part; the boxes are inside it.
    cells.getBoundingClientRect = () => new DOMRect(0, 200, 300, 42);
    submit.getBoundingClientRect = () => new DOMRect(0, 370, 300, 60);
    code.focus();
    await vi.waitFor(() => {
      expect(scrollTop).toBe(30);
    });

    // Boxes that would end up above the visible part win over the button: scroll back up by the difference.
    scrollTop = 0;
    cells.getBoundingClientRect = () => new DOMRect(0, 90, 300, 42);
    code.blur();
    code.focus();
    await vi.waitFor(() => {
      expect(scrollTop).toBe(20);
    });
  } finally {
    Reflect.deleteProperty(port, "scrollTop");
    port.style.overflowY = "";
  }
});

test("the page is not scrolled for the compare button while the field has no focus", async () => {
  render(SasCodeEntry, { disabled: false, onSubmit: vi.fn<(sid: string) => void>() });
  const submit = screen.getByRole<HTMLButtonElement>("button", { name: "絵文字で照合する" });
  const spy = vi.spyOn(submit, "getBoundingClientRect");
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      resolve();
    });
  });
  expect(spy).not.toHaveBeenCalled();
});
