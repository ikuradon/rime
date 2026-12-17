// 試験用: `$app/state` の `page` の代わり。`url` を書き換えると、画面の `$derived` が読み直す（ページの移動の代わり）。
export const page = $state({
  url: new URL("https://rime.example/register"),
  route: { id: "/register" },
});
