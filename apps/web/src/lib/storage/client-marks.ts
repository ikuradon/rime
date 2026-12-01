/**
 * 接続アプリの権限の操作の「結果不明の印」の保存先（docs/ui-s6-plan.md 2.3 の 2、UI-S6b）。Rime の本体のデータベース
 * （`schema.ts`）とは別の小さなデータベースに置く（本体のスキーマの版を変えない。SW は読まない）。中身は、アカウント・
 * クライアント鍵・operationId と、送った位置（seq と hash）と観測した応答だけで、秘密は入れない。形の照合と意味は
 * 呼び出し側（`lib/ui/client-once.ts`）が持つ。
 */
const DB_NAME = "rime-client-marks";
const STORE = "marks";

function request<T>(run: () => IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const req = run();
    req.addEventListener("success", () => {
      resolve(req.result);
    });
    req.addEventListener("error", () => {
      reject(req.error ?? new Error("indexeddb"));
    });
  });
}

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

async function withStore<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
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
      tx.addEventListener("error", () => {
        reject(tx.error ?? new Error("indexeddb error"));
      });
    });
    const result = await request(() => run(tx.objectStore(STORE)));
    // 書き込みは、トランザクションの完了まで待つ（H を書き終えてから送る。2.3 の 2）。
    await done;
    return result;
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
  all: (): Promise<unknown[]> => withStore<unknown[]>("readonly", (store) => store.getAll()),
  put: async (row: ClientMarkRow): Promise<void> => {
    await withStore("readwrite", (store) => store.put(row));
  },
  remove: async (key: string): Promise<void> => {
    await withStore("readwrite", (store) => store.delete(key));
  },
};
