/* oxlint-disable typescript/no-unsafe-type-assertion -- the notice reads only whether there is a follow-up */
import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";
import type * as storage from "../../storage/index.ts";
import type { RecoveryFollowup } from "../../storage/index.ts";

const FAILURE = "アプリの許可を確認できなかったため、署名を止めています。";
const mocks = vi.hoisted(() => ({
  /** What the storage says about a recovery of this browser. */
  recovery: undefined as (() => Promise<RecoveryFollowup | undefined>) | undefined,
}));
const app = $state({
  phase: "ready",
  account: { rt: { db: {}, origin: "https://rime.example" } },
  permissionDiagnostic: {
    origin: "https://rime.example",
    accountId: "aa".repeat(32),
    protocol: 2,
    reason: "no_epoch_keys",
    at: 0,
  },
  permissionFailure: FAILURE,
  refreshDevices: () => Promise.resolve(),
});

vi.mock("../app.svelte.ts", () => ({ app }));
vi.mock("../../storage/index.ts", async (original) => ({
  ...(await original<typeof storage>()),
  recoveryFollowup: () => Promise.resolve(mocks.recovery?.()),
}));

const { default: PermissionNotice } = await import("./PermissionNotice.svelte");

afterEach(() => {
  cleanup();
  mocks.recovery = undefined;
  app.permissionDiagnostic.reason = "no_epoch_keys";
});

test("a browser that another device added waits for its permissions without an alarm", async () => {
  render(PermissionNotice);
  expect((await screen.findByRole("status")).textContent).toContain("届くのを待っています");
  expect(screen.queryByRole("alert")).toBeNull();
});

const recovered = (): Promise<RecoveryFollowup> =>
  Promise.resolve({ answered: true } as RecoveryFollowup);
const unreadable = (): Promise<never> => Promise.reject(new Error("unreadable"));

test.each([
  { who: "a browser recovered from a kit", recovery: recovered, reason: "no_epoch_keys" },
  { who: "a browser of unknown origin", recovery: unreadable, reason: "no_epoch_keys" },
  { who: "an added browser with another failure", recovery: undefined, reason: "verification" },
])("$who gets the alert", async ({ recovery, reason }) => {
  mocks.recovery = recovery;
  app.permissionDiagnostic.reason = reason;
  render(PermissionNotice);
  // The notice reads the storage after it renders.
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  expect(screen.getByRole("alert").textContent).toBe(FAILURE);
  expect(screen.queryByRole("status")).toBeNull();
});
