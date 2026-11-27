/// <reference lib="webworker" />
// QR の復号だけを行う静的 worker。映像・結果・URI は保存も記録もしない。
import jsQR from "jsqr";

export interface DecodeRequest {
  id: number;
  width: number;
  height: number;
  pixels: ArrayBuffer;
}

export interface DecodeReply {
  id: number;
  text: string | null;
}

export function decodeFrame({ id, width, height, pixels }: DecodeRequest): DecodeReply {
  const code = jsQR(new Uint8ClampedArray(pixels), width, height, {
    inversionAttempts: "dontInvert",
  });
  return { id, text: code === null ? null : code.data };
}

// 型だけの worker 環境（テストでは読み込まれない）でだけ受信口を作る。
if (typeof WorkerGlobalScope !== "undefined" && self instanceof WorkerGlobalScope) {
  self.addEventListener("message", (event: MessageEvent<DecodeRequest>) => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- worker のポートには targetOrigin がない
    self.postMessage(decodeFrame(event.data));
  });
}
