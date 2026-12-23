import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { locks } from "node:worker_threads";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { goto } from "$app/navigation";
import type * as recoveryRuntime from "../lib/account/recovery-runtime.ts";
import type * as devices from "../lib/account/devices.ts";
import {
  acquireRegistration,
  registrationSignal,
  saveOp,
  type RegistrationLease,
} from "../lib/storage/index.ts";
import { bytes, freshFactory, hex, snapshotStorage, tab } from "../lib/storage/test-support.ts";
import { installDialogShim } from "../lib/ui/components/dialog-test-support.ts";

// Model the router's beforeNavigate callback for a same-document goto. Assert
// invalidation before unmount so onDestroy cannot make the assertion pass.
// `/devices` is the exception (docs/ui-sheets.md 3.2, UI-S4): its sheets may cancel the navigation, so
// its page lifetime ends only when the route is actually left (afterNavigate or onDestroy).
type Before = (event: {
  type: "goto";
  from: { route: { id: string } };
  to: { route: { id: string }; url: URL };
  complete: Promise<void>;
  cancel: () => void;
}) => void;
const route = vi.hoisted(() => ({
  before: [] as Before[],
  path: "",
  /** The main database the /devices add probes before it starts (t478). */
  db: undefined as unknown,
  begin: vi.fn<(signal: AbortSignal) => Promise<never>>(),
  cancel: vi.fn<() => void>(),
}));

vi.mock("$app/navigation", () => ({
  beforeNavigate: (before: Before) => route.before.push(before),
  afterNavigate: vi.fn<() => void>(),
  goto: (path: string) => {
    route.before.forEach((before) => {
      before({
        type: "goto",
        from: { route: { id: route.path } },
        to: { route: { id: path }, url: new URL(path, location.href) },
        complete: Promise.resolve(),
        cancel: route.cancel,
      });
    });
    return Promise.resolve();
  },
  replaceState: vi.fn<() => void>(),
}));
vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));
vi.mock("../lib/ui/app.svelte.ts", () => ({
  app: {
    get phase() {
      return route.path === "/devices" ? "ready" : "none";
    },
    info: { registration: "open" },
    rt: {},
    boot: { kind: "none" },
    account: {
      api: { origin: "https://rime.example", now: () => 1 },
      key: { publicKey: "key" },
      get rt() {
        return { db: route.db };
      },
    },
    refreshDevices: () => Promise.resolve(),
  },
}));
vi.mock("../lib/ui/account-channel.ts", () => ({ listenAccount: () => () => {} }));
vi.mock("../lib/ui/registration-flow.ts", () => ({
  Registration: {
    start: (_rt: unknown, _input: unknown, signal: AbortSignal) => route.begin(signal),
  },
}));
vi.mock("../lib/ui/device-flow.ts", () => ({
  startJoining: (_rt: unknown, _key: unknown, signal: AbortSignal) => route.begin(signal),
  addDevice: (
    _account: unknown,
    _invite: string,
    _name: string,
    _kind: string,
    signal: AbortSignal,
  ) => route.begin(signal),
  pollJoining: vi.fn<() => void>(),
}));
vi.mock("../lib/account/recovery.ts", () => ({
  RecoveryBrowser: {
    open: (
      _wasm: unknown,
      _db: unknown,
      _origin: string,
      _start: boolean,
      _fetch: undefined,
      signal: AbortSignal,
    ) => route.begin(signal),
  },
}));
vi.mock("../lib/account/recovery-runtime.ts", async (original) => ({
  ...(await original<typeof recoveryRuntime>()),
  webOrigin: location.origin,
  apiOrigin: location.origin,
  loadKitWasm: () => Promise.resolve({}),
}));
vi.mock("../lib/account/devices.ts", async (original) => ({
  ...(await original<typeof devices>()),
  transfers: () => Promise.resolve({ incoming: [], outgoing: [] }),
}));

afterEach(() => {
  cleanup();
  route.before.length = 0;
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

const scenarios = [
  {
    path: "/join",
    kind: "join",
    label: "招待コードを作る",
    component: () => import("./join/+page.svelte"),
  },
  {
    path: "/register",
    kind: "account",
    label: "登録する",
    component: () => import("./register/+page.svelte"),
  },
  {
    path: "/recover",
    kind: "recover",
    label: "復旧を再開",
    component: () => import("./recover/+page.svelte"),
  },
] as const;

async function start(scenario: (typeof scenarios)[number]) {
  const { default: Page } = await scenario.component();
  render(Page);
  await fireEvent.click(screen.getByRole("button", { name: scenario.label }));
}

test.each(scenarios)(
  "a same-document goto invalidates the starting $path Writer synchronously",
  async (scenario) => {
    route.path = scenario.path;
    vi.stubGlobal("navigator", { locks });
    const db = tab(freshFactory());
    const entered = Promise.withResolvers<RegistrationLease>();
    const delayed = Promise.withResolvers<void>();
    const result = Promise.withResolvers<unknown>();
    route.begin.mockImplementation(async (signal) => {
      try {
        const lease = await acquireRegistration(db, {
          kind: scenario.kind,
          origin: "https://rime.example",
          signal,
        });
        entered.resolve(lease);
        await delayed.promise;
        await saveOp(lease.writer, hex(1), { kind: "late-callback", detail: bytes(2) });
        throw new Error("late callback was accepted");
      } catch (error) {
        entered.reject(error);
        result.resolve(error);
        throw error;
      }
    });
    await start(scenario);
    const lease = await entered.promise;
    const navigation = goto("/");
    expect(lease.signal.aborted).toBe(true);
    expect(() => registrationSignal(lease.writer)).toThrow(/abort/iu);
    await navigation;
    await lease.end();
    const afterRelease = await snapshotStorage(db);
    delayed.resolve();
    expect(await result.promise).toMatchObject({ name: "AbortError" });
    expect(await snapshotStorage(db)).toEqual(afterRelease);
    db.close();
  },
);

// UI-S4（docs/ui-sheets.md 3.2）: 端末のページの寿命は、取り消せる通知（beforeNavigate）ではなく、実際にルートを
// 離れたときに終える。追加のシートのガードがアプリの中の遷移を取り消しても、追加の Writer は無効にしない。実際に
// 離れた（ルートの部品が外れた）ときは、その場で（同期で）無効にし、遅れた書き込みを受け付けない。
// oxlint-disable-next-line eslint/max-lines-per-function -- the add probes the account's database first (t478)
test("/devices: a cancelled same-document goto keeps the offer Writer; leaving the route invalidates it synchronously", async () => {
  route.path = "/devices";
  vi.stubGlobal("navigator", { locks });
  const restoreDialog = installDialogShim();
  const db = tab(freshFactory());
  route.db = db;
  const entered = Promise.withResolvers<RegistrationLease>();
  const delayed = Promise.withResolvers<void>();
  const result = Promise.withResolvers<unknown>();
  route.begin.mockImplementation(async (signal) => {
    try {
      const lease = await acquireRegistration(db, {
        kind: "offer",
        origin: "https://rime.example",
        signal,
      });
      entered.resolve(lease);
      await delayed.promise;
      await saveOp(lease.writer, hex(1), { kind: "late-callback", detail: bytes(2) });
      throw new Error("late callback was accepted");
    } catch (error) {
      entered.reject(error);
      result.resolve(error);
      throw error;
    }
  });
  const { default: Page } = await import("./devices/+page.svelte");
  const view = render(Page);
  await fireEvent.click(await screen.findByRole("button", { name: "端末を追加する" }));
  await fireEvent.input(screen.getByLabelText("招待コード"), {
    target: { value: "rime-pair:fixture" },
  });
  await fireEvent.click(screen.getByRole("button", { name: "追加する" }));
  const lease = await entered.promise;
  // 追加の準備中（ガード中）のシートが、アプリの中の遷移を取り消す。ページの寿命は終えない。
  await goto("/");
  expect(route.cancel).toHaveBeenCalled();
  expect(lease.signal.aborted).toBe(false);
  expect(() => registrationSignal(lease.writer)).not.toThrow();
  // 実際にルートを離れた（部品が外れた）ときは、その場で無効にする。
  view.unmount();
  expect(lease.signal.aborted).toBe(true);
  expect(() => registrationSignal(lease.writer)).toThrow(/abort/iu);
  await lease.end();
  const afterRelease = await snapshotStorage(db);
  delayed.resolve();
  expect(await result.promise).toMatchObject({ name: "AbortError" });
  expect(await snapshotStorage(db)).toEqual(afterRelease);
  db.close();
  restoreDialog();
});
