import type { AccountWasm, DeviceKey } from "../account/index.ts";
import { webOrigin } from "../account/recovery-runtime.ts";
import { ApiClient } from "../api/index.ts";
import type { SignerWasm } from "../signer/index.ts";
import { Connection } from "../storage/index.ts";
import type { SyncWasm } from "../sync/index.ts";

/** wasm-pack が作る rime-wasm の、画面が使う部分。 */
export type AppWasm = AccountWasm & SyncWasm & SignerWasm;

export const jobProtocol: 1 | 2 = import.meta.env["VITE_RIME_JOB_PROTOCOL"] === "2" ? 2 : 1;

export interface Runtime {
  wasm: AppWasm;
  db: Connection;
  /** この WebApp のオリジン。API も同じオリジンから配る（専用オリジン、設計書 1 章）。 */
  origin: string;
  /** 開発用: 署名するオリジンと実際の送信先が違うとき（http の localhost から https の公開オリジンへ）。 */
  requestOrigin?: string;
  /** 試験用: API の送信先を差し替える。画面では使わない。 */
  transport?: typeof fetch;
  protocol?: 1 | 2;
  /** 試験用: 端末の追加の排他ロックの管理者を差し替える。画面では navigator.locks を使う。 */
  locks?: Pick<LockManager, "request">;
  /** 試験用: 端末の追加の片付けと、送信中の開始の待ちの上限を縮める。 */
  pairingTiming?: { cleanupLimitMs?: number; inflightWaitMs?: number };
}

/** 端末鍵で署名する API クライアント。本番では署名するオリジンと送信先は同じ。 */
export function apiFor(rt: Runtime, key?: DeviceKey): ApiClient {
  return new ApiClient(
    rt.origin,
    key,
    rt.transport,
    rt.requestOrigin ?? rt.origin,
    rt.protocol ?? jobProtocol,
  );
}

const bindings = import.meta.glob("../../../../../crates/rime-wasm/pkg/rime_wasm.js");
let loading: Promise<AppWasm> | undefined;

export function loadWasm(): Promise<AppWasm> {
  loading ??= initialize().catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}

async function initialize(): Promise<AppWasm> {
  const load = Object.values(bindings)[0];
  if (!load) throw new Error("missing_wasm");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- wasm-pack generated exports
  const wasm = (await load()) as AppWasm & { default(): Promise<unknown> };
  await wasm.default();
  return wasm;
}

let shared: Runtime | undefined;

/** 画面ごとに一つだけ開く。IndexedDB の接続は閉じずに使い回す。 */
export async function runtime(onBlocked?: () => void): Promise<Runtime> {
  const wasm = await loadWasm();
  const here = globalThis.location.origin;
  // 開発サーバー（http://localhost）だけは、ビルド時に決めた公開オリジンで署名し、here に送る。
  const dev = here.startsWith("http:") && here !== webOrigin;
  shared ??= {
    wasm,
    db: new Connection(onBlocked === undefined ? {} : { onBlocked }),
    origin: dev ? webOrigin : here,
    ...(dev ? { requestOrigin: here } : {}),
  };
  return shared;
}
