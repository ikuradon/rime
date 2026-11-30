<script lang="ts">
  // 確かめの窓（docs/ui-sheets.md 2.2・2.5・4 章）。シートの上に一枚だけ重ねる。
  // 焦点は「戻る」側に置き、危ない側に初めから焦点を置かない。Esc は窓だけを閉じる（シートに戻る）。
  import { onMount, tick, untrack } from "svelte";
  import type { Confirming, SheetController } from "../sheet/controller.svelte.ts";
  import { lockScroll } from "../sheet/scroll-lock.ts";

  let { controller, confirming }: { controller: SheetController; confirming: Confirming } =
    $props();

  const id = $props.id();
  let dialog: HTMLDialogElement;
  let stayButton: HTMLButtonElement;
  let unmounting = false;
  let raising = false;
  const raisedAtMount = untrack(() => controller.raise);

  onMount(() => {
    // 子の onMount は親（シート）の showModal より先に走る。シートの上に重ねるため、次の機会に開く。
    void (async () => {
      await tick();
      if (unmounting) return;
      dialog.showModal();
      stayButton.focus();
    })();
    const unlock = lockScroll();
    return () => {
      unmounting = true;
      if (dialog.open) dialog.close();
      unlock();
    };
  });

  $effect(() => {
    // Esc で閉じられたシートを開き直したとき、この窓をシートの上に戻す。
    if (controller.raise === raisedAtMount) return;
    raising = true;
    if (dialog.open) dialog.close();
    dialog.showModal();
    raising = false;
    stayButton.focus();
  });

  function onCancel(event: Event): void {
    event.preventDefault();
    controller.stay();
  }

  function onClose(): void {
    if (unmounting || raising) return;
    controller.confirmClosed();
  }
</script>

<dialog
  bind:this={dialog}
  class="confirm-window"
  role="alertdialog"
  aria-labelledby={`${id}-title`}
  aria-describedby={`${id}-body`}
  oncancel={onCancel}
  onclose={onClose}
>
  <h2 id={`${id}-title`}>{confirming.guard.title}</h2>
  <p id={`${id}-body`}>{confirming.guard.body}</p>
  <div class="confirm-actions">
    <button
      type="button"
      class="secondary"
      bind:this={stayButton}
      onclick={() => {
        controller.stay();
      }}
    >
      {confirming.guard.stay}
    </button>
    <button
      type="button"
      class="danger"
      onclick={() => {
        controller.leave();
      }}
    >
      {confirming.guard.leave}
    </button>
  </div>
</dialog>

<style>
  dialog.confirm-window {
    width: min(26rem, 100vw - 2rem);
    max-height: calc(100dvh - 2rem);
    padding: 1.1rem 1.2rem 1rem;
    border: 1px solid var(--rule2);
    border-radius: var(--radius);
    color: var(--fg);
    background: var(--card2);
    overflow-y: auto;
  }

  dialog.confirm-window::backdrop {
    background: rgba(4, 8, 22, 0.5);
  }

  h2 {
    margin: 0 0 0.5rem;
    font-size: 1.05rem;
  }

  p {
    margin: 0 0 1rem;
  }

  .confirm-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.6rem;
    justify-content: flex-end;
  }

  .confirm-actions button {
    margin: 0;
  }

  @media (prefers-reduced-motion: no-preference) {
    dialog.confirm-window[open] {
      animation: confirm-fade 150ms ease-out;
    }
  }

  @keyframes confirm-fade {
    from {
      opacity: 0;
    }
  }
</style>
