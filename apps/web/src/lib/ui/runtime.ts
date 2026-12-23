import { jobProtocol } from "../api/protocol.ts";
import type { AccountWasm, DeviceKey } from "../account/index.ts";
import { webOrigin } from "../account/recovery-runtime.ts";
import { ApiClient, apiEndpoint } from "../api/index.ts";
import type { SignerWasm } from "../signer/index.ts";
import { Connection } from "../storage/index.ts";
import type { SyncWasm } from "../sync/index.ts";

/** wasm-pack が作る rime-wasm の、画面が使う部分。 */
export type AppWasm = AccountWasm & SyncWasm & SignerWasm;

export { jobProtocol };

export interface Runtime {
  wasm: AppWasm;
  db: Connection;
  /** API の origin。署名と保存の見出しに使う。ページの origin とは限らない（設計書 1 章）。 */
  origin: string;
  /** 開発用: 署名するオリジンと実際の送信先が違うとき（http の localhost から https の公開オリジンへ）。 */
  requestOrigin?: string;
  /** 試験用: API の送信先を差し替える。画面では使わない。 */
  transport?: typeof fetch;
  protocol?: 1 | 2;
}

/** 端末鍵で署名する API クライアント。本番では署名する origin と送信先は同じ。 */
export function apiFor(rt: Runtime, key?: DeviceKey): ApiClient {
  return new ApiClient(
    rt.origin,
    rt.protocol ?? jobProtocol,
    key,
    rt.transport,
    rt.requestOrigin ?? rt.origin,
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
  shared ??= {
    wasm,
    db: new Connection(onBlocked === undefined ? {} : { onBlocked }),
    ...apiEndpoint(globalThis.location.origin, webOrigin),
  };
  return shared;
}
