<script lang="ts">
  // 照合コードの 8 桁を 1 桁ずつの枠（4 + 4）で描く。D1 の欄と D2 の表示で同じ見た目にする（docs/sas-code.md 7.1・7.4）。
  // 枠は絵だけなので読み上げない。読み上げは、D1 は重ねた入力欄、D2 は呼び手の文が持つ。
  import type { Snippet } from "svelte";

  let {
    value,
    selection,
    invalid = false,
    cells = $bindable(null),
    children,
  }: {
    value: string;
    /** 入力欄の選択範囲。焦点が無いときと、表示だけのときは渡さない。 */
    selection?: { start: number; end: number } | undefined;
    invalid?: boolean;
    cells?: HTMLElement | null;
    /** 枠に重ねる入力欄。 */
    children?: Snippet;
  } = $props();

  const groups = [
    [0, 1, 2, 3],
    [4, 5, 6, 7],
  ];
  const caretIndex = $derived(
    selection !== undefined && selection.start === selection.end ? selection.start : -1,
  );
</script>

<div class="digits">
  {@render children?.()}
  <div class="cells" class:invalid aria-hidden="true" bind:this={cells}>
    {#each groups as group (group[0])}
      <div class="group">
        {#each group as index (index)}
          <span
            class:next={index === value.length}
            class:active={index === Math.min(caretIndex, 7)}
            class:caret-before={index === caretIndex && index < value.length}
            class:caret-center={index === caretIndex && index === value.length}
            class:caret-after={index === 7 && caretIndex === 8}
            class:selected={selection !== undefined &&
              index >= selection.start &&
              index < selection.end}
          >
            {value[index] ?? ""}
          </span>
        {/each}
      </div>
    {/each}
  </div>
</div>

<style>
  .digits {
    --group-gap: min(1rem, 5cqi);
    --code-font: 700 min(1.875rem, 15cqi) / 1.2 ui-monospace, monospace;
    position: relative;
    container-type: inline-size;
    max-inline-size: 23rem;
    overflow: clip;
  }
  .cells {
    position: relative;
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--group-gap);
    pointer-events: none;
    font: var(--code-font);
  }
  .cells::after {
    position: absolute;
    inset-inline-start: 50%;
    inset-block-start: 50%;
    width: min(0.45rem, var(--group-gap) / 2);
    height: 1px;
    background: var(--muted);
    content: "";
    transform: translate(-50%, -50%);
  }
  .group {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    border: 1px solid var(--dim);
    border-radius: 0.4rem;
    overflow: hidden;
    background: var(--card2);
  }
  .cells span {
    position: relative;
    display: grid;
    place-items: center;
    min-block-size: clamp(42px, 2.625rem, 20cqi);
    border-inline-start: 1px solid transparent;
  }
  .cells span + span {
    border-inline-start-color: var(--dim);
  }
  .cells .next {
    background: var(--violet-bg);
  }
  .cells .active {
    outline: 2px solid var(--ice);
    outline-offset: -2px;
  }
  .cells .active::after {
    position: absolute;
    inset-block-start: 50%;
    inset-inline-start: var(--caret-position);
    width: 1px;
    height: 1em;
    background: currentColor;
    content: "";
    transform: translateY(-50%);
  }
  .caret-before {
    --caret-position: calc(50% - 0.5ch - 1px);
  }
  .caret-center {
    --caret-position: 50%;
  }
  .caret-after {
    --caret-position: calc(50% + 0.5ch + 1px);
  }
  .cells .selected {
    background: Highlight;
    color: HighlightText;
  }
  .cells.invalid .group {
    color: var(--danger);
    border-color: var(--danger);
    background: var(--danger-bg);
  }
  .cells.invalid .active {
    outline-color: var(--danger);
  }
</style>
