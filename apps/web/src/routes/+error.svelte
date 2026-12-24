<script lang="ts">
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { app } from "../lib/ui/app.svelte.ts";
  import { reloadsUsedUp, reopenWhenBack, rimeAnswers } from "../lib/ui/page-reopen.ts";
  import { landingInProgress, workOnPage } from "../lib/ui/sheet/auto-navigation.svelte.ts";
  import { leaveFromPage } from "../lib/ui/sheet/leave-guard.ts";

  // SvelteKit は、起動のときにこの画面も読み込む。だから、ほかの画面のファイルが届かないときにも出せる。
  const unloaded = $derived(page.error?.unloaded === true);
  // キットの待ちはこの文書のメモリにだけあるので、読み込み直すと失う（t548 と同じ）。
  const makingKit = $derived(app.kitWait !== undefined);
  let checking = $state(false);
  let status = $state("");

  const text = $derived.by(() => {
    if (page.status === 404)
      return { title: "ページが見つかりません", body: "アドレスを確かめてください。" };
    if (makingKit)
      return {
        title: unloaded ? "Rime につながりません" : "画面を表示できません",
        body: "復旧キットを作っている途中なので、読み込み直しません。先に「端末」の画面で、キットを終えてください。",
      };
    if (!unloaded)
      return {
        title: "画面を表示できません",
        body: "Rime の中で問題が起きました。もう一度読み込んでも続くときは、Rime を終了して開き直してください。",
      };
    if (reloadsUsedUp())
      return {
        title: "この画面を読み込めません",
        body: "画面のファイルが届きませんでした。Rime につながったら、「もう一度読み込む」を押してください。",
      };
    return {
      title: "Rime につながりません",
      body: "この端末の通信か、サーバーのどちらかに問題があります。つながると、この画面を自動で読み込み直します。",
    };
  });

  const reload = (): void => {
    leaveFromPage(() => {
      location.reload();
    });
  };

  // 開けなかった画面へもう一度移ったとき（`page.url`）も、すぐに確かめる。
  $effect(() => {
    void page.url.href;
    status = "";
    if (!unloaded) return;
    return reopenWhenBack(
      () => landingInProgress() || workOnPage() || app.kitWait !== undefined,
      reload,
      (answers) => {
        if (!checking) status = answers ? "Rime につながりました。" : "Rime につながりません。";
      },
    );
  });

  /** つながらないまま読み込み直すと、Rime の画面ごと失う。先に確かめる。 */
  async function retry(): Promise<void> {
    checking = true;
    status = "確かめています…";
    const answers = await rimeAnswers();
    checking = false;
    if (answers) reload();
    else status = "まだつながりません。";
  }
</script>

<svelte:head>
  <title>{text.title} | Rime</title>
</svelte:head>

<main>
  <h1>{text.title}</h1>
  <p role="alert">{text.body}</p>
  <div class="actions">
    {#if page.status !== 404}
      {#if makingKit}
        <a class="button" href={resolve("/devices")}>「端末」を開く</a>
      {:else}
        <button type="button" onclick={() => void retry()} disabled={checking}>
          もう一度読み込む
        </button>
      {/if}
    {/if}
    {#if page.url.pathname !== "/"}
      <a class="button secondary" href={resolve("/")}>ホームへ</a>
    {/if}
  </div>
  <!-- ボタンの下に置く: 文が出ても、ボタンを動かさない。 -->
  <p class="muted small" role="status">{status}</p>
</main>
