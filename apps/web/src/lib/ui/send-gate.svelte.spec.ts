/* oxlint-disable eslint/max-lines -- 共有の部品の約束ごとに、再現の試験を一つの表に置く */
// 同じ対象への送信をブラウザの中で一回にする部品（send-gate.svelte.ts。PR #130 のレビュー t279 の F1 と、再レビュー
// t279-2 の F1a〜F1d）。Web Lock と保存を差し替え、二つの部品を同じブラウザの二つの文書として動かす。
import { flushSync } from "svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { createSendGate, type SendGate, type SendGateOptions } from "./send-gate.svelte.ts";
import { fakeLocks, memoryStorage } from "./send-gate-test-support.ts";

const KEY = "device:acct:target";
const NAME = `rime-send:${KEY}`;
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
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
    // A の照合の取得の後に、B（seed）が同じミリ秒の中でもう一度送り終える。
    await seed.send(() => {
      sendsSeen += 1;
      return ok();
    });
    tick += 1;
    await ready.promise;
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
