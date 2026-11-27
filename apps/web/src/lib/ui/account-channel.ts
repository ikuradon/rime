import { ACCOUNT_CHANNEL, parseAccountMessage, type AccountMessage } from "./confirm-contract.ts";

/**
 * SW → 画面の `rime-account` の知らせを受ける。契約外のものは無視する。戻り値で購読を解放する。
 * 登録・加入の画面が開いている間、`enrollment` の知らせで既存の状態の照会を走らせるのに使う。
 */
export function listenAccount(
  types: readonly AccountMessage["type"][],
  onMessage: (message: AccountMessage) => void,
  open: () => {
    addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
    close(): void;
  } = () => new BroadcastChannel(ACCOUNT_CHANNEL),
): () => void {
  const channel = open();
  channel.addEventListener("message", (event: MessageEvent<unknown>) => {
    const message = parseAccountMessage(event.data);
    if (message !== null && types.includes(message.type)) onMessage(message);
  });
  return () => {
    channel.close();
  };
}
