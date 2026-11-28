<script lang="ts">
  import { resolve } from "$app/paths";
  import { app } from "../../lib/ui/app.svelte.ts";
</script>

<svelte:head>
  <title>履歴 | Rime</title>
</svelte:head>

<main>
  <h1>履歴</h1>
  {#if app.phase !== "ready"}
    <p class="notice">登録済みの端末でだけ使えます。</p>
  {:else}
    <p class="lead">署名の記録（自動・確認して許可・拒否）を、ここに出す予定です。</p>
    <section class="card">
      <h2>まだ表示できません</h2>
      <p class="muted">
        履歴の画面は準備中です。いまは、確認が必要な要求は通知から開く確認ページで判断できます。つないだアプリの状態は「アプリ」で見られます。
      </p>
      <div class="actions">
        <a class="button secondary" href={resolve("/clients")}>アプリを見る</a>
      </div>
    </section>
  {/if}
</main>
