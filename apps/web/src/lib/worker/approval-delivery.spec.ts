import { expect, test, vi } from "vite-plus/test";
import { dropDuringPush, type approvalDelivery } from "./approval-delivery.ts";

type Deliver = ReturnType<typeof approvalDelivery>;
const account = "a".repeat(64);
const job = "b".repeat(64);
const other = "c".repeat(64);

test("R1d-2 body: only the hints of a job during its pushes are dropped (test builds)", async () => {
  const deliver = vi.fn<Deliver>(() => Promise.resolve());
  const dropped = vi.fn<Deliver>(() => Promise.resolve());
  const { changed, during } = dropDuringPush(deliver, dropped);
  const signal = new AbortController().signal;
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const pushes = [during(job, first.promise), during(job, second.promise)];
  await changed(account, job, signal);
  await changed(account, other, signal);
  expect(dropped.mock.calls).toEqual([[account, job, signal]]);
  expect(deliver.mock.calls).toEqual([[account, other, signal]]);
  // One of two overlapping pushes ends: the job is still being pushed.
  first.resolve();
  await pushes[0];
  await changed(account, job, signal);
  expect(dropped).toHaveBeenCalledTimes(2);
  // A failed push also ends its scope; page-started work for the job is delivered again.
  second.reject(new Error("push failed"));
  await expect(pushes[1]).rejects.toThrow("push failed");
  await changed(account, job, signal);
  expect(dropped).toHaveBeenCalledTimes(2);
  expect(deliver).toHaveBeenLastCalledWith(account, job, signal);
});
