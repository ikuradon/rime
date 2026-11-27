import { clickTarget } from "./notice.ts";

interface WindowLike {
  readonly url: string;
  focus(): Promise<unknown>;
}

export interface ClientsLike {
  matchAll(options: { type: "window"; includeUncontrolled: true }): Promise<readonly WindowLike[]>;
  openWindow(url: string): Promise<unknown>;
}

/**
 * 通知のクリック。確認ページがすでに開いていればそこへ focus し、なければ開く。
 * ほかの画面（登録の途中など）は、遷移させずに別に開く。
 */
export async function openNotificationTarget(
  clients: ClientsLike,
  origin: string,
  data: unknown,
): Promise<void> {
  const target = new URL(clickTarget(data), origin);
  const open = await clients.matchAll({ type: "window", includeUncontrolled: true });
  const same = open.find((client) => {
    try {
      const url = new URL(client.url);
      return (
        url.origin === target.origin &&
        url.pathname + url.search === target.pathname + target.search
      );
    } catch {
      return false;
    }
  });
  if (same === undefined) {
    await clients.openWindow(target.href);
  } else {
    await same.focus();
  }
}
