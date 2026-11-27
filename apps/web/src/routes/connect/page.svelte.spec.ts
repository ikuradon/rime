import { cleanup, render, screen, waitFor } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  connectOutbound:
    vi.fn<(uri: string, permissions: { methods: string[] }) => Promise<{ kind: string }>>(),
}));

vi.mock("../../lib/ui/app.svelte.ts", () => ({ app: { phase: "ready", account: {} } }));
vi.mock("../../lib/ui/signer.ts", () => ({
  pageSigner: () => ({
    connectOutbound: mocks.connectOutbound,
    createBunkerUri: vi.fn<() => Promise<string>>(),
  }),
}));

const { default: Page } = await import("./+page.svelte");

const uri = (key: string, name: string) =>
  `nostrconnect://${key.repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=s-${name}&name=${name}`;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test("editing the pasted code discards the confirmation so a different client needs its own", async () => {
  mocks.connectOutbound.mockResolvedValue({ kind: "completed" });
  render(Page);
  const user = userEvent.setup();
  const box = screen.getByLabelText("nostrconnect://");
  await user.click(box);
  await user.paste(uri("a", "First"));
  await user.click(screen.getByRole("button", { name: "内容を確かめる" }));
  expect(await screen.findByText("First")).toBeTruthy();
  await user.clear(box);
  await user.paste(uri("b", "Second"));
  // 差し替えたので、1 件目の表示と承認ボタンは消える。
  expect(screen.queryByText("First")).toBeNull();
  expect(screen.queryByRole("button", { name: "承認してつなぐ" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "内容を確かめる" }));
  expect(await screen.findByText("Second")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "承認してつなぐ" }));
  await waitFor(() => {
    expect(mocks.connectOutbound).toHaveBeenCalledTimes(1);
  });
  expect(mocks.connectOutbound.mock.calls[0]?.[0]).toBe(uri("b", "Second"));
  // 初めは公開鍵を教えることだけ。
  expect(mocks.connectOutbound.mock.calls[0]?.[1].methods).toEqual(["get_public_key"]);
});

test("a malformed code is refused with the signer's own rules", async () => {
  render(Page);
  const user = userEvent.setup();
  await user.click(screen.getByLabelText("nostrconnect://"));
  await user.paste(`nostrconnect://${"a".repeat(64)}?relay=wss%3A%2F%2Fr&secret=a&secret=b`);
  await user.click(screen.getByRole("button", { name: "内容を確かめる" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
});
