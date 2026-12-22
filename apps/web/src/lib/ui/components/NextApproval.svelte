<script module lang="ts">
  /** The request a result page opened. Its form holds the decision buttons for a moment. */
  let opened: string | undefined;
  export const NEXT_OPEN_MS = 3000;

  /** True once for the form of a request that was opened from a result page. */
  export function takeOpened(job: string): boolean {
    if (opened !== job) return false;
    opened = undefined;
    return true;
  }
</script>

<script lang="ts">
  // 結果の画面から、次に待っている依頼へ進む。結果の画面には判断のボタンが無いので、少し見せてから自分で開く。
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { untrack } from "svelte";
  import { listenForSharedChanges, nextApproval } from "../shared-navigation.ts";
  import { parseConfirmQuery } from "../confirm-contract.ts";
  import type { Account } from "../account-flow.ts";

  let { account, job }: { account: Account; job: string } = $props();
  // 一度出したら差し替えない（指の下で別の依頼に変えない）。
  let next = $state<string>();

  function move(url: string): void {
    const { search, searchParams } = new URL(url, location.origin);
    opened = parseConfirmQuery(searchParams)?.jobId;
    // eslint-disable-next-line svelte/no-navigation-without-resolve -- resolve() したパスに、確認した検索語を足している
    void goto(`${resolve("/confirm")}${search}`, { replaceState: true });
  }

  $effect(() => {
    const signal = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    async function look(): Promise<void> {
      clearTimeout(timer);
      if (running || signal.signal.aborted || next !== undefined) return;
      running = true;
      try {
        if (document.visibilityState === "visible") {
          const found = await nextApproval(account, job);
          if (!signal.signal.aborted) next = found;
        }
      } catch {
        // 次の周期でやり直す。
      } finally {
        running = false;
        if (!signal.signal.aborted) timer = setTimeout(() => void look(), 2000);
      }
    }
    const stopChanges = listenForSharedChanges(account, () => void look());
    untrack(() => void look());
    return () => {
      signal.abort();
      clearTimeout(timer);
      stopChanges();
    };
  });

  $effect(() => {
    const url = next;
    if (url === undefined) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") move(url);
    }, NEXT_OPEN_MS);
    return () => clearInterval(timer);
  });
</script>

{#if next !== undefined}
  {@const url = next}
  <p><button type="button" onclick={() => move(url)}>次の依頼を確認する</button></p>
{/if}
