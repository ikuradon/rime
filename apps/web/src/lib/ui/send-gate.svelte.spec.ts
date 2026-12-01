/* oxlint-disable eslint/max-lines -- 共有の部品の約束ごとに、再現の試験を一つの表に置く */
// 同じ対象への送信をブラウザの中で一回にする部品（send-gate.svelte.ts。PR #130 のレビュー t279 の F1 と、再レビュー
// t279-2 の F1a〜F1d）。Web Lock と保存を差し替え、二つの部品を同じブラウザの二つの文書として動かす。
import { flushSync } from "svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { createSendGate, type SendGate, type SendGateOptions } from "./send-gate.svelte.ts";
import { localSendGateStore } from "./send-gate-store.ts";
import { fakeLocks, memoryStorage } from "./send-gate-test-support.ts";

const KEY = "device:acct:target";
const NAME = `rime-send:${KEY}`;
const DONE = `rime-send-done:${KEY}`;
const stops: (() => void)[] = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** 一つの文書の部品（文書ごとの照合の記憶 `memory` を分ける）。 */
function gate(
  options: Partial<SendGateOptions> & Pick<SendGateOptions, "locks" | "storage">,
): SendGate {
  let created: SendGate | undefined;
  stops.push(
    $effect.root(() => {
      created = createSendGate({
        key: () => KEY,
        reconcile: () => Promise.resolve(true),
        memory: new Map(),
        ...options,
      });
    }),
  );
  flushSync();
  if (created === undefined) throw new Error("gate was not created");
  return created;
}

const ok = (): Promise<number> => Promise.resolve(1);

test("M1: 世代と印が同じ一覧更新は、照合中も idle のままで確認の版を保つ", async () => {
  const storage = memoryStorage();
  storage.setItem(DONE, JSON.stringify({ v: 1, id: "before", at: 1 }));
  const initial = {};
  let list = $state.raw<object>(initial);
  const displayed = (): object => list;
  const pending = Promise.withResolvers<object>();
  const read = vi.fn<() => Promise<object>>(() => pending.promise).mockResolvedValueOnce(initial);
  const memory = new Map();
  const subject = gate({ locks: fakeLocks(), storage, list: displayed, reconcile: read, memory });
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  const revision = subject.revision;
  flushSync(() => {
    list = {};
  });
  try {
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledTimes(2);
    });
    expect(subject.state).toBe("idle");
    expect(subject.revision).toBe(revision);
    const run = vi.fn<typeof ok>(ok);
    expect(await subject.send(run)).toMatchObject({ sent: false, reason: "unconfirmed" });
    expect(run).not.toHaveBeenCalled();
  } finally {
    pending.resolve(displayed());
  }
  await vi.waitFor(() => {
    expect(memory.get(KEY)).toMatchObject({ list: displayed() });
  });
  expect(subject.revision).toBe(revision);
});

test("L122: 一覧差し替え後のバックグラウンド照合が失敗したら unchecked にする", async () => {
  const storage = memoryStorage();
  storage.setItem(DONE, JSON.stringify({ v: 1, id: "before", at: 1 }));
  const initial = {};
  let list = $state.raw<object>(initial);
  const pending = Promise.withResolvers<false>();
  const reconcile = vi
    .fn<() => Promise<object | false>>(() => pending.promise)
    .mockResolvedValueOnce(initial);
  const subject = gate({ locks: fakeLocks(), storage, list: () => list, reconcile });
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });

  flushSync(() => {
    list = {};
  });
  await vi.waitFor(() => {
    expect(reconcile).toHaveBeenCalledTimes(2);
  });
  expect(subject.state).toBe("idle");
  pending.resolve(false);
  await vi.waitFor(() => {
    expect(subject.state).toBe("unchecked");
  });
});

test("L1: 別文書の読み取り中にも、照合前後の共有読み取りができる", async () => {
  const storage = memoryStorage();
  storage.setItem(DONE, JSON.stringify({ v: 1, id: "before", at: 1 }));
  const locks = fakeLocks();
  const store = localSendGateStore(storage);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const a = gate({
    locks,
    storage,
    store: {
      ...store,
      async snapshot(key) {
        started.resolve();
        await release.promise;
        return store.snapshot(key);
      },
    },
  });
  await started.promise;
  const b = gate({ locks, storage });
  try {
    await vi.waitFor(() => {
      expect(b.state).not.toBe("checking");
    });
    expect(b.state).toBe("idle");
    expect(a.state).toBe("checking");
  } finally {
    release.resolve();
  }
});

test("L2: 一覧の識別を使う照合が true だけを返したら、読み直しを繰り返さず止める", async () => {
  const storage = memoryStorage();
  storage.setItem(DONE, "1");
  const list = {};
  const reconcile = vi
    .fn<() => Promise<boolean>>(() => Promise.resolve(false))
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(true);
  const subject = gate({ locks: fakeLocks(), storage, list: () => list, reconcile });
  await vi.waitFor(() => {
    expect(subject.state).toBe("unchecked");
  });
  expect(reconcile).toHaveBeenCalledTimes(1);
  expect(storage.getItem(DONE)).toBe("1");
});

function noCompletionWrite(): Storage {
  const storage = memoryStorage();
  const set = storage.setItem.bind(storage);
  vi.spyOn(storage, "setItem").mockImplementation((key, value) => {
    if (key === DONE) throw new DOMException("full", "QuotaExceededError");
    set(key, value);
  });
  return storage;
}

function beforeLock(locks: LockManager, run: () => Promise<void>): LockManager {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- wrap the ifAvailable overload used by SendGate
  return {
    request: async (...args: Parameters<LockManager["request"]>) => {
      await run();
      return locks.request(...args);
    },
    query: async () => {
      const snapshot = await locks.query();
      await run();
      return snapshot;
    },
  } as LockManager;
}

test("F1b-1: 完了世代を書けない間は照合しても印が残り、古い一覧から送れない", async () => {
  const storage = noCompletionWrite();
  const locks = fakeLocks();
  const reconciled = vi.fn<() => Promise<boolean>>(() => Promise.resolve(true));
  const a = gate({ locks, storage, reconcile: reconciled });
  expect(await a.send(ok)).toEqual({ sent: true, value: 1 });
  a.recheck();
  await vi.waitFor(() => {
    expect(reconciled).toHaveBeenCalled();
  });
  const b = gate({ locks, storage });
  const run = vi.fn<typeof ok>(ok);
  expect(await b.send(run)).toMatchObject({ sent: false });
  expect(run).not.toHaveBeenCalled();
  expect(await a.send(run)).toMatchObject({ sent: false });
  expect(storage.getItem(NAME)).not.toBeNull();
  expect(storage.getItem(DONE)).toBeNull();
});

test("F1c-1: 照合の鍵を取りに行く直前に始まった送信の途中では一覧を読まない", async () => {
  const storage = noCompletionWrite();
  const locks = fakeLocks();
  const a = gate({ locks, storage });
  await vi.waitFor(() => {
    expect(a.state).toBe("idle");
  });
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<number>();
  const listed = Promise.withResolvers<boolean>();
  const read = vi.fn<() => Promise<boolean>>(() => listed.promise);
  let send: Promise<unknown> | undefined;
  const startSend = async (): Promise<void> => {
    send ??= a
      .send(() => {
        started.resolve();
        return response.promise;
      })
      .catch((cause: unknown) => cause);
    await started.promise;
  };
  const b = gate({
    locks: beforeLock(locks, startSend),
    storage,
    reconcile: read,
  });
  try {
    await vi.waitFor(() => {
      expect([b.state === "elsewhere", read.mock.calls.length > 0]).toContain(true);
    });
    expect(read).not.toHaveBeenCalled();
    expect(b.state).toBe("elsewhere");
  } finally {
    response.reject(new Error("応答なし"));
    listed.resolve(true);
  }
  expect(await send).toMatchObject({ message: "応答なし" });
});

test("F1c-1: 照合開始後に別文書の送信が応答不明で終わったら、その印には新しい照合が要る", async () => {
  const storage = memoryStorage();
  const locks = fakeLocks();
  const a = gate({ locks, storage });
  expect(await a.send(ok)).toEqual({ sent: true, value: 1 });
  await vi.waitFor(() => {
    expect(a.state).toBe("idle");
  });
  const done = storage.getItem(DONE);
  const first = Promise.withResolvers<boolean>();
  const second = Promise.withResolvers<boolean>();
  const read = vi
    .fn<() => Promise<boolean>>(() => second.promise)
    .mockImplementationOnce(() => first.promise);
  const b = gate({ locks, storage, reconcile: read });
  await vi.waitFor(() => {
    expect(read).toHaveBeenCalledTimes(1);
  });
  await expect(
    a.send(() => {
      storage.fail("set", true);
      return Promise.reject(new Error("応答なし"));
    }),
  ).rejects.toThrow("応答なし");
  const marker = storage.getItem(NAME);
  expect(marker).not.toBeNull();
  first.resolve(true);
  await vi.waitFor(() => {
    expect(read).toHaveBeenCalledTimes(2);
  });
  expect(storage.getItem(NAME)).toBe(marker);
  expect(storage.getItem(DONE)).toBe(done);
  const send = vi.fn<typeof ok>(ok);
  expect(await b.send(send)).toMatchObject({ sent: false });
  expect(send).not.toHaveBeenCalled();
  second.resolve(false);
});

test.each([String(Date.now() + 3_600_000), JSON.stringify({ id: "old", at: 1 })])(
  "旧い完了 %s は一覧を確かめてから版付きの世代に置き換える",
  async (legacy) => {
    const storage = memoryStorage();
    storage.setItem(DONE, legacy);
    const response = Promise.withResolvers<boolean>();
    const reconcile = vi.fn<() => Promise<boolean>>(() => response.promise);
    const subject = gate({ locks: fakeLocks(), storage, reconcile });
    await vi.waitFor(() => {
      expect(reconcile).toHaveBeenCalled();
    });
    const run = vi.fn<typeof ok>(ok);
    expect(await subject.send(run)).toMatchObject({ sent: false });
    expect(run).not.toHaveBeenCalled();
    expect(storage.getItem(DONE)).toBe(legacy);
    response.resolve(true);
    await vi.waitFor(() => {
      expect(subject.state).toBe("idle");
    });
    expect(storage.getItem(DONE)).toMatch(/"v":1,"id":"[0-9a-f-]{36}"/u);
    expect(await subject.send(run)).toEqual({ sent: true, value: 1 });
  },
);

test("照合中に旧版が同じ ID の完了と印を上書きすれば、生の保存値の変化で取り直す", async () => {
  const storage = memoryStorage();
  const legacy = { id: "old", at: 1 };
  storage.setItem(DONE, JSON.stringify(legacy));
  storage.setItem(NAME, JSON.stringify({ ...legacy, state: "unknown" }));
  const first = Promise.withResolvers<boolean>();
  const second = Promise.withResolvers<boolean>();
  const reconcile = vi
    .fn<() => Promise<boolean>>(() => second.promise)
    .mockImplementationOnce(() => first.promise);
  const subject = gate({ locks: fakeLocks(), storage, reconcile });
  await vi.waitFor(() => {
    expect(reconcile).toHaveBeenCalledTimes(1);
  });
  const updated = JSON.stringify({ ...legacy, at: 2 });
  const marker = JSON.stringify({ ...legacy, state: "sending" });
  storage.setItem(DONE, updated);
  storage.setItem(NAME, marker);
  first.resolve(true);
  await vi.waitFor(() => {
    expect(reconcile).toHaveBeenCalledTimes(2);
  });
  expect(storage.getItem(DONE)).toBe(updated);
  expect(storage.getItem(NAME)).toBe(marker);
  second.resolve(true);
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  expect(storage.getItem(NAME)).toBeNull();
  expect(storage.getItem(DONE)).toMatch(/"v":1,"id":"[0-9a-f-]{36}"/u);
});

test.each([NAME, DONE])("将来の版の %s は読み直しても保存を変えず、更新を求める", async (name) => {
  const storage = memoryStorage();
  const future = JSON.stringify({ id: "x", v: 2 });
  storage.setItem(name, future);
  const reconcile = vi.fn<() => Promise<boolean>>(() => Promise.resolve(true));
  const subject = gate({ locks: fakeLocks(), storage, reconcile });
  const run = vi.fn<typeof ok>(ok);
  expect(await subject.send(run)).toMatchObject({ sent: false });
  subject.recheck();
  await vi.waitFor(() => {
    expect(subject.state).toBe("unsupported");
  });
  expect(run).not.toHaveBeenCalled();
  expect(reconcile).not.toHaveBeenCalled();
  expect(storage.getItem(name)).toBe(future);
});

test("旧い印の移行中に対象が閉じられたら、発行せずに区間印を残す", async () => {
  const storage = memoryStorage();
  storage.setItem(NAME, "old");
  const locks = fakeLocks();
  const store = localSendGateStore(storage);
  const staged = Promise.withResolvers<void>();
  const write = Promise.withResolvers<void>();
  let target: string | undefined = KEY;
  gate({
    locks,
    storage,
    key: () => target,
    store: {
      ...store,
      async saveMarker(key, marker) {
        const written = await store.saveMarker(key, marker);
        staged.resolve();
        await write.promise;
        return written;
      },
    },
  });
  await staged.promise;
  target = undefined;
  write.resolve();
  await vi.waitFor(async () => {
    expect((await locks.query()).held).toEqual([]);
  });
  expect(storage.getItem(NAME)).toContain('"state":"unknown"');
  expect(storage.getItem(DONE)).toBeNull();
});

test("送る間は鍵と印を持つ。確定した結果で印を消し、次は一覧を照合してから送れる", async () => {
  const storage = memoryStorage();
  const reconcile = vi.fn<() => Promise<boolean>>(() => Promise.resolve(true));
  const subject = gate({ locks: fakeLocks(), storage, reconcile });
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  const seen: (string | null)[] = [];
  const outcome = await subject.send(() => {
    seen.push(storage.getItem(NAME));
    return ok();
  });
  expect(outcome).toEqual({ sent: true, value: 1 });
  expect(seen[0]).not.toBeNull();
  expect(storage.getItem(NAME)).toBeNull();
  // 送り終えた後は、その後に始めた一覧の読み直しを待ってから送れる。
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  expect(reconcile).toHaveBeenCalled();
  expect(await subject.send(ok)).toEqual({ sent: true, value: 1 });
});

test("F1d: 応答が分からない失敗（既定）では印を残し、一覧を照合するまで送らない", async () => {
  const storage = memoryStorage();
  const read = Promise.withResolvers<boolean>();
  const subject = gate({ locks: fakeLocks(), storage, reconcile: () => read.promise });
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  await expect(subject.send(() => Promise.reject(new Error("offline")))).rejects.toThrow("offline");
  expect(storage.getItem(NAME)).not.toBeNull();
  await vi.waitFor(() => {
    expect(subject.state).toBe("checking");
  });
  const run = vi.fn<() => Promise<number>>(ok);
  expect(await subject.send(run)).toMatchObject({ sent: false });
  expect(run).not.toHaveBeenCalled();
  read.resolve(true);
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  expect(storage.getItem(NAME)).toBeNull();
});

test("F1d: 成否が確定した失敗（definite）では印を消す。完了の後は照合してから送れる", async () => {
  const storage = memoryStorage();
  const subject = gate({ locks: fakeLocks(), storage, definite: () => true });
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  await expect(subject.send(() => Promise.reject(new Error("conflict")))).rejects.toThrow(
    "conflict",
  );
  expect(storage.getItem(NAME)).toBeNull();
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  expect(await subject.send(ok)).toEqual({ sent: true, value: 1 });
});

test("別の文書が同じ対象へ送っている間は送らず、終わったら一覧を読み直してから送れる", async () => {
  const locks = fakeLocks();
  const storage = memoryStorage();
  const reconcile = vi.fn<() => Promise<boolean>>(() => Promise.resolve(true));
  const release = locks.hold(NAME);
  storage.setItem(NAME, "1");
  const subject = gate({ locks, storage, reconcile });
  await vi.waitFor(() => {
    expect(subject.state).toBe("elsewhere");
  });
  const run = vi.fn<() => Promise<number>>(ok);
  expect(await subject.send(run)).toMatchObject({ sent: false });
  expect(run).not.toHaveBeenCalled();
  expect(subject.blocked).toBe(true);
  storage.removeItem(NAME);
  release();
  subject.recheck();
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  expect(reconcile).toHaveBeenCalled();
  expect(await subject.send(run)).toEqual({ sent: true, value: 1 });
});

test("F1b: 別の文書の送信が終わった後は、この文書が照合するまで send() 自身が送らない", async () => {
  const locks = fakeLocks();
  const storage = memoryStorage();
  const reconcileB = vi.fn<() => Promise<boolean>>(() => Promise.resolve(true));
  const a = gate({ locks, storage });
  const b = gate({ locks, storage, reconcile: reconcileB });
  await vi.waitFor(() => {
    expect(b.state).toBe("idle");
  });
  // A が送り終えた（印は消えた）。B の手元の一覧は、その送信の前のもの。
  expect(await a.send(ok)).toEqual({ sent: true, value: 1 });
  expect(storage.getItem(NAME)).toBeNull();
  const run = vi.fn<() => Promise<number>>(ok);
  expect(await b.send(run)).toMatchObject({ sent: false });
  expect(run).not.toHaveBeenCalled();
  await vi.waitFor(() => {
    expect(b.state).toBe("idle");
  });
  expect(reconcileB).toHaveBeenCalled();
  expect(await b.send(run)).toEqual({ sent: true, value: 1 });
});

test("前の送信の印だけが残っていたら（成否が分からない再入場）、一覧を照合するまで送らない", async () => {
  const storage = memoryStorage();
  storage.setItem(NAME, "1");
  const read = Promise.withResolvers<boolean>();
  const subject = gate({ locks: fakeLocks(), storage, reconcile: () => read.promise });
  await vi.waitFor(() => {
    expect(subject.state).toBe("checking");
  });
  const run = vi.fn<() => Promise<number>>(ok);
  expect(await subject.send(run)).toMatchObject({ sent: false });
  expect(run).not.toHaveBeenCalled();
  read.resolve(true);
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  expect(storage.getItem(NAME)).toBeNull();
  expect(await subject.send(run)).toEqual({ sent: true, value: 1 });
});

test("一覧を読めなければ unchecked のまま送らない。もう一度確かめて読めたら送れる", async () => {
  const storage = memoryStorage();
  storage.setItem(NAME, "1");
  let readable = false;
  const subject = gate({
    locks: fakeLocks(),
    storage,
    reconcile: () => Promise.resolve(readable),
  });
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

test("F1a: 印を読めないときは、印が無いとみなさず止める。読めるようになって確かめたら送れる", async () => {
  const storage = memoryStorage();
  storage.setItem(NAME, "1");
  storage.fail("get", true);
  const subject = gate({ locks: fakeLocks(), storage });
  await vi.waitFor(() => {
    expect(subject.state).toBe("unreadable");
  });
  expect(subject.blocked).toBe(true);
  const run = vi.fn<() => Promise<number>>(ok);
  expect(await subject.send(run)).toMatchObject({ sent: false });
  expect(run).not.toHaveBeenCalled();
  storage.fail("get", false);
  subject.recheck();
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  expect(await subject.send(run)).toEqual({ sent: true, value: 1 });
});

test("F1a: 印を書けないときは送らず、止めた理由を出す（unwritable）", async () => {
  const storage = memoryStorage();
  const subject = gate({ locks: fakeLocks(), storage });
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  storage.fail("set", true);
  const run = vi.fn<() => Promise<number>>(ok);
  expect(await subject.send(run)).toMatchObject({ sent: false });
  expect(run).not.toHaveBeenCalled();
  expect(subject.state).toBe("unwritable");
  expect(subject.blocked).toBe(true);
});

test("F1a: Web Lock・保存の無い環境では、直接送らずに明示して失敗する（unavailable）", async () => {
  const subject = gate({ locks: null, storage: null });
  await vi.waitFor(() => {
    expect(subject.state).toBe("unavailable");
  });
  const run = vi.fn<() => Promise<number>>(ok);
  expect(await subject.send(run)).toEqual({ sent: false, reason: "unavailable" });
  expect(run).not.toHaveBeenCalled();
});

test("F1c: 印を消せないときは、照合した同じ印を「確認済み」に更新して送れるようにする", async () => {
  const storage = memoryStorage();
  storage.setItem(NAME, "1");
  storage.fail("remove", true);
  const subject = gate({ locks: fakeLocks(), storage });
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  expect(await subject.send(ok)).toEqual({ sent: true, value: 1 });
});

test("F1c: 印を消すことも更新することもできなければ、送れるとは見せず止める（unwritable）", async () => {
  const storage = memoryStorage();
  storage.setItem(NAME, "1");
  storage.fail("remove", true);
  storage.fail("set", true);
  const subject = gate({ locks: fakeLocks(), storage });
  await vi.waitFor(() => {
    expect(subject.state).toBe("unwritable");
  });
  expect(subject.blocked).toBe(true);
  storage.fail("remove", false);
  storage.fail("set", false);
  subject.recheck();
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
});

test("F1c: 照合している間に別の送信が作った印は消さない", async () => {
  const storage = memoryStorage();
  storage.setItem(NAME, "1");
  const later = Promise.withResolvers<boolean>();
  const reconcile = vi
    .fn<() => Promise<boolean>>()
    .mockImplementationOnce(() => {
      // 照合の間に、別の文書の送信が応答の分からないまま終わり、新しい印を残した。
      storage.setItem(NAME, JSON.stringify({ id: "other", at: Date.now() + 1, state: "unknown" }));
      return Promise.resolve(true);
    })
    .mockImplementation(() => later.promise);
  const subject = gate({ locks: fakeLocks(), storage, reconcile });
  // 一回目の照合は、その前の印のためのもの。新しい印は消さず、もう一度照合する。
  await vi.waitFor(() => {
    expect(reconcile).toHaveBeenCalledTimes(2);
  });
  expect(subject.state).toBe("checking");
  expect(storage.getItem(NAME)).toContain("other");
});

test("F1b-2: 保存した完了の時刻が今の時計より未来でも、照合が始まり、成り立てば送れる", async () => {
  const storage = memoryStorage();
  storage.setItem(`rime-send-done:${KEY}`, String(Date.now() + 3_600_000));
  const reconcile = vi.fn<() => Promise<boolean>>(() => Promise.resolve(true));
  const subject = gate({ locks: fakeLocks(), storage, reconcile });
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  expect(reconcile).toHaveBeenCalled();
  expect(await subject.send(ok)).toEqual({ sent: true, value: 1 });
});

test("F1b-2: 未来の時刻の印が残っていても、照合が成り立てば片付けて送れる", async () => {
  const storage = memoryStorage();
  storage.setItem(NAME, JSON.stringify({ id: "x", at: Date.now() + 3_600_000, state: "unknown" }));
  storage.setItem(`rime-send-done:${KEY}`, String(Date.now() + 3_600_000));
  const subject = gate({ locks: fakeLocks(), storage });
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  expect(storage.getItem(NAME)).toBeNull();
});

test("F1c-2: 書き込みが戻れば、削除の失敗が続いていても「確かめる」で確認済みに書き換えて進める", async () => {
  const storage = memoryStorage();
  storage.setItem(NAME, "1");
  storage.fail("remove", true);
  storage.fail("set", true);
  const subject = gate({ locks: fakeLocks(), storage });
  await vi.waitFor(() => {
    expect(subject.state).toBe("unwritable");
  });
  // 書き込みだけが戻った（削除の失敗は続く）。
  storage.fail("set", false);
  subject.recheck();
  await vi.waitFor(() => {
    expect(subject.state).toBe("idle");
  });
  expect(storage.getItem(NAME)).toContain("confirmed");
  expect(await subject.send(ok)).toEqual({ sent: true, value: 1 });
});

test("直し 4: 同じミリ秒に記録された別の完了を、照合済みと見なさない（照合し直してから送る）", async () => {
  let tick = 10_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => tick);
  try {
    const storage = memoryStorage();
    const locks = fakeLocks();
    const seed = gate({ locks, storage });
    expect(await seed.send(ok)).toEqual({ sent: true, value: 1 });
    const ready = Promise.withResolvers<void>();
    const response = Promise.withResolvers<boolean>();
    let sendsSeen = 1;
    const snapshots: number[] = [];
    // A は、最初の完了を読んでから一覧の照合を始める（照合の結果は、始めた時点の送信の数）。
    const reader = gate({
      locks,
      storage,
      reconcile: () => {
        snapshots.push(sendsSeen);
        ready.resolve();
        return response.promise;
      },
    });
    await ready.promise;
    // A の照合の取得の後に、B（seed）が同じミリ秒の中でもう一度送り終える。
    expect(
      await seed.send(() => {
        sendsSeen += 1;
        return ok();
      }),
    ).toEqual({ sent: true, value: 1 });
    tick += 1;
    response.resolve(true);
    await vi.waitFor(() => {
      expect(reader.state).toBe("idle");
    });
    // A が送るのは、二回目の送信を含む一覧で照合した後だけ。
    const outcome = await reader.send(() => Promise.resolve(snapshots.at(-1)));
    expect(outcome).toEqual({ sent: true, value: sendsSeen });
  } finally {
    clock.mockRestore();
  }
});

test("直し 4: 照合の後に時計を戻しても、新しい完了は識別子で分かり、照合し直してから送る", async () => {
  let tick = 10_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => tick);
  try {
    const storage = memoryStorage();
    const locks = fakeLocks();
    const seed = gate({ locks, storage });
    expect(await seed.send(ok)).toEqual({ sent: true, value: 1 });
    const reconcile = vi.fn<() => Promise<boolean>>(() => Promise.resolve(true));
    const reader = gate({ locks, storage, reconcile });
    await vi.waitFor(() => {
      expect(reader.state).toBe("idle");
    });
    const before = reconcile.mock.calls.length;
    tick = 5_000;
    await vi.waitFor(() => {
      expect(seed.state).toBe("idle");
    });
    expect(await seed.send(ok)).toEqual({ sent: true, value: 1 });
    const run = vi.fn<() => Promise<number>>(ok);
    expect(await reader.send(run)).toMatchObject({ sent: false });
    expect(run).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(reader.state).toBe("idle");
    });
    expect(reconcile.mock.calls.length).toBeGreaterThan(before);
  } finally {
    clock.mockRestore();
  }
});
