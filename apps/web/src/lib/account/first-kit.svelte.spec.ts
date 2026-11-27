import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";

const fileBytes = Uint8Array.from([1, 2, 3]);
const mocks = vi.hoisted(() => ({
  open: vi.fn<typeof window.open>(),
  start: vi.fn<() => string>(),
  verify: vi.fn<() => Promise<void>>(),
  createObjectURL: vi.fn<() => string>(),
  revokeObjectURL: vi.fn<() => void>(),
}));

vi.mock("./recovery-runtime.ts", () => ({
  get kitOrigin() {
    return window.location.origin;
  },
  webOrigin: "https://web.example",
  loadKitWasm: () =>
    Promise.resolve({ DeviceKey: { generate: () => ({ publicKey: "kit", free() {} }) } }),
  recoveryError: () => "復旧エラー",
}));
vi.mock("./index.ts", () => ({
  MAX_KIT_BYTES: 64 * 1024,
  RecipientEnrollment: function () {
    return { invite: mocks.start, free() {} };
  },
  KitEnrollment: class {
    async activate(saveAndRead: (bytes: Uint8Array) => Promise<Uint8Array>) {
      return new Uint8Array(await saveAndRead(fileBytes.slice()));
    }
    free() {}
  },
}));
vi.mock("./recovery-kit.ts", () => ({ verifySavedKit: mocks.verify }));
vi.mock("../storage/index.ts", () => ({
  Connection: function () {
    return { close() {} };
  },
}));

const { default: Page } = await import("../../../../kit/src/routes/+page.svelte");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function file(contents: Uint8Array) {
  return Object.assign(new File([Uint8Array.from(contents)], "rime-recovery-kit.json"), {
    arrayBuffer: () => Promise.resolve(Uint8Array.from(contents).buffer),
  });
}

test("the kit page creates an invite without a popup and completes only after read-back and log verification", async () => {
  vi.spyOn(window, "open").mockImplementation(mocks.open);
  Object.defineProperties(URL, {
    createObjectURL: { value: mocks.createObjectURL, configurable: true },
    revokeObjectURL: { value: mocks.revokeObjectURL, configurable: true },
  });
  mocks.createObjectURL.mockReturnValue("blob:kit-file");
  mocks.start.mockReturnValue("rime-pair:test");
  const verified = Promise.withResolvers<void>();
  mocks.verify.mockReturnValue(verified.promise);
  render(Page);

  expect(screen.getByRole("button", { name: /復旧済みのブラウザで/u })).toBeTruthy();
  await fireEvent.click(screen.getByRole("button", { name: /最初のキットを作る/u }));
  expect(await screen.findByDisplayValue("rime-pair:test")).toBeTruthy();
  expect(mocks.open).not.toHaveBeenCalled();

  await fireEvent.click(screen.getByRole("button", { name: "ファイルの作成へ進む" }));
  expect(await screen.findByRole("link", { name: "新しいキットを保存" })).toBeTruthy();
  const readBack = screen.getByLabelText("保存したファイル");
  await fireEvent.change(readBack, { target: { files: [file(Uint8Array.of(0))] } });
  expect((await screen.findByRole("alert")).textContent).toContain(
    "保存したファイルが一致しません",
  );
  expect(mocks.verify).not.toHaveBeenCalled();
  await fireEvent.change(readBack, { target: { files: [file(fileBytes)] } });
  expect(await screen.findByText(/公開した権限ログを確認しています/u)).toBeTruthy();
  expect(screen.queryByText(/新しいキットを確認しました/u)).toBeNull();
  expect(mocks.verify).toHaveBeenCalledTimes(1);
  verified.resolve();
  expect(await screen.findByText(/新しいキットを確認しました/u)).toBeTruthy();
  expect(mocks.revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:kit-file");
});
