// 照合コードの欄（docs/ui-s5-plan.md 6.1・8.2 の 6）。今の欄と同じ: 大文字と空白の 32 桁を小文字で渡す。
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vite-plus/test";
import SasCodeEntry from "./SasCodeEntry.svelte";

afterEach(cleanup);

test("passes the lower-case sid of an upper-case code with spaces; only the sid leaves the field", async () => {
  const onSubmit = vi.fn<(sid: string) => void>();
  render(SasCodeEntry, { disabled: false, onSubmit });
  const code = screen.getByLabelText<HTMLInputElement>("照合コード（カメラなし）");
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
  const code = screen.getByLabelText<HTMLInputElement>("照合コード（カメラなし）");
  await fireEvent.input(code, { target: { value: "cd".repeat(16) } });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "絵文字で照合する" }).disabled).toBe(
    true,
  );
  await fireEvent.submit(screen.getByRole("form", { name: "照合コード" }));
  expect(onSubmit).not.toHaveBeenCalled();
});
