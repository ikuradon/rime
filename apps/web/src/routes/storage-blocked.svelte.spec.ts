import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { File } from "node:buffer";
import { locks } from "node:worker_threads";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { Connection, currentDevicePublicKey, SchemaOutdatedError } from "../lib/storage/index.ts";
import { freshFactory, rawDb, tab } from "../lib/storage/test-support.ts";
import type { DbSource } from "../lib/storage/index.ts";
import type * as recoveryRuntime from "../lib/account/recovery-runtime.ts";
import type * as recoveryKit from "../lib/account/recovery-kit.ts";
import type * as runtimeModule from "../lib/ui/runtime.ts";
import { serverInfo } from "../lib/api/test-support.ts";

vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));
vi.mock("$app/navigation", () => ({ beforeNavigate: () => {}, replaceState: () => {} }));
vi.mock("../lib/ui/runtime.ts", async (original) => ({
  ...(await original<typeof runtimeModule>()),
  runtime: (onBlocked: () => void) =>
    Promise.resolve({
      db: new Connection({ onBlocked }),
      wasm: {},
      origin: location.origin,
      transport: () => Promise.reject(new Error("offline")),
    }),
}));
vi.mock("../lib/account/recovery-runtime.ts", async (original) => ({
  ...(await original<typeof recoveryRuntime>()),
  webOrigin: location.origin,
  apiOrigin: location.origin,
  kitOrigin: location.origin,
  loadKitWasm: () =>
    Promise.resolve({
      DeviceKey: { generate: () => ({ publicKey: "ab".repeat(32), free: () => {} }) },
      PairingSession: { create: () => ({ invite: () => "rime-pair:fixture", free: () => {} }) },
    }),
}));
vi.mock("../lib/account/recovery.ts", () => ({
  RecoveryBrowser: {
    async open(_wasm: unknown, db: DbSource) {
      await currentDevicePublicKey(db);
      return {
        resumeRepair: () => Promise.resolve("none"),
        completeIfRevoked: () => Promise.resolve(true),
        free: () => {},
      };
    },
  },
}));
vi.mock("../lib/account/recovery-kit.ts", async (original) => ({
  ...(await original<typeof recoveryKit>()),
  RecoveryKit: {
    async open(_wasm: unknown, db: DbSource) {
      await currentDevicePublicKey(db);
      return { free: () => {} };
    },
  },
}));

beforeEach(() => {
  // jsdom has no scrolling.
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function oldTab(name: string) {
  const factory = freshFactory();
  vi.stubGlobal("indexedDB", factory);
  Object.defineProperty(navigator, "locks", { configurable: true, value: locks });
  const setup = tab(factory, 4, { name });
  await rawDb(setup);
  // Open a v4 tab that ignores versionchange, then keep it open until the UI asks to close it.
  const old = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(name, 4);
    request.addEventListener("success", () => {
      resolve(request.result);
    });
    request.addEventListener("error", () => {
      reject(request.error ?? new Error("v4 fixture failed"));
    });
  });
  setup.close();
  return { factory, old };
}

const closeOtherTabs = /古いタブを閉じてください/u;

test("home, register and join show the blocked upgrade and resume boot when the old tab closes", async () => {
  const { default: Home } = await import("./+page.svelte");
  const { default: Register } = await import("./register/+page.svelte");
  const { default: Join } = await import("./join/+page.svelte");
  const { app } = await import("../lib/ui/app.svelte.ts");
  render(Home);
  render(Register);
  render(Join);
  const { factory, old } = await oldTab("rime");
  const booting = app.init();
  try {
    expect(await screen.findAllByText(closeOtherTabs)).toHaveLength(3);
    expect(app.phase).toBe("loading");
    expect(old.version).toBe(4);
  } finally {
    old.close();
    await booting;
  }
  try {
    expect(screen.queryByText(closeOtherTabs)).toBeNull();
    expect(await screen.findByRole("link", { name: "アカウントを登録する" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "登録する" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "招待コードを作る" })).toBeTruthy();
    await expect(rawDb(tab(factory, 4))).rejects.toBeInstanceOf(SchemaOutdatedError);
  } finally {
    app.rt?.db.close();
  }
});

test("the recovery page shows the blocked upgrade and continues recovery", async () => {
  const { default: Recover } = await import("./recover/+page.svelte");
  const { old } = await oldTab("rime");
  render(Recover);
  await fireEvent.click(screen.getByRole("button", { name: "復旧を再開" }));
  try {
    expect(await screen.findByText(closeOtherTabs)).toBeTruthy();
  } finally {
    old.close();
  }
  expect(await screen.findByText("このブラウザを復旧しました。")).toBeTruthy();
  expect(screen.queryByText(closeOtherTabs)).toBeNull();
});

test("the kit page shows the blocked upgrade while opening a saved kit", async () => {
  const { default: Kit } = await import("../../../kit/src/routes/+page.svelte");
  const { old } = await oldTab("rime-kit");
  render(Kit);
  await fireEvent.change(screen.getByLabelText("復旧キットのファイル"), {
    target: { files: [new File(["fixture"], "kit.rime")] },
  });
  try {
    expect(await screen.findByText(closeOtherTabs)).toBeTruthy();
  } finally {
    old.close();
  }
  expect(await screen.findByText("キットを確認しました。")).toBeTruthy();
  expect(screen.queryByText(closeOtherTabs)).toBeNull();
});

test("creating a kit shows the blocked upgrade and issues the invitation after it opens", async () => {
  const { default: CreateKit } = await import("../../../kit/src/routes/CreateKit.svelte");
  const { old } = await oldTab("rime-kit");
  vi.stubGlobal("fetch", () => Promise.resolve(Response.json(serverInfo(2))));
  render(CreateKit, { onreset: () => {} });
  try {
    expect(await screen.findByText(closeOtherTabs)).toBeTruthy();
  } finally {
    old.close();
  }
  expect(await screen.findByDisplayValue("rime-pair:fixture")).toBeTruthy();
  expect(screen.queryByText(closeOtherTabs)).toBeNull();
});
