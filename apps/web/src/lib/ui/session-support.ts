import type { Account } from "./account-flow.ts";
import type { PermissionLog } from "../sync/index.ts";
import { revokeDevice } from "../account/index.ts";
import type { DeviceServer } from "../account/integration-support.ts";
import type { boot } from "./account-flow.ts";
import { listClients, restrictClient, type ClientSettings } from "./clients.ts";
import { addSecondBrowser, connectClient, registerOwner, required } from "./flow-support.ts";

/** 接続済みのクライアントを作り、block した状態にして、表示時の世代とともに返す。 */
export async function blockedClient(server: DeviceServer, invite: number) {
  const owner = await registerOwner(server, invite);
  const second = await addSecondBrowser(server, owner);
  const client = second.key.publicKey;
  const settings = settingsOf(owner);
  await connectClient(owner, client);
  await restrictClient(settings, client, "block", 0);
  const row = required(
    (await listClients(settings)).find((entry) => entry.client === client),
    "the blocked client",
  );
  return { owner, settings, client, generation: row.session?.generation ?? -1 };
}

/** boot の結果が「登録の途中」であることを確かめて、再開に要るものを返す。 */
export function resumable(state: Awaited<ReturnType<typeof boot>>) {
  if (state.kind !== "registering") throw new Error(`expected registering, got ${state.kind}`);
  return { key: state.key, saved: state.saved };
}

export function generationOf(
  rows: Awaited<ReturnType<typeof listClients>>,
  client: string,
): number {
  return (
    required(
      rows.find((row) => row.client === client),
      "the client row",
    ).session?.generation ?? -1
  );
}

/** StartSessionRequest の応答だけ、一度失う（サーバには届いている）通信。送った本文を集める。 */
export function losingSessionReply(
  server: DeviceServer,
  sent: string[],
  firstReply: "lose" | "garble" = "lose",
): typeof fetch {
  return async (input, options) => {
    const response = await server.forward(input, options);
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.endsWith("/v1/sessions") || options?.method !== "POST") return response;
    sent.push(
      new TextDecoder().decode(
        options.body instanceof Uint8Array ? options.body : new Uint8Array(),
      ),
    );
    const action = sent.length === 1 ? firstReply : "pass";
    if (action === "lose") {
      await response.body?.cancel();
      throw new Error("reply lost after commit");
    }
    // 2xx のまま本文だけ壊れる（サーバは適用済み）。
    return action === "garble" ? new Response("not json", { status: 200 }) : response;
  };
}

/** `GET /v1/sessions` の応答を順に変える通信（early: 行がまだない一覧、lost: 届かない）。残りはそのまま通す。 */
export function sessionListReplies(
  server: DeviceServer,
  replies: ("early" | "lost")[],
): typeof fetch {
  return (input, options) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const listed = url.endsWith("/v1/sessions") && (options?.method ?? "GET") === "GET";
    const reply = listed ? replies.shift() : undefined;
    if (reply === "lost") return Promise.reject(new TypeError("no connection"));
    if (reply === "early") return Promise.resolve(Response.json({ sessions: [] }));
    return server.forward(input, options);
  };
}

export async function revoke(owner: Account, device: string): Promise<string> {
  return (await revokeDevice(owner.api, device)).state;
}

/** confirm_session の追記だけが（head が進んでいる、と）失敗し続けるログ。 */
export function logFailingConfirm(log: PermissionLog): PermissionLog {
  return {
    ...log,
    catchUp: log.catchUp.bind(log),
    appendDecision: (after, decision) =>
      decision.kind === "confirm_session"
        ? Promise.resolve({ result: "behind", head: 0 })
        : log.appendDecision(after, decision),
  };
}

export function settingsOf(account: Account): ClientSettings {
  return {
    api: account.api,
    log: account.log,
    accountId: account.accountId,
    signerKey: account.identity.signer.groupKey,
  };
}

/** 登録だけ済ませた端末で、端末ではない（任意の鍵の）クライアントを接続済みにして block する。 */
export async function blockedKeys(server: DeviceServer, invite: number, count: number) {
  const owner = await registerOwner(server, invite);
  // 任意の 32 バイトは曲線上の点とは限らないので、本物の鍵の公開鍵を使う。
  const keys = Array.from({ length: count }, () => {
    const key = owner.rt.wasm.DeviceKey.generate();
    const publicKey = key.publicKey;
    key.free();
    return publicKey;
  });
  const settings = settingsOf(owner);
  /* oxlint-disable eslint/no-await-in-loop */
  for (const key of keys) await connectClient(owner, key);
  for (const key of keys) await restrictClient(settings, key, "block", 0);
  /* oxlint-enable eslint/no-await-in-loop */
  const rows = await listClients(settings);
  const entries = keys.map((key) => ({ key, generation: generationOf(rows, key) }));
  const [first, second] = entries.map((entry) => required(entry, "an entry"));
  return { owner, settings, first: required(first, "first"), second: required(second, "second") };
}

/** confirm_session だけ、実際に追記してから結果を返さない（確定のログは書けたが、応答を受け取れなかった）。 */
export function logLosingConfirmResult(log: PermissionLog): PermissionLog {
  return {
    ...log,
    catchUp: log.catchUp.bind(log),
    appendDecision: async (after, decision) => {
      const reply = await log.appendDecision(after, decision);
      return decision.kind === "confirm_session" ? { result: "behind", head: 0 } : reply;
    },
  };
}

/** GET /v1/server の server_time だけ進めた通信（時計のずれの再現）。 */
export function skewedClock(server: DeviceServer, seconds: number): typeof fetch {
  return async (input, options) => {
    const response = await server.forward(input, options);
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.endsWith("/v1/server")) return response;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- GET /v1/server の本文
    const info = (await response.json()) as { server_time: number };
    return Response.json({ ...info, server_time: info.server_time + seconds });
  };
}

export function readyAccount(state: Awaited<ReturnType<typeof boot>>): Account {
  if (state.kind !== "ready") throw new Error(`expected ready, got ${state.kind}`);
  return state.account;
}

/** 試験で、いま取り直した一覧の行として承認に渡す世代と期限の基準（R3 の B: 一覧の署名の時刻 − 60 秒）。 */
export function shownAt(settings: ClientSettings, generation: number) {
  return { generation, basis: settings.api.now() - 60 };
}

/**
 * 試験の、承認の写しの Web Lock を取らない読み手（同じブラウザで並ぶ別のタブは、ロックで待つので割り込めない。
 * 割り込みの経路そのものを試すときだけ、別のロックの範囲の読み手として使う）。
 */
export function lockFree(settings: ClientSettings): ClientSettings {
  return { ...settings, locks: { request: withoutLock } };
}

function withoutLock(_name: string, ...rest: unknown[]) {
  const work = rest.at(-1);
  if (typeof work !== "function") throw new TypeError("lock callback");
  // oxlint-disable-next-line typescript/no-unsafe-return, typescript/no-unsafe-call -- the lock callback
  return Promise.resolve(work(null));
}
