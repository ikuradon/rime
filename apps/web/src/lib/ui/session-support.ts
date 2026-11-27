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
export function losingSessionReply(server: DeviceServer, sent: string[]): typeof fetch {
  let lost = false;
  return async (input, options) => {
    const response = await server.forward(input, options);
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/v1/sessions") && options?.method === "POST") {
      sent.push(
        new TextDecoder().decode(
          options.body instanceof Uint8Array ? options.body : new Uint8Array(),
        ),
      );
      if (!lost) {
        lost = true;
        await response.body?.cancel();
        throw new Error("reply lost after commit");
      }
    }
    return response;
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
