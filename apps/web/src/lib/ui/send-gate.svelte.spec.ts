/* oxlint-disable typescript/no-unsafe-type-assertion -- the fake implements only the LockManager calls the gate uses */
// 同じ対象への送信をブラウザの中で一回にする部品（send-gate.svelte.ts。PR #130 のレビュー t279 の F1）。Web Lock と
// 保存の印を差し替えて、別の文書の送信中・前の送信の印が残った再入場・一覧を読めないときを確かめる。
import { flushSync } from "svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { createSendGate, type SendGate } from "./send-gate.svelte.ts";

/** 一つのブラウザの Web Lock（文書をまたぐ）。 */
function fakeLocks(): LockManager & { hold: (name: string) => () => void } {
  const held = new Set<string>();
  return {
    hold(name: string) {
      held.add(name);
      return () => {
        held.delete(name);
      };
    },
    async request(
      name: string,
      options: LockOptions,
      callback: (lock: Lock | null) => unknown,
    ): Promise<unknown> {
      if (options.ifAvailable !== true) throw new Error("unexpected");
      if (held.has(name)) return callback(null);
      held.add(name);
      try {
        return await callback({ name, mode: "exclusive" });
      } finally {
        held.delete(name);
      }
    },
    query: () =>
      Promise.resolve({ held: [...held].map((name) => ({ name, mode: "exclusive" as const })) }),
  } as LockManager & { hold: (name: string) => () => void };
}

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  } as Storage;
}

const KEY = "device:acct:target";
const NAME = `rime-send:${KEY}`;
let stop: (() => void) | undefined;

afterEach(() => {
  stop?.();
  stop = undefined;
});

function gate(
  locks: LockManager,
  storage: Storage,
  reconcile: () => Promise<boolean> = () => Promise.resolve(true),
): SendGate {
  let created: SendGate | undefined;
  stop = $effect.root(() => {
    created = createSendGate({ key: () => KEY, reconcile, locks, storage });
  });
  flushSync();
  if (created === undefined) throw new Error("gate was not created");
  return created;
}

test("送っている間は鍵と印を持ち、終わったら（失敗でも）印を消す", async () => {
  const locks = fakeLocks();
  const storage = memoryStorage();
  const subject = gate(locks, storage);
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  const seen: (string | null)[] = [];
  const outcome = await subject.send(() => {
    seen.push(storage.getItem(NAME));
    return Promise.resolve(1);
  });
  expect(outcome).toEqual({ sent: true, value: 1 });
  expect(seen[0]).not.toBeNull();
  expect(storage.getItem(NAME)).toBeNull();
  await expect(subject.send(() => Promise.reject(new Error("offline")))).rejects.toThrow("offline");
  expect(storage.getItem(NAME)).toBeNull();
});

test("別の文書が同じ対象へ送っている間は送らず、終わったら一覧を読み直してから送れる", async () => {
  const locks = fakeLocks();
  const storage = memoryStorage();
  const reconcile = vi.fn<() => Promise<boolean>>(() => Promise.resolve(true));
  const release = locks.hold(NAME);
  storage.setItem(NAME, "1");
  const subject = gate(locks, storage, reconcile);
  await vi.waitFor(() => {
    expect(subject.state).toBe("elsewhere");
  });
  const run = vi.fn<() => Promise<number>>(() => Promise.resolve(1));
  expect(await subject.send(run)).toEqual({ sent: false });
  expect(run).not.toHaveBeenCalled();
  expect(subject.blocked).toBe(true);
  // ほかの文書が送り終えた（鍵を離し、印を消した）。
  storage.removeItem(NAME);
  release();
  subject.recheck();
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  expect(reconcile).toHaveBeenCalledTimes(1);
  expect(await subject.send(run)).toEqual({ sent: true, value: 1 });
});

test("前の送信の印だけが残っていたら（成否が分からない再入場）、一覧を照合するまで送らない", async () => {
  const locks = fakeLocks();
  const storage = memoryStorage();
  storage.setItem(NAME, "1");
  const read = Promise.withResolvers<boolean>();
  const subject = gate(locks, storage, () => read.promise);
  await vi.waitFor(() => {
    expect(subject.state).toBe("checking");
  });
  const run = vi.fn<() => Promise<number>>(() => Promise.resolve(1));
  expect(await subject.send(run)).toEqual({ sent: false });
  expect(run).not.toHaveBeenCalled();
  read.resolve(true);
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  expect(storage.getItem(NAME)).toBeNull();
  expect(await subject.send(run)).toEqual({ sent: true, value: 1 });
});

test("一覧を読めなければ unchecked のまま送らない。もう一度確かめて読めたら送れる", async () => {
  const locks = fakeLocks();
  const storage = memoryStorage();
  storage.setItem(NAME, "1");
  let readable = false;
  const subject = gate(locks, storage, () => Promise.resolve(readable));
  await vi.waitFor(() => {
    expect(subject.state).toBe("unchecked");
  });
  expect(subject.blocked).toBe(true);
  expect(storage.getItem(NAME)).not.toBeNull();
  readable = true;
  subject.recheck();
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  expect(storage.getItem(NAME)).toBeNull();
});
