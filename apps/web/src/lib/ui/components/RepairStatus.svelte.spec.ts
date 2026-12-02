// F9 の回の案内（端末一覧と、ほかの画面の帯）。認証済みの一覧の件数だけを根拠にし、失効や完了は言わない。
import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, expect, test } from "vite-plus/test";
import RepairStatus from "./RepairStatus.svelte";
import { REPAIR_CANCEL_GUIDE, repairInProgress, repairStarted } from "../repair-text.ts";

afterEach(cleanup);

test("the banner states the round and its count and points to the device list", () => {
  render(RepairStatus, { count: 2, mode: "banner" });
  expect(screen.getByRole("status").textContent).toBe(repairStarted(2));
  expect(screen.getByRole("link", { name: "端末一覧で復旧の状況を確認する" })).toBeTruthy();
  expect(screen.queryByText(/失効しました|復旧できました/u)).toBeNull();
});

test("the device list states only the round and count unless this device observed an unreadable log", () => {
  render(RepairStatus, { count: 1, mode: "list" });
  expect(screen.getByRole("status").textContent).toBe(repairStarted(1));
  expect(screen.queryByText(repairInProgress(1))).toBeNull();
  expect(screen.getByText(REPAIR_CANCEL_GUIDE)).toBeTruthy();
  expect(screen.getByRole("link", { name: "復旧キットのページを開く" })).toBeTruthy();
});

test("the device list says the log is unconfirmed only with that observation", () => {
  render(RepairStatus, { count: 1, mode: "list", unreadable: true });
  expect(screen.getByRole("status").textContent).toBe(repairInProgress(1));
});
