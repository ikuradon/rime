import { expect, test, vi } from "vite-plus/test";
import { ApiFailure } from "../api/index.ts";
import { retryMembershipConflict } from "./membership-retry.ts";

test("runs the step again after a conflict and returns the first success", async () => {
  const step = vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce(new ApiFailure("conflict"))
    .mockRejectedValueOnce(new ApiFailure("conflict"))
    .mockResolvedValue("published");
  await expect(retryMembershipConflict(step)).resolves.toBe("published");
  expect(step).toHaveBeenCalledTimes(3);
});

test("gives up after three attempts with the last conflict", async () => {
  const last = new ApiFailure("conflict");
  const step = vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce(new ApiFailure("conflict"))
    .mockRejectedValueOnce(new ApiFailure("conflict"))
    .mockRejectedValueOnce(last);
  await expect(retryMembershipConflict(step)).rejects.toBe(last);
  expect(step).toHaveBeenCalledTimes(3);
});

test.each([new ApiFailure("network"), new ApiFailure("unavailable"), new Error("conflict")])(
  "does not run the step again after %s",
  async (failure) => {
    const step = vi.fn<() => Promise<string>>().mockRejectedValue(failure);
    await expect(retryMembershipConflict(step)).rejects.toBe(failure);
    expect(step).toHaveBeenCalledOnce();
  },
);
