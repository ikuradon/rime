<script lang="ts">
  // ホーム（/）のシートの試し（docs/ui-sheets.md 3.4・6.3、差し戻し 1 の F5）。`VITE_RIME_UI_HARNESS=1` の
  // ビルドだけで、ホームに入口を一つ足す。ガード中のシートを開いたまま、R1c の着地が止まらないことと、
  // 退けた `#approve&…` が Kit の `page.url` にも戻る・進むでも戻らないことを確かめる。
  import { page } from "$app/state";
  import Sheet from "../../lib/ui/components/Sheet.svelte";
  import { createSheetController, type SheetGuard } from "../../lib/ui/sheet/controller.svelte.ts";

  let running = $state(false);
  const guard = $derived<SheetGuard | null>(
    running
      ? {
          stage: "running",
          reason: "操作中は、下に引いても外を押しても閉じません。",
          closeLabel: "中止",
          title: "ホームの試しの操作を中止しますか？",
          body: "中止すると、この操作は続けられません。",
          stay: "操作を続ける",
          leave: "中止して閉じる",
          protectLeave: true,
          stop: () => {
            running = false;
          },
        }
      : null,
  );
  const sheets = createSheetController({ path: "/", kinds: { harness: {} }, guard: () => guard });
</script>

<section class="card">
  <p class="small muted">シートの試し（試験用のビルドだけ）</p>
  {#if sheets.pageNotice !== null}
    <p class="notice" role="status">{sheets.pageNotice}</p>
  {/if}
  <button type="button" class="secondary" onclick={() => void sheets.open("harness")}>
    ホームのガードのシート（試し）
  </button>
  <p class="small mono" data-testid="home-kit-url">
    {page.url.pathname}{page.url.search}{page.url.hash}
  </p>
</section>

{#if sheets.sheet?.kind === "harness"}
  <Sheet controller={sheets} title="ホームのガードのシート">
    <p>「始める」を押すと、閉じない状態（ガード）になります。</p>
    <button
      type="button"
      onclick={() => {
        running = true;
      }}
    >
      始める（ホーム）
    </button>
  </Sheet>
{/if}
