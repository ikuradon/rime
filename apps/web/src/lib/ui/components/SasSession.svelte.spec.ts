import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { shownEmoji } from "../../pairing/emoji.ts";
import { SasStartRejected } from "../../storage/index.ts";
import { NOT_STARTED_TEXT, NotStarted } from "../not-started.ts";
import { SasEnded, type SasUi } from "../sas-flow.ts";
import SasSession from "./SasSession.svelte";

afterEach(cleanup);

test("SAS renders the seven numbered emoji and destroys the attempt with the screen", async () => {
  const confirm = vi.fn<() => Promise<void>>().mockResolvedValue();
  const reject = vi.fn<() => void>();
  const disposed = vi.fn<() => void>();
  const emoji = shownEmoji(Uint8Array.of(3, 4, 3, 9, 21, 34, 2));
  const run = (ui: SasUi, signal: AbortSignal) => {
    ui.onControls({ confirm, reject, remainingMs: () => 9000 });
    ui.onView({ phase: "comparing", code: undefined, emoji, reason: undefined });
    return new Promise<void>((done) => {
      signal.addEventListener(
        "abort",
        () => {
          disposed();
          done();
        },
        { once: true },
      );
    });
  };
  const page = new AbortController();
  const component = render(SasSession, {
    role: "d2",
    page: page.signal,
    run,
    close: vi.fn<() => void>(),
  });
  const list = await screen.findByRole("list");
  const displayed = within(list).getAllByRole("listitem");
  expect(displayed).toHaveLength(7);
  expect(displayed.map((item) => item.textContent?.trim().replaceAll(/\s+/gu, " "))).toEqual(
    emoji.map(
      (item) => `${item.emoji} ${item.position}番目・${item.number} ${item.ja}（${item.name}）`,
    ),
  );
  expect(confirm).not.toHaveBeenCalled();
  await fireEvent.click(screen.getByRole("button", { name: "7 個とも同じ順で同じ" }));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(reject).not.toHaveBeenCalled();
  component.unmount();
  expect(disposed).toHaveBeenCalledTimes(1);
});

test("explicit cancellation during comparison asks the driver to notify the relay", async () => {
  const stopped = Promise.withResolvers<void>();
  const reject = vi.fn<() => void>(() => {
    stopped.resolve();
  });
  const run = (ui: SasUi, signal: AbortSignal) => {
    ui.onControls({ confirm: () => Promise.resolve(), reject, remainingMs: () => 9000 });
    ui.onView({ phase: "waiting", code: undefined, emoji: undefined, reason: undefined });
    expect(signal.aborted).toBe(false);
    return stopped.promise;
  };
  const page = new AbortController();
  render(SasSession, { role: "d1", page: page.signal, run, close: vi.fn<() => void>() });
  await fireEvent.click(await screen.findByRole("button", { name: "中止する" }));
  expect(reject).toHaveBeenCalledTimes(1);
  expect(await screen.findByRole("button", { name: "照合画面を閉じる" })).toBeTruthy();
});

test("local mailbox history explains the wait and allows the user to leave", async () => {
  const close = vi.fn<() => void>();
  render(SasSession, {
    role: "d2",
    page: new AbortController().signal,
    run: () => Promise.reject(new SasStartRejected("mailboxes", 90_000)),
    close,
  });
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("最近の照合コードの作成を試みた記録");
  expect(alert.textContent).toContain("約 2 分待って");
  expect(alert.textContent).toContain("QR の招待コードで追加");
  await fireEvent.click(await screen.findByRole("button", { name: "照合画面を閉じる" }));
  expect(close).toHaveBeenCalledTimes(1);
});

test("a relay publication rejection identifies the source of the limit", async () => {
  render(SasSession, {
    role: "d2",
    page: new AbortController().signal,
    run(ui: SasUi) {
      ui.onView({
        phase: "aborted",
        code: undefined,
        emoji: undefined,
        reason: "publish-rate-limited",
      });
      return Promise.reject(new SasEnded("publish-rate-limited"));
    },
    close: vi.fn<() => void>(),
  });
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("中継が照合コードの作成を制限しました");
  expect(alert.textContent).toContain("時間をおいて照合コードを作る");
  expect(alert.textContent).toContain("QR の招待コードで追加");
  expect(await screen.findByRole("button", { name: "照合画面を閉じる" })).toBeTruthy();
});

test("D2 shows its eight digits in the boxes, reads them one by one and copies them without a space", async () => {
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const shown = Promise.withResolvers<SasUi>();
  const page = new AbortController();
  try {
    render(SasSession, {
      role: "d2",
      page: page.signal,
      run(ui: SasUi, signal: AbortSignal) {
        ui.onView({ phase: "waiting", code: "01412096", emoji: undefined, reason: undefined });
        shown.resolve(ui);
        return new Promise<void>((done) => {
          signal.addEventListener("abort", () => {
            done();
          });
        });
      },
      close: vi.fn<() => void>(),
    });
    const code = await screen.findByRole("group", { name: "照合コード" });
    const boxes = code.querySelectorAll('[aria-hidden="true"] .group');
    expect([...boxes].map((box) => box.textContent?.replaceAll(/\s/gu, ""))).toEqual([
      "0141",
      "2096",
    ]);
    expect(within(code).getByText("0、1、4、1、2、0、9、6")).toBeTruthy();
    await fireEvent.click(within(code).getByRole("button", { name: "コピーする" }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("01412096");

    const emoji = shownEmoji(Uint8Array.of(3, 4, 3, 9, 21, 34, 2));
    (await shown.promise).onView({ phase: "comparing", code: undefined, emoji, reason: undefined });
    expect(
      await screen.findByText(
        /相手の端末に同じ 7 個の絵文字が出ていないときは「違う・中止」を押してください。/u,
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("group", { name: "照合コード" })).toBeNull();
  } finally {
    page.abort();
    vi.unstubAllGlobals();
  }
});

test("a wait that the browser ended at its start says that nothing was added", async () => {
  render(SasSession, {
    role: "d2",
    page: new AbortController().signal,
    run: () => Promise.reject(new NotStarted()),
    close: vi.fn<() => void>(),
  });
  expect((await screen.findByRole("alert")).textContent).toContain(NOT_STARTED_TEXT);
});
