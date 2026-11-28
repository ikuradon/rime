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

// Model the router's beforeNavigate callback for a same-document goto. Assert
// invalidation before unmount so onDestroy cannot make the assertion pass.
type Before = (event: { from: { route: { id: string } }; to: { route: { id: string } } }) => void;
const route = vi.hoisted(() => ({
  before: [] as Before[],
  path: "",
  begin: vi.fn<(signal: AbortSignal) => Promise<never>>(),
}));

vi.mock("$app/navigation", () => ({
  beforeNavigate: (before: Before) => route.before.push(before),
  goto: (path: string) => {
    route.before.forEach((before) => {
      before({ from: { route: { id: route.path } }, to: { route: { id: path } } });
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
    account: { api: { origin: "https://rime.example", now: () => 1 }, key: { publicKey: "key" } },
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
    path: "/devices",
    kind: "offer",
    label: "追加する",
    component: () => import("./devices/+page.svelte"),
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
  if (scenario.path === "/devices") {
    await fireEvent.input(screen.getByLabelText("招待コード"), {
      target: { value: "rime-pair:fixture" },
    });
  }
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
