import { expect, test, vi } from "vite-plus/test";
import { dropInsidePush, type approvalDelivery } from "./approval-delivery.ts";

type Deliver = ReturnType<typeof approvalDelivery>;
const account = "a".repeat(64);
const job = "b".repeat(64);

test("R1d-2 fix 5: a page-started delivery of the same job during a push is not dropped", async () => {
  const deliver = vi.fn<Deliver>(() => Promise.resolve());
  const dropped = vi.fn<Deliver>(() => Promise.resolve());
  const { changed, scope } = dropInsidePush(deliver, dropped);
  const page = new AbortController().signal;
  const push = scope(new AbortController().signal);
  await changed(account, job, push);
  await changed(account, job, page);
  expect(dropped.mock.calls).toEqual([[account, job, push]]);
  expect(deliver.mock.calls).toEqual([[account, job, page]]);
});
