// Sentry の SDK を使うのはこのファイルだけ。有効なビルドで、実行時の設定が有効のときだけ
// 動的 import される（無効のビルドではこのファイルもバンドルに入らない）。
//
// SDK の既定の自動収集はすべて使わない: グローバルなハンドラ・パンくずの自動収集（fetch・console・DOM・
// URL の履歴）・セッションのリプレイ・性能の計測・ユーザーの IP・クライアントレポート・リクエストの文脈。
// グローバルな Hub も使わず、独立した client と scope にだけ送る。送るものは Observer が許可リストに
// 通した記録だけで、さらに beforeSend が許可リストから組み立て直す。
import {
  BrowserClient,
  Scope,
  defaultStackParser,
  makeFetchTransport,
  type BrowserOptions,
  type Event,
} from "@sentry/browser";
import type { ObsRecord } from "./validate.ts";
import { guardTransport } from "./guard.ts";
import { MAX_FRAMES, cleanFrames, scrubEvent, type KnownFiles } from "./scrub.ts";
import type { Sink } from "./sink.ts";

export interface SentrySinkOptions {
  readonly dsn: string;
  readonly environment: string;
  /** 試験で送信口を差し替える。本番は fetch。 */
  readonly transport?: BrowserOptions["transport"];
  /** スタックのファイル名として送ってよい、自アプリのファイル名（信頼できる出所のもの）。 */
  readonly files: KnownFiles;
  /** 試験用: 送信口の検査で捨てた理由（本文は渡さない）。 */
  readonly onReject?: (reason: string) => void;
}

export interface SentrySink extends Sink {
  /** 試験専用: 許可リストを通さずに SDK へ直接イベントを渡す経路（beforeSend の検証）。 */
  readonly scope: Scope;
}

function frames(stack: string | undefined, files: KnownFiles): ReturnType<typeof cleanFrames> {
  if (stack === undefined) return [];
  try {
    return cleanFrames(defaultStackParser(stack.slice(0, 8192)).slice(-MAX_FRAMES), files);
  } catch {
    return [];
  }
}

function eventOf(record: ObsRecord, files: KnownFiles): Event {
  const event: Event = {
    message: record.name,
    level: record.level,
    tags: { ...record.tags },
    fingerprint: [record.name, record.tags["error_type"] ?? "", record.tags["where"] ?? ""],
  };
  if (Object.keys(record.numbers).length > 0) event.contexts = { rime: { ...record.numbers } };
  if (record.error !== undefined) {
    event.exception = {
      values: [
        {
          type: record.tags["error_type"] ?? "other",
          value: record.error.where,
          mechanism: { type: "generic", handled: true },
          stacktrace: { frames: frames(record.error.stack, files) },
        },
      ],
    };
  }
  return event;
}

export function createSentrySink(options: SentrySinkOptions): SentrySink {
  const client = new BrowserClient({
    dsn: options.dsn,
    environment: options.environment,
    transport: guardTransport(
      options.transport ?? makeFetchTransport,
      options.files,
      options.onReject,
    ),
    transportOptions: {
      fetchOptions: { credentials: "omit", referrerPolicy: "no-referrer", redirect: "error" },
    },
    stackParser: defaultStackParser,
    integrations: [],
    // v11 の既定は「集められるものは集める」。すべて切る（ユーザー情報・Cookie・ヘッダ・本文・クエリ・
    // スタックの変数・ソースの前後の行）。
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
      frameContextLines: 0,
    },
    sendClientReports: false,
    maxBreadcrumbs: 0,
    beforeBreadcrumb: () => null,
    beforeSend: (event) => scrubEvent(event, options.files),
    // 性能の計測（トランザクション・スパン）は使わない（tracesSampleRate を置かず、スパンも作らない）。
    traceLifecycle: "static",
    attachStacktrace: false,
  });
  const scope = new Scope();
  scope.setClient(client);
  client.init();
  return {
    scope,
    capture: (record) => {
      scope.captureEvent(eventOf(record, options.files));
    },
    flush: (timeoutMs) => Promise.resolve(client.flush(timeoutMs)),
  };
}
