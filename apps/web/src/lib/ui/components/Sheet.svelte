<script lang="ts">
  // oxlint-disable import/max-dependencies -- シートの枠。帯・窓・鍵盤の部品の import がある
  // シート（docs/ui-sheets.md 2 章）。狭い画面はボトムシート、幅 40rem 以上かつ高さ 30rem 以上は中央の窓。
  // 形は CSS のメディア問い合わせだけで決める（同じ DOM、同じ焦点の動き）。開閉と履歴は SheetController が持つ。
  import { onMount, type Snippet } from "svelte";
  import { resolve } from "$app/paths";
  import type { SheetController } from "../sheet/controller.svelte.ts";
  import { approvals } from "../sheet/auto-navigation.svelte.ts";
  import { READ_STALLED_NOTICE } from "../storage-stall.ts";
  import {
    approvalPageDiagnostics,
    pageDocument,
    reportApprovalSurface,
  } from "../approval-diagnostics.ts";
  import { confirmationJob, landingRoute } from "../confirmation-diagnostics.ts";
  import { followKeyboard } from "../sheet/keyboard.ts";
  import { lockScroll } from "../sheet/scroll-lock.ts";
  import ConfirmWindow from "./ConfirmWindow.svelte";
  import Icon from "./Icon.svelte";

  let {
    controller,
    title,
    children,
    footer,
    full = false,
  }: {
    controller: SheetController;
    title: string;
    children: Snippet;
    footer?: Snippet;
    /** 全高のシート（端末の追加など）。 */
    full?: boolean;
  } = $props();

  const id = $props.id();
  let dialog: HTMLDialogElement;
  let heading: HTMLHeadingElement;
  let grabber: HTMLDivElement;
  let unmounting = false;
  let drag: { pointer: number; y: number } | undefined;
  const DRAG_CLOSE_PX = 72;

  const guard = $derived(controller.guarded ? controller.guard : null);

  onMount(() => {
    dialog.showModal();
    heading.focus();
    const unlock = lockScroll();
    const stopKeyboard = followKeyboard(dialog);
    return () => {
      unmounting = true;
      reportApprovalSurface("sheet");
      stopKeyboard();
      if (dialog.open) dialog.close();
      unlock();
    };
  });

  // 帯を操作できる間（確かめの窓が上に無い間）だけ、表示の診断に渡す（R1d-2）。
  $effect(() => {
    const pending = approvals.pending;
    reportApprovalSurface(
      "sheet",
      pending === undefined || controller.confirming !== null
        ? undefined
        : (pending.head ?? { count: pending.count }),
    );
  });

  function requestedFromBand(): void {
    const query = approvals.pending?.query;
    if (query === undefined) return;
    const job = confirmationJob(new URL(`/confirm?${query}`, location.origin));
    approvalPageDiagnostics()?.local("confirmation-route-requested", {
      source: "banner",
      surface: "sheet",
      route: landingRoute(location.pathname),
      doc: pageDocument,
      ...(job !== undefined && { job }),
    });
  }

  function onCancel(event: Event): void {
    // Esc は制御が決める（ガード中は確かめの窓）。
    event.preventDefault();
    controller.requestClose("escape");
  }

  function onClose(): void {
    if (unmounting) return;
    // Chromium は、利用者の操作をはさまずに Esc を続けると cancel を取り消せずに閉じることがある。
    // 重なった確かめの窓の close が先に届くこともあるので、次の機会にまとめて扱う。
    setTimeout(() => {
      if (unmounting) return;
      controller.dialogClosed(() => {
        if (!dialog.open) dialog.showModal();
      });
    }, 0);
  }

  function onClick(event: MouseEvent): void {
    // `::backdrop` を押すと、dialog 自身が target になる（中身は dialog の内側を埋めている）。
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    const inside =
      event.clientX >= box.left &&
      event.clientX <= box.right &&
      event.clientY >= box.top &&
      event.clientY <= box.bottom;
    if (!inside) controller.requestClose("backdrop");
  }

  function dragStart(event: PointerEvent): void {
    // 下に引いて閉じるのは、ボトムシートのつまみと見出しの帯だけ。中央の窓ではつまみを出さない。
    if (getComputedStyle(grabber).display === "none") return;
    if (event.target instanceof Element && event.target.closest("button, a") !== null) return;
    drag = { pointer: event.pointerId, y: event.clientY };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  }

  function dragEnd(event: PointerEvent): void {
    if (drag?.pointer !== event.pointerId) return;
    const moved = event.clientY - drag.y;
    drag = undefined;
    if (moved >= DRAG_CLOSE_PX) controller.requestClose("drag");
  }

  function dragCancel(): void {
    drag = undefined;
  }
</script>

<dialog
  bind:this={dialog}
  class="sheet"
  class:full
  aria-labelledby={`${id}-title`}
  oncancel={onCancel}
  onclose={onClose}
  onclick={onClick}
>
  <div
    class="sheet-grab"
    role="presentation"
    onpointerdown={dragStart}
    onpointerup={dragEnd}
    onpointercancel={dragCancel}
  >
    <div class="sheet-grabber" bind:this={grabber} aria-hidden="true"></div>
    <div class="sheet-head">
      <h2 id={`${id}-title`} tabindex="-1" bind:this={heading}>{title}</h2>
      {#if guard?.lock === true}
        <!-- 進行中の操作の間（`lock`）は、閉じる手段を出さない。出口はシートの中の「中止する」だけ（docs/ui-sheets.md 4.1）。 -->
      {:else if guard === null || guard.hold === true}
        <!-- 短い送信の間（`hold`）は「×」のまま。押すと理由の一行だけを出す（4.2）。 -->
        <button
          type="button"
          class="sheet-close"
          aria-label="閉じる"
          onclick={() => {
            controller.requestClose("close");
          }}
        >
          <Icon name="x" />
        </button>
      {:else}
        <button
          type="button"
          class="sheet-close secondary small"
          onclick={() => {
            controller.requestClose("close");
          }}
        >
          {guard.closeLabel}
        </button>
      {/if}
    </div>
  </div>
  {#if controller.notice !== null}
    <p class="sheet-notice" role="status">{controller.notice}</p>
  {/if}
  {#if approvals.watching}
    <!-- 承認の見張り（版 2）が動いている間は、帯の枠を開いた時から確保する（R1d-2）。帯の表示・件数の更新・消去で
         本文・フッター・ボタンの位置を動かさない。空の枠は操作も読み上げもされない。件数の変化は polite で知らせ、
         焦点は動かさない。 -->
    <div
      class="sheet-approvals slot"
      class:empty={approvals.pending === undefined && !approvals.stalled}
      aria-live="polite"
    >
      {#if approvals.pending !== undefined}
        <span class="sheet-approvals-line">
          <Icon name="lock" size="s" />
          <a href={resolve(`/confirm?${approvals.pending.query}`)} onclick={requestedFromBand}>
            承認待ちが {approvals.pending.count} 件あります
          </a>
        </span>
      {:else if approvals.stalled}
        <span class="sheet-approvals-line">{READ_STALLED_NOTICE}</span>
      {/if}
    </div>
  {:else if approvals.pending !== undefined}
    <p class="sheet-approvals">
      <Icon name="lock" size="s" />
      <a href={resolve(`/confirm?${approvals.pending.query}`)} onclick={requestedFromBand}>
        承認待ちが {approvals.pending.count} 件あります
      </a>
    </p>
  {/if}
  <div class="sheet-body">
    {@render children()}
  </div>
  {#if footer !== undefined}
    <div class="sheet-foot">
      {@render footer()}
    </div>
  {/if}
  {#if controller.confirming !== null}
    <ConfirmWindow {controller} confirming={controller.confirming} />
  {/if}
</dialog>

<style>
  dialog.sheet {
    /* ボトムシート（既定）。幅いっぱい、上の角だけ丸い。 */
    position: fixed;
    inset: auto 0 var(--sheet-vv-bottom, 0) 0;
    margin: 0;
    width: 100%;
    max-width: 100%;
    max-height: calc(var(--sheet-vv-height, 100dvh) - env(safe-area-inset-top) - 0.75rem);
    padding: 0;
    border: 1px solid var(--rule);
    border-bottom: 0;
    border-radius: var(--radius) var(--radius) 0 0;
    color: var(--fg);
    background: var(--card);
    overflow: hidden;
  }

  dialog.sheet[open] {
    display: flex;
    flex-direction: column;
  }

  dialog.sheet.full,
  dialog.sheet:global([data-keyboard="open"]) {
    height: calc(var(--sheet-vv-height, 100dvh) - env(safe-area-inset-top) - 0.75rem);
  }

  dialog.sheet::backdrop {
    background: rgba(4, 8, 22, 0.66);
  }

  .sheet-grab {
    flex: none;
    touch-action: none;
  }

  .sheet-grabber {
    width: 2.6rem;
    height: 0.3rem;
    margin: 0.55rem auto 0;
    border-radius: 999px;
    background: var(--rule2);
  }

  .sheet-head {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.55rem 1rem 0.6rem 1.15rem;
    border-bottom: 1px solid var(--rule);
  }

  .sheet-head h2 {
    flex: 1;
    margin: 0;
    font-size: 1.1rem;
  }

  .sheet-head h2:focus {
    outline: none;
  }

  .sheet-head h2:focus-visible {
    outline: 2px solid var(--blue);
    outline-offset: 3px;
  }

  .sheet-close {
    flex: none;
    /* 狭い画面の「ボタンは幅いっぱい」（app.css の 30rem 未満）を、見出しの横の閉じるには当てない。 */
    width: auto;
    min-width: 2.75rem;
    min-height: 2.75rem;
    margin: 0;
  }

  .sheet-notice,
  .sheet-approvals {
    flex: none;
    margin: 0;
    padding: 0.5rem 1.15rem;
    border-bottom: 1px solid var(--rule);
    font-size: 0.9rem;
  }

  .sheet-notice {
    color: var(--warn);
    background: var(--warn-bg);
  }

  .sheet-approvals {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    background: var(--violet-bg);
  }

  /*
   * 見張りが動いている間の枠（R1d-2）。高さは、見えない最長の文（`::before`、件数 999）と同じ升に重ねた実際の文の
   * 高い方で決まる。最長の文の高さは幅と文字の大きさだけで決まり、シートを開いている間は変わらないので、帯の表示・
   * 件数の更新・消去で枠の高さは変わらない。拡大文字や狭い幅では、最長の文の折り返しの分だけ最初から高く、
   * 実際の文も省略せずに折り返して全文を出す。
   */
  .sheet-approvals.slot {
    display: grid;
    align-items: center;
  }

  .sheet-approvals.slot::before {
    content: "承認待ちが 999 件あります";
    grid-area: 1 / 1;
    /* アイコン（16px）と間の分だけ下げる。読み上げ・操作の対象にしない。 */
    padding-inline-start: calc(16px + 0.4rem);
    visibility: hidden;
  }

  .sheet-approvals-line {
    display: flex;
    grid-area: 1 / 1;
    align-items: center;
    gap: 0.4rem;
    min-width: 0;
  }

  .sheet-approvals-line a {
    min-width: 0;
  }

  .sheet-approvals.empty {
    border-bottom-color: transparent;
    background: transparent;
  }

  .sheet-body {
    flex: 1 1 auto;
    min-height: 0;
    padding: 0.9rem 1.15rem;
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  .sheet-foot {
    flex: none;
    padding: 0.75rem 1.15rem calc(0.75rem + env(safe-area-inset-bottom));
    border-top: 1px solid var(--rule);
  }

  dialog.sheet:global([data-keyboard="open"]) .sheet-foot {
    padding-bottom: 0.75rem;
  }

  /* 中央の窓: 幅 40rem 以上かつ高さ 30rem 以上。つまみは出さない。 */
  @media (min-width: 40rem) and (min-height: 30rem) {
    dialog.sheet {
      /* キーボードが出ている間は、見える領域（visualViewport）の上下の間の中央に置く。 */
      inset: var(--sheet-vv-top, 0px) 0 var(--sheet-vv-bottom, 0px) 0;
      margin: auto;
      width: min(40rem, 100vw - 2rem);
      height: fit-content;
      max-height: min(48rem, var(--sheet-vv-height, 100dvh) - 4rem);
      border-bottom: 1px solid var(--rule);
      border-radius: var(--radius);
    }

    dialog.sheet.full {
      height: min(48rem, var(--sheet-vv-height, 100dvh) - 4rem);
    }

    dialog.sheet:global([data-keyboard="open"]) {
      height: fit-content;
      max-height: min(48rem, var(--sheet-vv-height, 100dvh) - 1rem);
    }

    dialog.sheet.full:global([data-keyboard="open"]) {
      height: min(48rem, var(--sheet-vv-height, 100dvh) - 1rem);
    }

    .sheet-grabber {
      display: none;
    }

    .sheet-head {
      padding-top: 0.85rem;
    }

    .sheet-foot {
      padding-bottom: 0.75rem;
    }
  }

  /* 高さが 30rem 未満（iPhone の横向き）は全高のボトムシート。 */
  @media (max-height: 29.99rem) {
    dialog.sheet {
      height: calc(var(--sheet-vv-height, 100dvh) - env(safe-area-inset-top) - 0.75rem);
    }
  }

  @media (prefers-reduced-motion: no-preference) {
    dialog.sheet[open] {
      animation: sheet-rise 200ms ease-out;
    }

    @media (min-width: 40rem) and (min-height: 30rem) {
      dialog.sheet[open] {
        animation-name: sheet-fade;
      }
    }
  }

  @keyframes sheet-rise {
    from {
      transform: translateY(2rem);
      opacity: 0.4;
    }
  }

  @keyframes sheet-fade {
    from {
      opacity: 0;
    }
  }
</style>
