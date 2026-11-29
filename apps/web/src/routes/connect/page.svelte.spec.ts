/* oxlint-disable eslint/max-lines -- paste, scan and both permission flows (legacy editor, shared cards) of one page */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { fakeCamera } from "../../lib/camera/fake-camera.ts";

type Grant = { permissions: { methods: string[] } } | { template: string };
const mocks = vi.hoisted(() => ({
  connectOutbound: vi.fn<(uri: string, grant: Grant) => Promise<{ kind: string }>>(),
}));
const protocol = vi.hoisted(() => ({ value: 1 as 1 | 2 }));

vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: {
    phase: "ready",
    account: {
      api: {
        get protocol() {
          return protocol.value;
        },
      },
    },
  },
}));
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

import { parseUri } from "../../lib/signer/outbound.ts";
import { expandTemplate } from "../../lib/signer/templates.ts";
import { sleep } from "../../lib/ui/time.ts";

const { default: Page } = await import("./+page.svelte");

const uri = (key: string, name: string) =>
  `nostrconnect://${key.repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=s-${name}&name=${name}`;

const legacyMethods = (call: number) => {
  const grant = mocks.connectOutbound.mock.calls[call]?.[1];
  return grant !== undefined && "permissions" in grant ? grant.permissions.methods : undefined;
};

beforeEach(() => {
  protocol.value = 1;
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
  expect(legacyMethods(0)).toEqual(["get_public_key"]);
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

const uriFor = (key: string) =>
  `nostrconnect://${key.repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=s-${key}&name=App${key}`;

test("a scan after a pasted confirmation resets the permission choice to the default", async () => {
  mocks.connectOutbound.mockResolvedValue({ kind: "completed" });
  render(Page);
  const user = userEvent.setup();
  await user.click(screen.getByLabelText("nostrconnect://"));
  await user.paste(uriFor("a"));
  await user.click(screen.getByRole("button", { name: "内容を確かめる" }));
  const box = await screen.findByLabelText("イベントに署名する");
  await user.click(box);
  expect(screen.getByLabelText<HTMLInputElement>("イベントに署名する").checked).toBe(true);
  await scan(uriFor("b"));
  await screen.findByText(/Appb/u);
  expect(screen.getByLabelText<HTMLInputElement>("イベントに署名する").checked).toBe(false);
  await user.click(screen.getByRole("button", { name: "承認してつなぐ" }));
  await waitFor(() => {
    expect(mocks.connectOutbound).toHaveBeenCalledTimes(1);
  });
  expect(mocks.connectOutbound.mock.calls[0]?.[0]).toBe(uriFor("b"));
  expect(legacyMethods(0)).toEqual(["get_public_key"]);
});

test("the paste box is disabled while the camera is open", async () => {
  render(Page);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "QR を読み取る" }));
  expect(screen.getByLabelText<HTMLTextAreaElement>("nostrconnect://").disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "内容を確かめる" }).disabled).toBe(
    true,
  );
});

async function openByPaste(text: string): Promise<void> {
  const user = userEvent.setup();
  await user.click(screen.getByLabelText("nostrconnect://"));
  await user.paste(text);
  await user.click(screen.getByRole("button", { name: "内容を確かめる" }));
}

describe.each([
  ["released", () => mocks.connectOutbound.mockResolvedValue({ kind: "released" })],
  ["throws", () => mocks.connectOutbound.mockRejectedValue(new Error("early"))],
])("an immediate failure (%s)", (_name, arrange) => {
  test.each([
    ["paste", openByPaste],
    ["scan", scan],
  ])(
    "a rapid double tap starts one outbound and a retry needs a new confirmation (%s)",
    async (_via, open) => {
      arrange();
      render(Page);
      await open(uriFor("f"));
      const approve = await screen.findByRole("button", { name: "承認してつなぐ" });
      void fireEvent.click(approve);
      void fireEvent.click(approve);
      await screen.findByRole("alert");
      void fireEvent.click(approve);
      expect(mocks.connectOutbound).toHaveBeenCalledTimes(1);
      // 承認は消費済み。確かめ直すまで承認のボタンは出ない。
      expect(screen.queryByRole("button", { name: "承認してつなぐ" })).toBeNull();
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "内容を確かめる" }));
      await user.click(await screen.findByRole("button", { name: "承認してつなぐ" }));
      await waitFor(() => {
        expect(mocks.connectOutbound).toHaveBeenCalledTimes(2);
      });
    },
  );
});

// ───── 共有（API 版 2）: カードを選んでから「つなぐ」 ─────

const withPerms = (key: string, perms?: string) =>
  `${uriFor(key)}${perms === undefined ? "" : `&perms=${encodeURIComponent(perms)}`}`;
const grantsShown = () =>
  [...document.querySelectorAll(".choice .grants")].map((node) => node.textContent);
const kindsIn = (text: string | null | undefined) =>
  [...(text ?? "").matchAll(/kind ([0-9、]+)）/gu)].flatMap((match) =>
    (match[1] ?? "").split("、").map(Number),
  );

test.each([
  ["no declaration (the whole template)", undefined],
  ["a narrow declaration", "sign_event:1,sign_event:7,nip44_decrypt"],
  [
    "a broad declaration",
    "sign_event:1,sign_event:6,sign_event:7,sign_event:16,sign_event:20,sign_event:21,sign_event:22,sign_event:1063,sign_event:1111,sign_event:30023",
  ],
  ["an empty-intersection declaration", "sign_event:0,sign_event:3,nip04_encrypt"],
])("shared (API 2) %s: what the cards show is what the signer expands", async (_name, perms) => {
  protocol.value = 2;
  mocks.connectOutbound.mockResolvedValue({ kind: "completed" });
  render(Page);
  const text = withPerms("a", perms);
  await openByPaste(text);
  expect(await screen.findByText(/未検証のアプリ/u)).toBeTruthy();
  // 読んだだけでは接続しない。最小が選ばれている。
  expect(mocks.connectOutbound).not.toHaveBeenCalled();
  const radios = screen.getAllByRole<HTMLInputElement>("radio");
  expect(radios.map((radio) => radio.checked)).toEqual([true, false, false]);
  expect(screen.queryByLabelText("イベントに署名する")).toBeNull();
  // 署名器が付与に使う原文（parseUri）で展開した kind と、カードの表示が一致する。
  const raw = parseUri(text).requestedPermissions;
  const shown = grantsShown();
  for (const [index, id] of (["minimal", "basic", "broad"] as const).entries())
    expect(kindsIn(shown[index])).toEqual(expandTemplate(id, raw).signKinds);
  const user = userEvent.setup();
  await user.click(screen.getByRole("radio", { name: /^広め/u }));
  const connect = await screen.findByRole("button", { name: /^つなぐ（広め）/u });
  expect(kindsIn(connect.textContent)).toEqual(expandTemplate("broad", raw).signKinds);
  await user.click(connect);
  await waitFor(() => {
    expect(mocks.connectOutbound).toHaveBeenCalledTimes(1);
  });
  expect(mocks.connectOutbound.mock.calls[0]).toEqual([text, { template: "broad" }]);
  await screen.findByText(/つながりました/u);
});

test("shared (API 2): an undeclared app is described plainly, not as 申告なし", async () => {
  protocol.value = 2;
  render(Page);
  await openByPaste(withPerms("a"));
  const note = await screen.findByTestId("no-claims");
  expect(note.textContent).toContain("このアプリは、求める操作を申告していません");
  expect(document.body.textContent).not.toMatch(/申告なし/u);
});

test("shared (API 2): a new confirmation (scan after paste) resets the card to minimal, and やめる discards it", async () => {
  protocol.value = 2;
  mocks.connectOutbound.mockResolvedValue({ kind: "completed" });
  render(Page);
  const user = userEvent.setup();
  await openByPaste(withPerms("a"));
  await user.click(await screen.findByRole("radio", { name: /^基本/u }));
  expect(await screen.findByRole("button", { name: /^つなぐ（基本）/u })).toBeTruthy();
  await scan(withPerms("b"));
  await screen.findByText(/Appb/u);
  expect(screen.getAllByRole<HTMLInputElement>("radio").map((radio) => radio.checked)).toEqual([
    true,
    false,
    false,
  ]);
  await user.click(screen.getByRole("button", { name: "やめる" }));
  expect(screen.queryByRole("button", { name: /^つなぐ/u })).toBeNull();
  expect(mocks.connectOutbound).not.toHaveBeenCalled();
});

test("shared (API 2): a double tap starts one outbound, and a retry needs a new confirmation", async () => {
  protocol.value = 2;
  mocks.connectOutbound.mockResolvedValue({ kind: "released" });
  render(Page);
  await openByPaste(withPerms("f"));
  const connect = await screen.findByRole("button", { name: /^つなぐ（最小）/u });
  void fireEvent.click(connect);
  void fireEvent.click(connect);
  await screen.findByRole("alert");
  expect(mocks.connectOutbound).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button", { name: /^つなぐ/u })).toBeNull();
});
