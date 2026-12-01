/**
 * 接続アプリの権限の操作の「結果不明の印」の保存先（docs/ui-s6-plan.md 2.3 の 2、UI-S6b）。Rime の本体のデータベース
 * （`schema.ts`）とは別の小さなデータベースに置く（本体のスキーマの版を変えない。SW は読まない）。中身は、アカウント・
 * クライアント鍵・operationId と、送った位置（seq と hash）と観測した応答だけで、秘密は入れない。形の照合と意味は
 * 呼び出し側（`lib/ui/client-once.ts`）が持つ。
 */
const DB_NAME = "rime-client-marks";
const STORE = "marks";

function openMarks(): Promise<IDBDatabase> {
  const factory = globalThis.indexedDB as IDBFactory | undefined;
  if (factory === undefined) return Promise.reject(new Error("indexeddb unavailable"));
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open(DB_NAME, 1);
    req.addEventListener("upgradeneeded", () => {
      req.result.createObjectStore(STORE, { keyPath: "key" });
    });
    req.addEventListener("success", () => {
      resolve(req.result);
    });
    req.addEventListener("error", () => {
      reject(req.error ?? new Error("indexeddb"));
    });
    req.addEventListener("blocked", () => {
      reject(new Error("indexeddb blocked"));
    });
  });
}

/**
 * 一つのトランザクションの一つの要求（試験と、この部品の中だけで使う）。要求とトランザクションの両方に、最初から
 * 拒否の受け手を付けてから待つ（要求のエラーがトランザクションの中断にも伝わるとき、拒否は呼び出し側へ一つだけ届き、
 * 未処理の拒否を残さない。t319 の F3）。成功は、トランザクションの完了の後にだけ返す（H を書き終えてから送る。2.3 の 2）。
 */
export function withMarkStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return markTransaction(mode, (store) => {
    const req = run(store);
    return new Promise<T>((resolve, reject) => {
      req.addEventListener("success", () => {
        resolve(req.result);
      });
      req.addEventListener("error", () => {
        reject(req.error ?? new Error("indexeddb"));
      });
    });
  });
}

async function markTransaction<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => T | Promise<T>,
): Promise<T> {
  const db = await openMarks();
  try {
    const tx = db.transaction(STORE, mode);
    const done = new Promise<void>((resolve, reject) => {
      tx.addEventListener("complete", () => {
        resolve();
      });
      tx.addEventListener("abort", () => {
        reject(tx.error ?? new Error("indexeddb abort"));
      });
    });
    const result = new Promise<T>((resolve, reject) => {
      try {
        resolve(run(tx.objectStore(STORE)));
      } catch (error) {
        tx.abort();
        reject(error instanceof Error ? error : new Error("indexeddb transaction"));
      }
    });
    // どちらの拒否も、ここで受ける（先に拒否したほうを返す。もう一方の拒否も未処理にならない）。
    const [value] = await Promise.all([result, done]);
    return value;
  } finally {
    db.close();
  }
}

/** 印の行（鍵 `key` を持つ。形は呼び出し側が照らす）。 */
export interface ClientMarkRow {
  key: string;
}

export const clientMarkStore = {
  /** すべての行（形を照らしていない）。 */
  all: (): Promise<unknown[]> => withMarkStore<unknown[]>("readonly", (store) => store.getAll()),
  put: async (row: ClientMarkRow): Promise<void> => {
    await withMarkStore("readwrite", (store) => store.put(row));
  },
  remove: async (key: string): Promise<void> => {
    await withMarkStore("readwrite", (store) => store.delete(key));
  },
  /** 世代・区間印の更新と、照合済みの試みの片付けを同時に確定する。 */
  commit: (
    row: ClientMarkRow,
    remove: readonly string[] = [],
    save: readonly ClientMarkRow[] = [],
  ): Promise<void> =>
    markTransaction("readwrite", (store) => {
      store.put(row);
      for (const entry of save) store.put(entry);
      for (const key of remove) store.delete(key);
    }),
};
