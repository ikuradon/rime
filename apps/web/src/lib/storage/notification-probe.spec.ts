import { afterEach, expect, test, vi } from "vite-plus/test";
import { isAnchorProbe, rememberAnchorProbe } from "./notification-probe.ts";
import { freshFactory, tab } from "./test-support.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

test("the V6a reservation list is bounded, expires, and can be read after a worker restart", async () => {
  const factory = freshFactory();
  const db = tab(factory);
  const first = crypto.randomUUID();
  const last = crypto.randomUUID();
  const ids = [first, ...Array.from({ length: 7 }, () => crypto.randomUUID()), last];
  for (const id of ids) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Write in timestamp order.
    await rememberAnchorProbe(db, id);
  }
  db.close();
  const reopened = tab(factory);
  expect(await isAnchorProbe(reopened, first)).toBe(false);
  expect(await isAnchorProbe(reopened, last)).toBe(true);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30 * 60_000);
  expect(await isAnchorProbe(reopened, last)).toBe(false);
  reopened.close();
  expect(await isAnchorProbe(reopened, last)).toBe(false);
});
