import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";

import { ApiFailure } from "../api/index.ts";
import { serverInfo } from "../api/test-support.ts";

const fileBytes = Uint8Array.from([1, 2, 3]);
const mocks = vi.hoisted(() => ({
  open: vi.fn<typeof window.open>(),
  start: vi.fn<() => string>(),
  freeKey: vi.fn<() => void>(),
  activate: vi.fn<() => void>(),
  verify: vi.fn<() => Promise<void>>(),
  createObjectURL: vi.fn<() => string>(),
  revokeObjectURL: vi.fn<() => void>(),
}));

vi.mock("./recovery-runtime.ts", () => ({
  get kitOrigin() {
    return window.location.origin;
  },
  webOrigin: "https://web.example",
  apiOrigin: "https://api.example",
  loadKitWasm: () =>
    Promise.resolve({ DeviceKey: { generate: () => ({ publicKey: "kit", free: mocks.freeKey }) } }),
  recoveryError: () => "復旧エラー",
}));
vi.mock("./index.ts", () => ({
  MAX_KIT_BYTES: 64 * 1024,
  RecipientEnrollment: function () {
    return { invite: mocks.start, free() {}, retainLease() {} };
  },
  KitEnrollment: class {
    async activate(saveAndRead: (bytes: Uint8Array, generation: number) => Promise<Uint8Array>) {
      mocks.activate();
      return new Uint8Array(await saveAndRead(fileBytes.slice(), 1));
    }
    free() {}
  },
}));
vi.mock("./recovery-kit.ts", () => ({ verifySavedKit: mocks.verify }));
vi.mock("./writer-client.ts", () => ({
  registrationClient: (api: unknown) => api,
}));
vi.mock("../storage/index.ts", () => ({
  acquireRegistration: () => Promise.resolve({ writer: {}, end: () => Promise.resolve() }),
  Connection: function () {
    return { close() {} };
  },
}));

const { default: Page } = await import("../../../../kit/src/routes/+page.svelte");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function file(contents: Uint8Array) {
  return Object.assign(new File([Uint8Array.from(contents)], "rime-recovery-kit.json"), {
    arrayBuffer: () => Promise.resolve(Uint8Array.from(contents).buffer),
  });
}

function setup() {
  vi.stubGlobal("fetch", () => Promise.resolve(Response.json(serverInfo(2))));
  vi.spyOn(window, "open").mockImplementation(mocks.open);
  Object.defineProperties(URL, {
    createObjectURL: { value: mocks.createObjectURL, configurable: true },
    revokeObjectURL: { value: mocks.revokeObjectURL, configurable: true },
  });
  // jsdom has no scrolling.
  Element.prototype.scrollIntoView = scrolled;
  mocks.createObjectURL.mockReturnValue("blob:kit-file");
  mocks.start.mockReturnValue("rime-pair:test");
  return render(Page);
}

const scrolled = vi.fn<(this: Element) => void>();

async function startKit() {
  await fireEvent.click(screen.getByRole("button", { name: /最初のキットを作る/u }));
  expect(await screen.findByDisplayValue("rime-pair:test")).toBeTruthy();
}

test("the kit page creates an invite without a popup and completes only after read-back and log verification", async () => {
  const verified = Promise.withResolvers<void>();
  mocks.verify.mockReturnValue(verified.promise);
  setup();

  expect(screen.getByRole("button", { name: /復旧済みのブラウザで/u })).toBeTruthy();
  await startKit();
  expect(mocks.open).not.toHaveBeenCalled();

  await fireEvent.click(screen.getByRole("button", { name: "ファイルの作成へ進む" }));
  expect(
    (await screen.findByRole("link", { name: "新しいキットを保存" })).getAttribute("download"),
  ).toBe("rime-recovery-kit-1.json");
  const readBack = screen.getByLabelText("保存したファイル");
  await fireEvent.change(readBack, { target: { files: [file(Uint8Array.of(0))] } });
  expect((await screen.findByRole("alert")).textContent).toContain(
    "保存したファイルが一致しません",
  );
  expect(mocks.verify).not.toHaveBeenCalled();
  await fireEvent.change(readBack, { target: { files: [file(fileBytes)] } });
  expect(await screen.findByText(/「端末」のページに戻ってください/u)).toBeTruthy();
  expect(screen.queryByText(/新しいキットを確認しました/u)).toBeNull();
  expect(mocks.verify).toHaveBeenCalledTimes(1);
  verified.resolve();
  expect(await screen.findByText(/新しいキットを確認しました/u)).toBeTruthy();
  expect(mocks.revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:kit-file");
});

test("closing the kit page before read-back revokes the download and frees the kit key", async () => {
  const { unmount } = setup();
  await startKit();
  await fireEvent.click(screen.getByRole("button", { name: "ファイルの作成へ進む" }));
  expect(await screen.findByRole("link", { name: "新しいキットを保存" })).toBeTruthy();
  unmount();
  await vi.waitFor(() => {
    expect(mocks.freeKey).toHaveBeenCalledTimes(1);
  });
  expect(mocks.revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:kit-file");
  expect(mocks.verify).not.toHaveBeenCalled();
});

test("an expired enrollment frees the old key and can generate a fresh invitation", async () => {
  mocks.activate.mockImplementationOnce(() => {
    throw new ApiFailure("enrollment_closed");
  });
  setup();
  await startKit();
  await fireEvent.click(screen.getByRole("button", { name: "ファイルの作成へ進む" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(mocks.freeKey).toHaveBeenCalledTimes(1);
  await fireEvent.click(screen.getByRole("button", { name: "戻る" }));
  await startKit();
  expect(mocks.start).toHaveBeenCalledTimes(2);
});

// t549: after the other tab or a long page, the one thing to press next must not be out of sight.
test("the save link is brought into view when the file is ready", async () => {
  setup();
  await startKit();
  await fireEvent.click(screen.getByRole("button", { name: "ファイルの作成へ進む" }));
  const save = await screen.findByRole("link", { name: "新しいキットを保存" });
  await vi.waitFor(() => {
    expect(scrolled.mock.contexts).toEqual([save]);
  });
});

test("copying the code says that it was copied", async () => {
  const write = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();
  setup();
  vi.stubGlobal("navigator", { clipboard: { writeText: write } });
  await startKit();
  await fireEvent.click(screen.getByRole("button", { name: "コードをコピー" }));
  expect(await screen.findByText("コピーしました。")).toBeTruthy();
  expect(write).toHaveBeenCalledExactlyOnceWith("rime-pair:test");
});
