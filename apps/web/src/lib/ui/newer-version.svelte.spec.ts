import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { ASK_AGAIN_MS, ASK_EVERY_MS, followNewerVersion, LOOK_AFTER_MS } from "./newer-version.ts";

const OWN = "1000";
const page = { stopped: false, underWay: false, busy: false };
/** The version of the files at the server. Undefined: there is no network. */
let served: string | undefined;
const ask = vi.fn<() => Promise<void>>(() => Promise.resolve());
const reload = vi.fn<() => void>();
let newer: ReturnType<typeof followNewerVersion>;

function show(state: "visible" | "hidden"): void {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  document.dispatchEvent(new Event("visibilitychange"));
}

async function comeBack(): Promise<void> {
  show("hidden");
  show("visible");
  await vi.advanceTimersByTimeAsync(LOOK_AFTER_MS);
}

/** The page stays in front, and the layout calls `look` as its clock does. */
async function stay(): Promise<void> {
  newer.look();
  await vi.advanceTimersByTimeAsync(LOOK_AFTER_MS);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("RIME_BUILD_ID", OWN);
  vi.stubGlobal("fetch", () =>
    served === undefined
      ? Promise.reject(new TypeError("no network"))
      : Promise.resolve(Response.json({ version: served })),
  );
  served = "2000";
  Object.assign(page, { stopped: false, underWay: false, busy: false });
  newer = followNewerVersion({
    ask,
    stopped: () => page.stopped,
    underWay: () => page.underWay,
    busy: () => page.busy,
    reload,
  });
});
afterEach(() => {
  newer.stop();
  sessionStorage.clear();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("an old page loads itself anew at a return, and never twice for the same version", async () => {
  await stay();
  expect(reload).not.toHaveBeenCalled();
  await comeBack();
  expect(reload).toHaveBeenCalledOnce();
  // The load brought the old files again.
  await comeBack();
  page.stopped = true;
  await stay();
  expect(reload).toHaveBeenCalledOnce();
  served = "3000";
  await comeBack();
  expect(reload).toHaveBeenCalledTimes(2);
});

test("while the rules differ, a page in front loads itself anew as soon as nothing is lost", async () => {
  Object.assign(page, { stopped: true, busy: true });
  await comeBack();
  expect(ask).toHaveBeenCalledOnce();
  expect(reload).not.toHaveBeenCalled();
  page.busy = false;
  await stay();
  expect(reload).toHaveBeenCalledOnce();
});

test("a page keeps what the user starts while it asks for the version", async () => {
  vi.stubGlobal("fetch", () => {
    page.busy = true;
    return Promise.resolve(Response.json({ version: served }));
  });
  await comeBack();
  expect(reload).not.toHaveBeenCalled();
});

test.each([
  { files: "the same files", version: OWN },
  { files: "no network", version: undefined },
])("a page stays with $files", async ({ version }) => {
  served = version;
  page.stopped = true;
  await comeBack();
  expect(reload).not.toHaveBeenCalled();
});

test("the worker is not replaced under a decision, and is not asked for all the time", async () => {
  page.underWay = true;
  await comeBack();
  expect(ask).not.toHaveBeenCalled();
  page.underWay = false;
  await comeBack();
  await comeBack();
  expect(ask).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(ASK_AGAIN_MS);
  await stay();
  expect(ask).toHaveBeenCalledOnce();
  await comeBack();
  expect(ask).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(ASK_EVERY_MS);
  await stay();
  expect(ask).toHaveBeenCalledTimes(3);
});
