import { describe, expect, it } from "vite-plus/test";
import { openNotificationTarget } from "./click.ts";
import { clickTarget } from "./notice.ts";

const origin = "https://rime.example";
const path = "/confirm?account=a&job=b&deadline=2";

function clients(urls: string[]) {
  const focused: string[] = [];
  const opened: string[] = [];
  return {
    focused,
    opened,
    api: {
      matchAll: () =>
        Promise.resolve(
          urls.map((url) => ({
            url,
            focus: () => {
              focused.push(url);
              return Promise.resolve();
            },
          })),
        ),
      openWindow: (url: string) => {
        opened.push(url);
        return Promise.resolve();
      },
    },
  };
}

describe("notification click", () => {
  it("opens the confirm page when it is not open yet", async () => {
    const env = clients([`${origin}/devices`]);
    await openNotificationTarget(env.api, origin, { url: path });
    expect(env.opened).toEqual([`${origin}${path}`]);
    expect(env.focused).toEqual([]);
  });

  it("focuses the confirm page when it is already open", async () => {
    const env = clients([`${origin}/`, `${origin}${path}`]);
    await openNotificationTarget(env.api, origin, { url: path });
    expect(env.focused).toEqual([`${origin}${path}`]);
    expect(env.opened).toEqual([]);
  });

  it("opens only a same-origin URL after resolving it (a backslash is a slash in a URL)", async () => {
    const env = clients([]);
    await openNotificationTarget(env.api, origin, { url: "/\\evil.example/x" });
    await openNotificationTarget(env.api, origin, { url: "/\t/evil.example" });
    expect(env.opened.every((url) => new URL(url).origin === origin)).toBe(true);
    expect(env.opened).toHaveLength(2);
  });

  it("never opens another origin or a malformed target", () => {
    expect(clickTarget({ url: "https://evil.example/" })).toBe("/");
    expect(clickTarget({ url: "//evil.example/" })).toBe("/");
    expect(clickTarget(null)).toBe("/");
    expect(clickTarget({ url: 3 })).toBe("/");
  });
});
