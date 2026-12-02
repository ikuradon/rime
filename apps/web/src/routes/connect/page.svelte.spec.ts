/* oxlint-disable eslint/max-lines -- paste, scan and both permission flows (legacy editor, shared cards) of one page */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { fakeCamera } from "../../lib/camera/fake-camera.ts";
import { SyncRulesMismatch } from "../../lib/api/error.ts";

const mocks = vi.hoisted(() => ({
  connectOutbound: vi.fn<(uri: string, permissions: Permissions) => Promise<{ kind: string }>>(),
  sharedOutbound: {
    list: vi.fn<() => Promise<string[]>>(),
    check: vi.fn<(client: string, manual?: boolean) => Promise<OutboundStatus>>(),
    review: vi.fn<(client: string) => Promise<ReviewedConnection | undefined>>(),
    connect:
      vi.fn<
        (uri: string, template: string, reviewed?: ReviewedConnection) => Promise<OutboundStatus>
      >(),
  },
}));
const protocol = vi.hoisted(() => ({ value: 1 as 1 | 2, outbound: false }));

vi.mock("../../lib/signer/outbound.ts", async (original) => ({
  ...(await original()),
  get sharedOutboundEnabled() {
    return protocol.outbound;
  },
}));

vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: {
    phase: "ready",
    account: {
      api: {
        now: () => 200,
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
    sharedOutbound: mocks.sharedOutbound,
    createBunkerUri: vi.fn<() => Promise<string>>(),
  }),
}));
let camera = fakeCamera();
vi.mock("../../lib/camera/scanner.ts", async (original) => ({
  ...(await original()),
  browserDeps: () => camera.deps,
}));

import { decide, type Permissions } from "../../lib/policy/index.ts";
import { parseUri } from "../../lib/signer/outbound.ts";
import type { OutboundStatus, ReviewedConnection } from "../../lib/signer/outbound-results.ts";
import { expandTemplate, templates } from "../../lib/signer/templates.ts";
import { sleep } from "../../lib/ui/time.ts";

const { default: Page } = await import("./+page.svelte");

const uri = (key: string, name: string) =>
  `nostrconnect://${key.repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=s-${name}&name=${name}`;

const legacyMethods = (call: number) => mocks.connectOutbound.mock.calls[call]?.[1].methods;

beforeEach(() => {
  protocol.value = 1;
  protocol.outbound = false;
  mocks.sharedOutbound.list.mockResolvedValue([]);
  camera = fakeCamera();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
});

test.each([
  ["paste", openByPaste],
  ["scan", scan],
])("an enabled v2 %s starts once after an explicit approval", async (_input, open) => {
  protocol.value = 2;
  protocol.outbound = true;
  mocks.sharedOutbound.check.mockResolvedValue({ kind: "missing" });
  mocks.sharedOutbound.connect.mockResolvedValue({ kind: "checking", deadline: 220 });
  render(Page);
  await open(uriFor("e"));
  const approve = await screen.findByRole<HTMLButtonElement>("button", {
    name: /^つなぐ（最小）/u,
  });
  await waitFor(() => {
    expect(approve.disabled).toBe(false);
  });
  expect(mocks.sharedOutbound.connect).not.toHaveBeenCalled();
  void fireEvent.click(approve);
  void fireEvent.click(approve);
  await screen.findByText(/接続の結果を確認中/u);
  expect(mocks.sharedOutbound.connect).toHaveBeenCalledTimes(1);
  expect(mocks.connectOutbound).not.toHaveBeenCalled();
});

test("an enabled v2 connection with confirmed different rules asks the user to update", async () => {
  protocol.value = 2;
  protocol.outbound = true;
  mocks.sharedOutbound.check.mockResolvedValue({ kind: "missing" });
  mocks.sharedOutbound.connect.mockRejectedValueOnce(new SyncRulesMismatch());
  render(Page);
  await openByPaste(uriFor("e"));
  const approve = await screen.findByRole<HTMLButtonElement>("button", {
    name: /^つなぐ（最小）/u,
  });
  await waitFor(() => {
    expect(approve.disabled).toBe(false);
  });
  await fireEvent.click(approve);
  expect((await screen.findByRole("alert")).textContent).toBe(
    "アプリとサーバの版が合いません。アプリを更新して、もう一度お試しください。",
  );
});

test("an expired attempt needs an authenticated current state and another approval", async () => {
  protocol.value = 2;
  protocol.outbound = true;
  mocks.sharedOutbound.check.mockResolvedValue({ kind: "unknown", deadline: 199 });
  mocks.sharedOutbound.review.mockRejectedValueOnce(new Error("unavailable"));
  const review: ReviewedConnection = {
    state: "logged_out",
    generation: 2,
    client: "e".repeat(64),
    operationId: "f".repeat(64),
  };
  mocks.sharedOutbound.review.mockResolvedValue(review);
  mocks.sharedOutbound.connect.mockResolvedValue({ kind: "checking", deadline: 220 });
  render(Page);
  await openByPaste(uriFor("e"));
  const check = await screen.findByRole("button", { name: "接続一覧から今の状態を確認" });
  expect(screen.queryByRole("button", { name: /^つなぐ（最小）/u })).toBeNull();
  await fireEvent.click(check);
  expect(await screen.findByText("現在の接続状態を確認できません。")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^つなぐ（最小）/u })).toBeNull();
  await fireEvent.click(check);
  expect(await screen.findByText("接続一覧ではログアウト済みです。")).toBeTruthy();
  expect(mocks.sharedOutbound.connect).not.toHaveBeenCalled();
  await fireEvent.click(screen.getByRole("button", { name: /^新しい接続を承認/u }));
  await waitFor(() => {
    expect(mocks.sharedOutbound.connect).toHaveBeenCalledTimes(1);
  });
});

test.each([
  [
    "completed",
    { kind: "completed", eventId: "a".repeat(64), deadline: 199 },
    /接続の応答を確認しました/u,
  ],
  ["released", { kind: "released" }, /この接続の試行は終了しました/u],
] satisfies [string, OutboundStatus, RegExp][])(
  "explicit outcome check updates the expired attempt to %s",
  async (_kind, settled, text) => {
    protocol.value = 2;
    protocol.outbound = true;
    const client = "e".repeat(64);
    mocks.sharedOutbound.check.mockResolvedValue({ kind: "unknown", deadline: 199 });
    render(Page);
    await openByPaste(uriFor("e"));
    await screen.findByText(/接続の結果を確認できません/u);
    expect(screen.queryByText(text)).toBeNull();
    mocks.sharedOutbound.check.mockResolvedValueOnce(settled);
    await fireEvent.click(screen.getByRole("button", { name: "結果をもう一度確認" }));
    await screen.findByText(text);
    expect(mocks.sharedOutbound.check).toHaveBeenCalledWith(client, true);
    expect(mocks.sharedOutbound.connect).not.toHaveBeenCalled();
  },
);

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
  expect(screen.queryByRole("button", { name: /^つなぐ（最小）/u })).toBeNull();
  await user.click(screen.getByRole("button", { name: "内容を確かめる" }));
  expect(await screen.findByText(/Second/u)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: /^つなぐ（最小）/u }));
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
  expect(screen.queryByRole("button", { name: /^つなぐ（最小）/u })).toBeNull();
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
  const approve = await screen.findByRole("button", { name: /^つなぐ（最小）/u });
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
  await user.click(await screen.findByRole("radio", { name: /^基本/u }));
  expect(screen.getByRole<HTMLInputElement>("radio", { name: /^基本/u }).checked).toBe(true);
  await scan(uriFor("b"));
  await screen.findByText(/Appb/u);
  expect(screen.getAllByRole<HTMLInputElement>("radio").map((radio) => radio.checked)).toEqual([
    true,
    false,
    false,
  ]);
  await user.click(screen.getByRole("button", { name: /^つなぐ（最小）/u }));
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
      const approve = await screen.findByRole("button", { name: /^つなぐ（最小）/u });
      void fireEvent.click(approve);
      void fireEvent.click(approve);
      await screen.findByRole("alert");
      void fireEvent.click(approve);
      expect(mocks.connectOutbound).toHaveBeenCalledTimes(1);
      // 承認は消費済み。確かめ直すまで承認のボタンは出ない。
      expect(screen.queryByRole("button", { name: /^つなぐ（最小）/u })).toBeNull();
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "内容を確かめる" }));
      await user.click(await screen.findByRole("button", { name: /^つなぐ（最小）/u }));
      await waitFor(() => {
        expect(mocks.connectOutbound).toHaveBeenCalledTimes(2);
      });
    },
  );
});

// ───── カードを選んでから「つなぐ」（従来の方式。付与はカードと同じ展開） ─────

const withPerms = (key: string, perms?: string) =>
  `${uriFor(key)}${perms === undefined ? "" : `&perms=${encodeURIComponent(perms)}`}`;
const grantsShown = () =>
  [...document.querySelectorAll(".choice .grants")].map((node) => node.textContent);
const kindsIn = (text: string | null | undefined) =>
  [...(text ?? "").matchAll(/kind ([0-9、]+)）/gu)].flatMap((match) =>
    (match[1] ?? "").split("、").map(Number),
  );
const signEvent = (kind: number) => ({
  id: `k${kind}`,
  method: "sign_event" as const,
  event: { kind, created_at: 1, tags: [], content: "", pubkey: "" },
});

test.each([
  ["no declaration (the whole template)", undefined],
  ["a narrow declaration", "sign_event:1,sign_event:7,nip44_decrypt"],
  [
    "a broad declaration",
    "sign_event:1,sign_event:6,sign_event:7,sign_event:16,sign_event:20,sign_event:21,sign_event:22,sign_event:1063,sign_event:1111,sign_event:30023",
  ],
  ["an empty-intersection declaration", "sign_event:0,sign_event:3,nip04_encrypt"],
])("%s: what the cards show is exactly what the legacy grant allows", async (_name, perms) => {
  let granted: Permissions = { methods: [], kinds: [] };
  let sent = "";
  mocks.connectOutbound.mockImplementation((target, permissions) => {
    sent = target;
    granted = permissions;
    return Promise.resolve({ kind: "completed" });
  });
  render(Page);
  const text = withPerms("a", perms);
  await openByPaste(text);
  expect(await screen.findByText(/未検証のアプリ/u)).toBeTruthy();
  // 読んだだけでは接続しない。最小が選ばれている。
  expect(mocks.connectOutbound).not.toHaveBeenCalled();
  const radios = screen.getAllByRole<HTMLInputElement>("radio");
  expect(radios.map((radio) => radio.checked)).toEqual([true, false, false]);
  expect(screen.getByTestId("legacy-template-note").textContent).toContain("断ります");
  // 署名器と同じ原文（parseUri）で展開した kind と、カードの表示が一致する。
  const raw = parseUri(text).requestedPermissions;
  const shown = grantsShown();
  for (const [index, id] of (["minimal", "basic", "broad"] as const).entries())
    expect(kindsIn(shown[index])).toEqual(expandTemplate(id, raw).signKinds);
  const user = userEvent.setup();
  await user.click(screen.getByRole("radio", { name: /^広め/u }));
  const connect = await screen.findByRole("button", { name: /^つなぐ（広め）/u });
  const kinds = kindsIn(connect.textContent);
  expect(kinds).toEqual(expandTemplate("broad", raw).signKinds);
  await user.click(connect);
  await waitFor(() => {
    expect(mocks.connectOutbound).toHaveBeenCalledTimes(1);
  });
  expect(sent).toBe(text);
  // 付与（版 1 の権限）で確認なしに許されるのは、カードの kind だけ。
  const client = { connected: true, blocked: false, permissions: granted };
  const allowed = [...templates.broad, 0, 3, 5, 9734, 30078].filter(
    (kind) => decide(client, signEvent(kind)).kind === "allow",
  );
  expect(allowed.toSorted((a, b) => a - b)).toEqual(kinds);
  expect(decide(client, { id: "pk", method: "get_public_key" }).kind).toBe("allow");
  expect(
    decide(client, { id: "c", method: "nip44_decrypt", peer: "aa", ciphertext: "x" }).kind,
  ).toBe("deny");
  await screen.findByText(/つながりました/u);
});

test("an undeclared app is described plainly, not as 申告なし", async () => {
  render(Page);
  await openByPaste(withPerms("a"));
  const note = await screen.findByTestId("no-claims");
  expect(note.textContent).toContain("このアプリは、求める操作を申告していません");
  expect(document.body.textContent).not.toMatch(/申告なし/u);
});

test("やめる discards the confirmation without connecting", async () => {
  render(Page);
  const user = userEvent.setup();
  await openByPaste(withPerms("a"));
  await user.click(await screen.findByRole("button", { name: "やめる" }));
  expect(screen.queryByRole("button", { name: /^つなぐ/u })).toBeNull();
  expect(mocks.connectOutbound).not.toHaveBeenCalled();
});

// ───── 共有（API 版 2）: QR・貼り付けでの接続はまだ使えない（L68、I3b-2s） ─────

test("shared (API 2): no outbound connect is offered; the bunker URI is suggested instead", () => {
  protocol.value = 2;
  render(Page);
  const note = screen.getByTestId("outbound-unavailable");
  expect(note.textContent).toContain("この版では、QR・貼り付けでの接続はまだ使えません");
  expect(note.textContent).toContain("bunker URI");
  expect(screen.queryByLabelText("nostrconnect://")).toBeNull();
  expect(screen.queryByRole("button", { name: "QR を読み取る" })).toBeNull();
  expect(screen.queryByRole("button", { name: "内容を確かめる" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^つなぐ/u })).toBeNull();
  expect(screen.getByRole("button", { name: "bunker URI を作る" })).toBeTruthy();
  expect(mocks.connectOutbound).not.toHaveBeenCalled();
});
