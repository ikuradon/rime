import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { fakeCamera } from "../../lib/camera/fake-camera.ts";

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
let camera = fakeCamera();
vi.mock("../../lib/camera/scanner.ts", async (original) => ({
  ...(await original()),
  browserDeps: () => camera.deps,
}));

import { sleep } from "../../lib/ui/time.ts";

const { default: Page } = await import("./+page.svelte");

const uri = (key: string, name: string) =>
  `nostrconnect://${key.repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=s-${name}&name=${name}`;

beforeEach(() => {
  camera = fakeCamera();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
});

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
  expect(await screen.findByText(/First/u)).toBeTruthy();
  await user.clear(box);
  await user.paste(uri("b", "Second"));
  // 差し替えたので、1 件目の表示と承認ボタンは消える。
  expect(screen.queryByText(/First/u)).toBeNull();
  expect(screen.queryByRole("button", { name: "承認してつなぐ" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "内容を確かめる" }));
  expect(await screen.findByText(/Second/u)).toBeTruthy();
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

async function scan(text: string): Promise<void> {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "QR を読み取る" }));
  await waitFor(() => {
    expect(camera.workers[0]?.posted.length).toBeGreaterThan(0);
  });
  camera.workers[0]?.detect(text);
}

const preview = async (open: () => Promise<void>) => {
  render(Page);
  await open();
  await screen.findByText(/未検証のアプリ/u);
  const html = document.querySelector(".notice")?.innerHTML;
  cleanup();
  return html;
};

test("a scanned code shows the same unverified preview as a paste and starts nothing", async () => {
  const text = `nostrconnect://${"c".repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=s&name=Example&url=https%3A%2F%2Fexample.com%2Fx`;
  const paste = async () => {
    const user = userEvent.setup();
    await user.click(screen.getByLabelText("nostrconnect://"));
    await user.paste(text);
    await user.click(screen.getByRole("button", { name: "内容を確かめる" }));
  };
  const pasted = await preview(paste);
  const scanned = await preview(() => scan(text));
  expect(scanned).toBe(pasted);
  expect(scanned).toContain("Example");
  expect(scanned).toContain("未検証のサイト");
  expect(scanned).toContain("example.com");
  expect(scanned).toContain("c".repeat(64));
  expect(mocks.connectOutbound).not.toHaveBeenCalled();
  expect(camera.allStopped()).toBe(true);
  expect(camera.workers[0]?.terminated).toBe(1);
});

test("hostile metadata is shown as text, never as markup, and the image is ignored", async () => {
  const hostile = `<img src=x onerror=alert(1)>${String.fromCodePoint(0x202e)}evil`;
  const text = `nostrconnect://${"d".repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=s&name=${encodeURIComponent(hostile)}&image=https%3A%2F%2Ftracker.example%2Fi.png`;
  render(Page);
  await scan(text);
  await screen.findByText(/未検証のアプリ/u);
  expect(document.querySelector("img")).toBeNull();
  expect(document.querySelector(".notice")?.textContent).toContain(
    "<img src=x onerror=alert(1)>evil",
  );
  expect(document.body.innerHTML).not.toContain("tracker.example");
});

test("a QR for another purpose is refused, the camera stops and the text is not echoed", async () => {
  render(Page);
  await scan("https://example.com/not-a-connect-code");
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("接続用の QR コード");
  expect(document.body.textContent).not.toContain("not-a-connect-code");
  expect(screen.queryByRole("button", { name: "承認してつなぐ" })).toBeNull();
  expect(camera.allStopped()).toBe(true);
});

test("a refused camera points to the paste field", async () => {
  camera.deny("NotAllowedError");
  render(Page);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "QR を読み取る" }));
  expect((await screen.findByRole("alert")).textContent).toContain("貼り付けてください");
  expect(screen.getByLabelText("nostrconnect://")).toBeTruthy();
});

test("a double detection and a double tap start one outbound only after approval", async () => {
  mocks.connectOutbound.mockImplementation(async () => {
    await sleep(20);
    return { kind: "completed" };
  });
  const text = `nostrconnect://${"e".repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=s`;
  render(Page);
  await scan(text);
  camera.workers[0]?.detect(text);
  const approve = await screen.findByRole("button", { name: "承認してつなぐ" });
  expect(mocks.connectOutbound).not.toHaveBeenCalled();
  await fireEvent.click(approve);
  await fireEvent.click(approve);
  await waitFor(() => {
    expect(mocks.connectOutbound).toHaveBeenCalledTimes(1);
  });
  await screen.findByText(/つながりました/u);
  expect(mocks.connectOutbound).toHaveBeenCalledTimes(1);
});

test("leaving the page stops the camera", async () => {
  const view = render(Page);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "QR を読み取る" }));
  await waitFor(() => {
    expect(camera.workers).toHaveLength(1);
  });
  view.unmount();
  expect(camera.allStopped()).toBe(true);
  expect(camera.workers[0]?.terminated).toBe(1);
});
