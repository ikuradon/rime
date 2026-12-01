/**
 * 試験だけ: 接続の状態（`ConnectFlow`）が読む `app` の、反応する差し替え（アカウントの入れ替えを `$effect` に
 * 届ける）。`vi.mock("./app.svelte.ts", …)` の中で読み込む。
 */
export class TestApp {
  phase = $state<"ready" | "revoked">("ready");
  account = $state.raw<unknown>();
}

export const testApp = new TestApp();
