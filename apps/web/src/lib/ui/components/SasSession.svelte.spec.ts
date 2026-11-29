import { cleanup, fireEvent, render, screen, within } from "@testing-library/svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { shownEmoji } from "../../pairing/emoji.ts";
import { SasStartRejected } from "../../storage/index.ts";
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
    ui.onView({ phase: "comparing", sid: "01".repeat(16), emoji, reason: undefined });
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
    ui.onView({ phase: "waiting", sid: "01".repeat(16), emoji: undefined, reason: undefined });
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
        sid: "01".repeat(16),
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
