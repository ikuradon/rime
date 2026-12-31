import { expect, test } from "vite-plus/test";
/* oxlint-disable import/default -- ?raw は Vite の取り込み（型は app.d.ts） */
import renderSource from "./render.ts?raw";
import inviteQrSource from "../ui/components/InviteQr.svelte?raw";
import joinSource from "../../routes/join/+page.svelte?raw";
import viteConfig from "../../../vite.config.ts?raw";
/* oxlint-enable import/default */

const forbidden =
  /innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment|DOMParser|document\.write|\{@html|createSvgTag|createImgTag|createDataURL|createTableTag|renderTo2dContext|eval\(|new Function/u;

test("the QR is built from DOM elements: no HTML strings, no library string/URL output", () => {
  for (const source of [renderSource, inviteQrSource, joinSource]) {
    expect(source).not.toMatch(forbidden);
  }
  expect(renderSource).toContain("createElementNS");
});

test("the QR code never reaches storage, the network, the URL or the log", () => {
  for (const source of [renderSource, inviteQrSource]) {
    expect(source).not.toMatch(
      /localStorage|sessionStorage|indexedDB|fetch\(|sendBeacon|XMLHttpRequest|WebSocket|console\.|history\.|location|postMessage|toDataURL|toBlob|createObjectURL/u,
    );
  }
});

const CSP = `const directives: Directives = {
  "default-src": ["none"],
  "script-src": ["self", "wasm-unsafe-eval", guardHash],
  "style-src": ["self"],
  // API は同じオリジンか、ビルドで分けた API の origin。Relay への接続はサーバが行い、アプリは行わない。
  "connect-src": connectSrc(observability, apiSource),
  "img-src": ["self", "data:"],
  "manifest-src": ["self"],
  "worker-src": ["self"],
  "base-uri": ["none"],
  "form-action": ["none"],
};`;

test("the production CSP in vite.config.ts is unchanged by the QR", () => {
  // I5（17ca38f）時点の原文。QR は SVG を DOM に挿すだけで、CSP には何も足さない。変えるときは設計と合わせて更新する。
  // guardHash は app.html の見張り（t578）だけのハッシュ。ビルドした HTML の値は e2e/start-guard.spec.ts が確かめる。
  // connect-src は、観測と API の origin のビルド設定で決まる。既定（どちらもなし）が ['self'] のままであることは
  // observability/build-config.spec.ts と check-observability-bundle.mjs が確かめる。
  expect(viteConfig).toContain(CSP);
});
