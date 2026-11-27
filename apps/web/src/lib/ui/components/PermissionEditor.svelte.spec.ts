import { cleanup, render, screen } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { Permissions } from "../../policy/index.ts";
import PermissionEditor from "./PermissionEditor.svelte";

afterEach(cleanup);

const initial = { methods: ["get_public_key", "sign_event"] as const, kinds: [{ from: 1, to: 1 }] };

test("submits the methods and kind ranges the user chose", async () => {
  const onsubmit = vi.fn<(permissions: Permissions) => void>();
  render(PermissionEditor, { initial, submitLabel: "承認する", onsubmit });
  const user = userEvent.setup();
  await user.click(screen.getByLabelText("暗号化する（NIP-44）"));
  await user.clear(screen.getByLabelText("署名を許す kind"));
  await user.type(screen.getByLabelText("署名を許す kind"), "1, 3-7");
  await user.click(screen.getByRole("button", { name: "承認する" }));
  expect(onsubmit).toHaveBeenCalledWith({
    methods: ["get_public_key", "sign_event", "nip44_encrypt"],
    kinds: [
      { from: 1, to: 1 },
      { from: 3, to: 7 },
    ],
  });
});

test("refuses unreadable kinds and drops kinds when signing is off", async () => {
  const onsubmit = vi.fn<(permissions: Permissions) => void>();
  render(PermissionEditor, { initial, submitLabel: "承認する", onsubmit });
  const user = userEvent.setup();
  await user.clear(screen.getByLabelText("署名を許す kind"));
  await user.type(screen.getByLabelText("署名を許す kind"), "abc");
  await user.click(screen.getByRole("button", { name: "承認する" }));
  expect(screen.getByRole("alert").textContent).toContain("kind");
  expect(onsubmit).not.toHaveBeenCalled();
  await user.click(screen.getByLabelText("イベントに署名する"));
  await user.click(screen.getByRole("button", { name: "承認する" }));
  expect(onsubmit).toHaveBeenCalledWith({ methods: ["get_public_key"], kinds: [] });
});
