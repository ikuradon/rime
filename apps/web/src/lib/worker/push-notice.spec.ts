import { expect, test, vi } from "vite-plus/test";
import { PushNotice, type PreparedNotice } from "./push-notice.ts";

test("L1: an expired prepared request releases its display reservation", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const ready = Promise.withResolvers<PreparedNotice>();
  const common = vi.fn<PreparedNotice["show"]>().mockResolvedValue(true);
  const show = vi.fn<PreparedNotice["show"]>().mockResolvedValue(true);
  const reserved = new Set(["T"]);
  const notice = new PushNotice("push", 0, 5000, {
    common,
    reserveCommon: () => Promise.resolve(),
    closeLegacy: () => Promise.resolve(false),
    waitOver() {},
    shown() {},
    diagnose() {},
  });
  try {
    notice.candidate("approval", () => ready.promise);
    vi.setSystemTime(700);
    vi.spyOn(Date, "now").mockReturnValueOnce(699).mockReturnValueOnce(700);
    ready.resolve({
      show,
      cancel: () => {
        reserved.delete("T");
        return Promise.resolve();
      },
    });
    await notice.waiting;
    await notice.settleFinal();
    expect(show).not.toHaveBeenCalled();
    expect(common).toHaveBeenCalledOnce();
    expect(reserved.size).toBe(0);
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
