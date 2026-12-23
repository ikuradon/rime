// oxlint-disable import/max-dependencies -- the notice over the real page state and API client
// t542: the server alone says that the sync rules are newer. The page keeps what it knows about its log on screen, and
// does not advise a second reload when the first one brought the same files again.
import { currentSyncRules, type DeviceList } from "@rime/api-types";
import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { ApiClient } from "../../api/index.ts";
import { serverInfo } from "../../api/test-support.ts";
import { freshFactory, hex, tab } from "../../storage/test-support.ts";
import { namingNewerRules, type PermissionLog } from "../../sync/index.ts";
import type { Account } from "../account-flow.ts";
import { app } from "../app.svelte.ts";
import * as membership from "../membership.ts";
import PermissionNotice from "./PermissionNotice.svelte";

const origin = "https://rime.example";
const accountId = hex(1);
const device = hex(2);
const verifiedHead = { seq: 7, id: hex(7), hash: hex(8) };
const NEW_VERSION = /この画面を読み込み直すか、Rime を終了して開き直すと、更新が終わります/u;

/** This version cannot verify the log, and the server announces `rules`. */
function broken(rules: string): Account {
  const api = new ApiClient(origin, 2, undefined, () =>
    Promise.resolve(Response.json({ ...serverInfo(2), rules_id: rules })),
  );
  const log: Pick<PermissionLog, "catchUp" | "diagnostic"> = {
    diagnostic: () => ({
      origin,
      accountId,
      protocol: 2,
      reason: "verification",
      at: 0,
      verifiedHead,
    }),
    catchUp: () => Promise.resolve({ result: "unavailable", reason: "verification" }),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only the fields of the membership read
  return {
    accountId,
    key: { publicKey: device },
    rt: { db: tab(freshFactory()), origin },
    api,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as above
    log: namingNewerRules(log as PermissionLog, api),
  } as unknown as Account;
}

/** A document loaded now: nothing on the page is left from the one before. */
function load(): void {
  cleanup();
  app.permissionDiagnostic = undefined;
  const now = Date.now() + 1000;
  vi.spyOn(performance, "timeOrigin", "get").mockReturnValue(now);
  vi.spyOn(Date, "now").mockReturnValue(now + 500);
  render(PermissionNotice);
}

beforeEach(() => {
  localStorage.clear();
  app.phase = "ready";
  app.account = broken(hex(9));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only this device's own row is read
  app.list = {
    account_id: accountId,
    devices: [{ device_key: device, kind: "browser", state: "active" }],
  } as DeviceList;
  vi.spyOn(membership, "syncMembership").mockRejectedValue(new Error("unreadable"));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const meet = () => app.refreshMembership().catch(() => {});

test("the verified head stays in the notice when the server announces other rules", async () => {
  load();
  await meet();
  expect((await screen.findByRole("alert")).textContent).toMatch(NEW_VERSION);
  const box = screen.getByLabelText<HTMLTextAreaElement>("照合情報");
  expect(box.value).toContain(verifiedHead.hash);
});

test("a page that was loaded again under the same rules does not only advise to load it again", async () => {
  load();
  await meet();
  await meet();
  expect((await screen.findByRole("alert")).textContent).toMatch(NEW_VERSION);

  load();
  await meet();
  const text = (await screen.findByRole("alert")).textContent;
  expect(text).not.toMatch(NEW_VERSION);
  expect(text).toContain("開き直しても、Rime の更新が終わりませんでした");
  expect(text).toContain("診断");
  expect(screen.getByRole("button", { name: "もう一度確認する" })).toBeDefined();

  // Once the log can be used, a later difference is a first one again.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the result is not read here
  vi.mocked(membership.syncMembership).mockResolvedValueOnce(new Set<string>());
  await meet();
  load();
  await meet();
  expect((await screen.findByRole("alert")).textContent).toMatch(NEW_VERSION);
});

test("an update that brought other files makes the next difference a first one", async () => {
  localStorage.setItem("rime.rules-mismatch", `${hex(5)} 1`);
  expect(currentSyncRules().rules_id).not.toBe(hex(5));
  load();
  await meet();
  expect((await screen.findByRole("alert")).textContent).toMatch(NEW_VERSION);
});
