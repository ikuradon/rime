/* oxlint-disable eslint/max-lines -- 招待コードの QR の読み取りと、再入力の待ちの試験を同じ画面の mock で続ける */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { fakeCamera } from "../../lib/camera/fake-camera.ts";
import { RegistrationInviteNeeded } from "../../lib/ui/registration-invite-needed.ts";

const CODE = "0123456789abcdef".repeat(4);

const listening = () => vi.spyOn(BroadcastChannel.prototype, "addEventListener");

const mocks = vi.hoisted(() => ({
  run: vi.fn<(nsec?: string, invite?: string) => Promise<unknown>>(),
  start: vi.fn<(rt: unknown, input: { kind: string; invite?: string }) => Promise<unknown>>(),
  resume: vi.fn<() => unknown>(),
  adopt: vi.fn<() => Promise<void>>(),
  resuming: false,
  step: "account" as "account" | "user",
}));

vi.mock("$app/navigation", () => ({
  beforeNavigate: vi.fn<() => void>(),
  goto: vi.fn<() => void>(),
}));
vi.mock("$app/paths", () => ({ resolve: (path: string) => path, asset: (path: string) => path }));
vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: {
    get phase() {
      return mocks.resuming ? "registering" : "none";
    },
    info: { registration: "invite" },
    rt: {},
    get boot() {
      return mocks.resuming
        ? { kind: "registering", key: {}, saved: { kind: "dkg" } }
        : { kind: "none" };
    },
    adopt: mocks.adopt,
  },
}));
vi.mock("../../lib/ui/registration-flow.ts", () => ({
  Registration: { start: mocks.start, resume: mocks.resume },
}));

let camera = fakeCamera();
vi.mock("../../lib/camera/scanner.ts", async (original) => ({
  ...(await original()),
  browserDeps: () => camera.deps,
}));

const { default: Page } = await import("./+page.svelte");

let fetchSpy = vi.spyOn(globalThis, "fetch");

beforeEach(() => {
  camera = fakeCamera();
  mocks.step = "account";
  fetchSpy = vi.spyOn(globalThis, "fetch");
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  mocks.run.mockResolvedValue({ account: {}, persistent: true });
  mocks.start.mockResolvedValue({ kind: "dkg", step: "account", run: mocks.run });
  mocks.resume.mockReturnValue({
    kind: "dkg",
    get step() {
      return mocks.step;
    },
    run: mocks.run,
  });
});

afterEach(() => {
  cleanup();
  mocks.resuming = false;
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const field = (): HTMLInputElement => screen.getByLabelText<HTMLInputElement>("招待コード");

async function openCamera(): Promise<void> {
  await fireEvent.click(screen.getByRole("button", { name: "QR を読み取る" }));
  await waitFor(() => {
    expect(camera.workers[0]?.posted.length).toBeGreaterThan(0);
  });
}

function expectNoRegistration(): void {
  expect(mocks.start).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
}

test("a valid invite QR fills the field, stops the camera and starts no registration", async () => {
  render(Page);
  await openCamera();
  expect(camera.requests[0]).toEqual({
    video: { facingMode: { ideal: "environment" } },
    audio: false,
  });
  camera.workers[0]?.detect(`  ${CODE} `);
  await waitFor(() => {
    expect(field().value).toBe(CODE);
  });
  expect(screen.getByRole("status", { name: "" }).textContent).toBeTruthy();
  expect(screen.getByText(/招待コードを読み取りました/u)).toBeTruthy();
  expect(camera.allStopped()).toBe(true);
  expect(camera.workers[0]?.terminated).toBe(1);
  expect(screen.queryByLabelText("カメラの映像")).toBeNull();
  expectNoRegistration();
});

test("the scanned value stays editable and is only used when 登録する is pressed", async () => {
  render(Page);
  await openCamera();
  camera.workers[0]?.detect(CODE);
  await waitFor(() => {
    expect(field().value).toBe(CODE);
  });
  await fireEvent.input(field(), { target: { value: `${CODE.slice(0, 63)}f` } });
  expect(screen.queryByText(/招待コードを読み取りました/u)).toBeNull();
  expectNoRegistration();
  await fireEvent.click(screen.getByRole("button", { name: "登録する" }));
  await waitFor(() => {
    expect(mocks.start).toHaveBeenCalledTimes(1);
  });
  expect(mocks.start.mock.calls[0]?.[1].invite).toBe(`${CODE.slice(0, 63)}f`);
});

test.each([
  ["nostrconnect", `nostrconnect://${"a".repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=s1`],
  ["bunker", `bunker://${"a".repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=s2`],
  ["a device pairing QR", "rime-pair:secret-pairing-token"],
  ["a web page", "https://example.com/secret-token"],
  ["a code with a line break", `${CODE.slice(0, 32)}\n${CODE.slice(32)}`],
  ["a code with a zero-width space", `${CODE}${String.fromCodePoint(0x200b)}`],
  ["a code with a trailing CRLF", `${CODE}\r\n`],
  ["a code with a trailing tab", `${CODE}\t`],
  ["a code with a leading BOM", `${String.fromCodePoint(0xfeff)}${CODE}`],
  ["an upper-case code", CODE.toUpperCase()],
  ["a very long string", "ab".repeat(5000)],
])("%s is refused with a plain message, nothing is filled or echoed", async (_name, text) => {
  render(Page);
  await openCamera();
  camera.workers[0]?.detect(text);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("招待コードの QR コードではありません");
  expect(alert.textContent).toContain("コードを入力してください");
  expect(document.body.textContent).not.toContain("secret");
  expect(document.body.textContent).not.toContain("relay.example");
  expect(field().value).toBe("");
  expect(field().disabled).toBe(false);
  expect(camera.allStopped()).toBe(true);
  expect(camera.workers[0]?.terminated).toBe(1);
  expectNoRegistration();
});

test.each([
  ["permission denied", "NotAllowedError", /カメラの使用が許可されませんでした/u],
  ["no camera", "NotFoundError", /使えるカメラがありません/u],
  ["camera in use", "NotReadableError", /カメラを使用中です/u],
])("%s explains and leaves manual entry usable", async (_name, errorName, message) => {
  camera.deny(errorName);
  render(Page);
  await fireEvent.click(screen.getByRole("button", { name: "QR を読み取る" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(message);
  expect(alert.textContent).toContain("招待コードを入力してください");
  expect(field().disabled).toBe(false);
  await fireEvent.input(field(), { target: { value: CODE } });
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "登録する" }).disabled).toBe(false);
  expect(camera.workers).toHaveLength(0);
  expectNoRegistration();
});

test("without getUserMedia the button leads back to manual entry", async () => {
  camera.unavailable();
  render(Page);
  await fireEvent.click(screen.getByRole("button", { name: "QR を読み取る" }));
  expect((await screen.findByRole("alert")).textContent).toContain("招待コードを入力してください");
  expect(camera.workers).toHaveLength(0);
  expect(field().disabled).toBe(false);
});

test("a double detection and a double tap fill the field once and open one camera", async () => {
  render(Page);
  const button = screen.getByRole("button", { name: "QR を読み取る" });
  await fireEvent.click(button);
  await fireEvent.click(button);
  await waitFor(() => {
    expect(camera.workers[0]?.posted.length).toBeGreaterThan(0);
  });
  expect(camera.requests).toHaveLength(1);
  const worker = camera.workers[0];
  worker?.detect(CODE);
  worker?.detect("f".repeat(64));
  await waitFor(() => {
    expect(field().value).toBe(CODE);
  });
  expect(camera.workers).toHaveLength(1);
  expect(worker?.terminated).toBe(1);
});

test("registration cannot start while the camera is open", async () => {
  render(Page);
  await fireEvent.input(field(), { target: { value: CODE } });
  const submit = screen.getByRole<HTMLButtonElement>("button", { name: "登録する" });
  expect(submit.disabled).toBe(false);
  await openCamera();
  expect(submit.disabled).toBe(true);
  // Enter キーによるフォームの送信でも始めない。
  await fireEvent.submit(field());
  expect(mocks.start).not.toHaveBeenCalled();
  await fireEvent.click(screen.getByRole("button", { name: "やめる" }));
  expect(submit.disabled).toBe(false);
  expect(camera.allStopped()).toBe(true);
  expect(camera.workers[0]?.terminated).toBe(1);
  expectNoRegistration();
});

test("leaving the page while the permission prompt is open stops the late stream", async () => {
  const grant = camera.hold();
  const view = render(Page);
  await fireEvent.click(screen.getByRole("button", { name: "QR を読み取る" }));
  await waitFor(() => {
    expect(camera.requests).toHaveLength(1);
  });
  view.unmount();
  grant();
  await waitFor(() => {
    expect(camera.allStopped()).toBe(true);
  });
  expect(camera.workers).toHaveLength(0);
});

test("hiding the page or pagehide stops tracks and worker and returns to manual entry", async () => {
  const hidden = vi.spyOn(document, "visibilityState", "get");
  render(Page);
  await openCamera();
  hidden.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  expect((await screen.findByRole("alert")).textContent).toContain("招待コードを入力してください");
  expect(camera.allStopped()).toBe(true);
  expect(camera.workers[0]?.terminated).toBe(1);
  expect(screen.queryByLabelText("カメラの映像")).toBeNull();
  expect(field().disabled).toBe(false);
  hidden.mockRestore();

  await fireEvent.click(screen.getByRole("button", { name: "QR を読み取る" }));
  await waitFor(() => {
    expect(camera.workers[1]?.posted.length).toBeGreaterThan(0);
  });
  window.dispatchEvent(new Event("pagehide"));
  await waitFor(() => {
    expect(camera.workers[1]?.terminated).toBe(1);
  });
  expect(camera.allStopped()).toBe(true);
  expectNoRegistration();
});

test("a worker failure stops the camera and returns to manual entry", async () => {
  render(Page);
  await openCamera();
  camera.workers[0]?.fail();
  expect((await screen.findByRole("alert")).textContent).toContain("招待コードを入力してください");
  expect(camera.allStopped()).toBe(true);
  expect(camera.workers[0]?.terminated).toBe(1);
});

test("the invite asked for again after a verified registration can also be scanned", async () => {
  mocks.resuming = true;
  mocks.run.mockRejectedValueOnce(new RegistrationInviteNeeded());
  render(Page);
  await fireEvent.click(screen.getByRole("button", { name: "続ける" }));
  await screen.findByLabelText("招待コード");
  await openCamera();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "続ける" }).disabled).toBe(true);
  camera.workers[0]?.detect(CODE);
  await waitFor(() => {
    expect(field().value).toBe(CODE);
  });
  expect(mocks.run).toHaveBeenCalledTimes(1);
  await fireEvent.click(screen.getByRole("button", { name: "続ける" }));
  await screen.findByText(/復旧キットを作って安全な場所/u);
  expect(mocks.run).toHaveBeenLastCalledWith(undefined, CODE);
  expect(fetchSpy).not.toHaveBeenCalled();
});

// enrollment の知らせ（rime-account）を送り、画面に届くまで待つ。
async function notifyEnrollment(listener: ReturnType<typeof listening>): Promise<void> {
  const recipient = listener.mock.contexts.find(
    (channel): channel is BroadcastChannel =>
      channel instanceof BroadcastChannel && channel.name === "rime-account",
  );
  if (recipient === undefined) throw new Error("The page did not subscribe to enrollment notices");
  const delivered = new Promise<Event>((resolve) => {
    recipient.addEventListener("message", resolve, { once: true });
  });
  const sender = new BroadcastChannel("rime-account");
  try {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is same-origin
    sender.postMessage({ type: "enrollment" });
    await delivered;
  } finally {
    sender.close();
  }
}

async function askForInviteAgain(): Promise<void> {
  mocks.resuming = true;
  mocks.run.mockRejectedValueOnce(new RegistrationInviteNeeded());
  render(Page);
  await fireEvent.click(screen.getByRole("button", { name: "続ける" }));
  await screen.findByLabelText("招待コード");
}

test("an enrollment notice does not rerun the registration with a scanned invite before 続ける", async () => {
  const listener = listening();
  await askForInviteAgain();
  await openCamera();
  camera.workers[0]?.detect(CODE);
  await waitFor(() => {
    expect(field().value).toBe(CODE);
  });
  await notifyEnrollment(listener);
  expect(mocks.run).toHaveBeenCalledTimes(1);
  expect(field().value).toBe(CODE);
  expect(fetchSpy).not.toHaveBeenCalled();
  await fireEvent.click(screen.getByRole("button", { name: "続ける" }));
  await screen.findByText(/復旧キットを作って安全な場所/u);
  expect(mocks.run).toHaveBeenCalledTimes(2);
  expect(mocks.run).toHaveBeenLastCalledWith(undefined, CODE);
});

test("an enrollment notice does not rerun the registration with a typed invite before 続ける", async () => {
  const listener = listening();
  await askForInviteAgain();
  await fireEvent.input(field(), { target: { value: "typed-code" } });
  await notifyEnrollment(listener);
  expect(mocks.run).toHaveBeenCalledTimes(1);
  expect(field().value).toBe("typed-code");
  expect(fetchSpy).not.toHaveBeenCalled();
  await fireEvent.click(screen.getByRole("button", { name: "続ける" }));
  await screen.findByText(/復旧キットを作って安全な場所/u);
  expect(mocks.run).toHaveBeenLastCalledWith(undefined, "typed-code");
});

test.each([
  {
    trigger: "button",
    retry: () => fireEvent.click(screen.getByRole("button", { name: "続ける" })),
  },
  { trigger: "enrollment notice", retry: notifyEnrollment },
])(
  "after accepting a reentered invite, the next failed step can be retried by $trigger",
  async ({ retry }) => {
    const listener = listening();
    await askForInviteAgain();
    await fireEvent.input(field(), { target: { value: "typed-code" } });
    mocks.run.mockImplementationOnce(() => {
      mocks.step = "user";
      return Promise.reject(new Error("temporary failure"));
    });
    await fireEvent.click(screen.getByRole("button", { name: "続ける" }));
    await waitFor(() => {
      expect(screen.queryByLabelText("招待コード")).toBeNull();
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "続ける" }).disabled).toBe(
        false,
      );
    });
    await retry(listener);
    await screen.findByText(/復旧キットを作って安全な場所/u);
    expect(mocks.run).toHaveBeenCalledTimes(3);
    expect(mocks.run.mock.lastCall).toEqual([undefined]);
  },
);

test("an enrollment notice retries a failed DKG registration outside invite reentry", async () => {
  const listener = listening();
  mocks.resuming = true;
  mocks.run.mockRejectedValueOnce(new Error("temporary failure"));
  render(Page);
  await fireEvent.click(screen.getByRole("button", { name: "続ける" }));
  await screen.findByRole("alert");
  await notifyEnrollment(listener);
  await screen.findByText(/復旧キットを作って安全な場所/u);
  expect(mocks.run).toHaveBeenCalledTimes(2);
  expect(mocks.run.mock.lastCall).toEqual([undefined]);
});
