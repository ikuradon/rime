/* oxlint-disable typescript/no-unsafe-type-assertion -- the fakes implement only the calls the gate uses */
/**
 * 試験だけ: `SendGate`（send-gate.svelte.ts）の Web Lock と保存の差し替え。一つの `fakeLocks()`・`memoryStorage()` を
 * 二つの部品に渡すと、同じブラウザの二つの文書（タブ）として振る舞う（UI-S6 の結合試験でも使える）。
 */

/** 一つのブラウザの Web Lock（文書をまたぐ）。`hold` で、ほかの文書が持っていることにする。 */
export function fakeLocks(): LockManager & { hold: (name: string) => () => void } {
  const held = new Set<Lock>();
  const take = (lock: Lock): (() => void) => {
    held.add(lock);
    return () => {
      held.delete(lock);
    };
  };
  return {
    hold: (name: string) => take({ name, mode: "exclusive" }),
    async request(
      name: string,
      options: LockOptions,
      callback: (lock: Lock | null) => unknown,
    ): Promise<unknown> {
      if (options.ifAvailable !== true) throw new Error("unexpected");
      const mode = options.mode ?? "exclusive";
      if (
        [...held].some(
          (lock) => lock.name === name && (mode === "exclusive" || lock.mode === "exclusive"),
        )
      )
        return callback(null);
      const lock = { name, mode };
      const release = take(lock);
      try {
        return await callback(lock);
      } finally {
        release();
      }
    },
    query: () => Promise.resolve({ held: [...held] }),
  } as LockManager & { hold: (name: string) => () => void };
}

/** 保存（localStorage の形）。`fail` で、読み・書き・消しのどれかを例外にする。 */
export function memoryStorage(): Storage & {
  fail: (operation: "get" | "set" | "remove", failing: boolean) => void;
} {
  const values = new Map<string, string>();
  const failing = new Set<string>();
  const check = (operation: string): void => {
    if (failing.has(operation)) throw new DOMException("storage failed", "SecurityError");
  };
  return {
    fail(operation: "get" | "set" | "remove", on: boolean) {
      if (on) failing.add(operation);
      else failing.delete(operation);
    },
    getItem: (key: string) => {
      check("get");
      return values.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      check("set");
      values.set(key, value);
    },
    removeItem: (key: string) => {
      check("remove");
      values.delete(key);
    },
  } as Storage & { fail: (operation: "get" | "set" | "remove", failing: boolean) => void };
}
