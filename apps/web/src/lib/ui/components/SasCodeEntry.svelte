<script lang="ts">
  import { flushSync } from "svelte";
  import { deriveSasSid, foldSasCode, normalizeSasCode } from "../../pairing/sas-code.ts";

  let { disabled, onSubmit }: { disabled: boolean; onSubmit: (sid: string) => void } = $props();

  const errors = {
    digits_only: "数字だけを入力してください。",
    too_many_digits: "8 桁より多い数字が貼り付けられました。",
    zero_sid: "この照合コードは使えません。新しいコードを入力してください。",
  };
  const WRONG_SHAPE = "照合コードは 32 桁の英数字（0〜9 と a〜f）か、8 桁の数字です。";
  const groups = [
    [0, 1, 2, 3],
    [4, 5, 6, 7],
  ];
  let input: HTMLInputElement;
  let cells = $state<HTMLElement | null>(null);
  let submitButton: HTMLButtonElement;
  // The default field takes the code as the new device shows it: 32 hex characters today (sas-code.md, C3 is not
  // released), or 8 digits. The eight boxes are only an easier way to type 8 digits.
  let legacy = $state(true);
  let value = $state("");
  let error = $state("");
  let focused = $state(false);
  let selection = $state({ start: 0, end: 0 });
  const caretIndex = $derived(focused && selection.start === selection.end ? selection.start : -1);
  const parsed = $derived(normalizeSasCode(value, legacy));
  const sid = $derived(
    parsed.kind === "code"
      ? deriveSasSid(parsed.digits)
      : parsed.kind === "legacy"
        ? parsed.sid
        : null,
  );

  function select(): void {
    if (!(input instanceof HTMLInputElement)) return;
    selection = {
      start: input.selectionStart ?? value.length,
      end: input.selectionEnd ?? value.length,
    };
  }

  /**
   * A tap on a painted box puts the caret there. The native input sits over the boxes, and iOS only lets the
   * first and last box be hit reliably, so the position comes from the tap point: the caret goes after every
   * box whose centre is left of it. A range selection (long press, double tap, drag) is left alone.
   */
  function tap(event: MouseEvent): void {
    if (!legacy && cells !== null && input.selectionStart === input.selectionEnd) {
      let at = 0;
      for (const slot of cells.querySelectorAll("span")) {
        const box = slot.getBoundingClientRect();
        if (box.left + box.width / 2 < event.clientX) at += 1;
      }
      at = Math.min(at, value.length);
      const typed = value;
      input.setSelectionRange(at, at);
      // iOS can place its own caret after the click; apply the tapped position once more on the next frame.
      requestAnimationFrame(() => {
        if (document.activeElement !== input || value !== typed) return;
        if (input.selectionStart === at && input.selectionEnd === at) return;
        input.setSelectionRange(at, at);
        select();
      });
    }
    select();
  }

  function scrollport(element: HTMLElement): HTMLElement | null {
    for (let node = element.parentElement; node !== null; node = node.parentElement) {
      if (/auto|scroll/u.test(getComputedStyle(node).overflowY)) return node;
    }
    return null;
  }

  /**
   * With the keyboard up the sheet body is short. Keep the boxes and the "compare by emoji" button in the
   * visible part together, so the button can be reached without scrolling (device check 2026-12-06).
   */
  function reveal(): void {
    // The frame can run after the field was removed.
    if (!focused) return;
    const field = cells ?? input;
    const port = scrollport(field);
    if (port === null) return;
    // Move only the body's own scroll position. `scrollIntoView` also scrolls the sheet itself (it clips its
    // content) and the page, which would push the heading out of sight at large text sizes.
    const view = port.getBoundingClientRect();
    const down = submitButton.getBoundingClientRect().bottom - view.bottom;
    if (down > 0) port.scrollTop += down;
    const up = view.top - field.getBoundingClientRect().top;
    if (up > 0) port.scrollTop -= up;
  }

  $effect(() => {
    // Re-run when the layout above the button changes (an error line) or the field gains focus.
    void [focused, error, legacy];
    if (!focused) return;
    const view = window.visualViewport;
    let frame = requestAnimationFrame(reveal);
    const later = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(reveal);
    };
    view?.addEventListener("resize", later);
    view?.addEventListener("scroll", later);
    return () => {
      cancelAnimationFrame(frame);
      view?.removeEventListener("resize", later);
      view?.removeEventListener("scroll", later);
    };
  });

  function change(
    raw: string,
    start: number,
    end: number,
    source: "input" | "paste" | "paste-replace" = "input",
  ): void {
    const next = normalizeSasCode(raw, legacy && source !== "paste-replace");
    if (next.kind === "invalid") {
      input.value = value;
      input.setSelectionRange(selection.start, selection.end);
      // Keep a completed code usable if the user types one character too many.
      if (source === "input" && (legacy ? tooLong(raw) : next.reason === "too_many_digits")) {
        if (sid === null) error = legacy ? WRONG_SHAPE : "照合コードは 8 桁です。";
        return;
      }
      error = legacy && next.reason !== "zero_sid" ? WRONG_SHAPE : errors[next.reason];
      return;
    }
    error = "";
    if (next.kind === "legacy") legacy = true;
    value = "sid" in next ? next.sid : next.digits;
    input.value = value;
    input.setSelectionRange(
      foldSasCode(raw.slice(0, start)).length,
      foldSasCode(raw.slice(0, end)).length,
    );
    select();
  }

  /** More than 32 characters that could all belong to a code. */
  function tooLong(raw: string): boolean {
    return /^[0-9a-f]{33,}$/iu.test(foldSasCode(raw));
  }

  function paste(event: ClipboardEvent): void {
    if (event.clipboardData === null) return;
    event.preventDefault();
    select();
    const pasted = event.clipboardData.getData("text");
    const shape = normalizeSasCode(pasted);
    if (shape.kind !== "partial") {
      change(pasted, pasted.length, pasted.length, "paste-replace");
      return;
    }
    const caret = selection.start + pasted.length;
    change(
      value.slice(0, selection.start) + pasted + value.slice(selection.end),
      caret,
      caret,
      "paste",
    );
  }

  function toggle(): void {
    input.blur();
    flushSync(() => {
      legacy = !legacy;
      value = "";
      input.value = "";
      error = "";
    });
    // iOS chooses the keyboard on focus. Apply the new inputmode in this tap.
    select();
    input.focus();
  }
</script>

<form
  novalidate
  autocomplete="off"
  aria-label="照合コード"
  onsubmit={(event) => {
    event.preventDefault();
    if (!disabled && error === "" && sid !== null) onSubmit(sid);
  }}
>
  <label for="sas-code">
    {legacy ? "照合コード（32 桁の英数字）" : "照合コード（8 桁の数字）"}
  </label>
  <p id="sas-code-help" class="muted">
    {legacy
      ? "追加する端末の画面に出ている 32 桁の英数字を入力してください。8 桁の数字が出ているときは、その 8 桁を入力してください。"
      : "追加する端末の画面に出ている 8 桁の数字を入力してください。"}
  </p>
  <div class:digits={!legacy}>
    <input
      id="sas-code"
      bind:this={input}
      inputmode={legacy ? "text" : "numeric"}
      autocomplete={legacy ? "off" : "one-time-code"}
      pattern={legacy ? undefined : "[0-9]*"}
      spellcheck="false"
      autocapitalize="off"
      autocorrect="off"
      enterkeyhint="go"
      aria-describedby="sas-code-help"
      aria-invalid={error !== ""}
      onbeforeinput={select}
      onselect={select}
      onselectionchange={select}
      onclick={tap}
      onkeyup={select}
      onfocus={() => {
        focused = true;
        select();
      }}
      onblur={() => {
        focused = false;
      }}
      oninput={() => {
        change(
          input.value,
          input.selectionStart ?? input.value.length,
          input.selectionEnd ?? input.value.length,
        );
      }}
      onpaste={paste}
    />
    {#if !legacy}
      <div class="cells" aria-hidden="true" bind:this={cells}>
        {#each groups as group (group[0])}
          <div class="group">
            {#each group as index (index)}
              <span
                class:next={index === value.length}
                class:active={index === Math.min(caretIndex, 7)}
                class:caret-before={index === caretIndex && index < value.length}
                class:caret-center={index === caretIndex && index === value.length}
                class:caret-after={index === 7 && caretIndex === 8}
                class:selected={focused && index >= selection.start && index < selection.end}
              >
                {value[index] ?? ""}
              </span>
            {/each}
          </div>
        {/each}
      </div>
    {/if}
  </div>
  <div aria-live="polite" class:error={error !== ""}>{error}</div>
  <span aria-live="polite" class="sr-only">
    {!legacy && sid !== null ? "8 桁を入力しました" : ""}
  </span>
  <!-- The submit button follows the boxes directly, so it stays in the visible part above the keyboard. -->
  <button
    type="submit"
    class="secondary"
    bind:this={submitButton}
    disabled={disabled || error !== "" || sid === null}
  >
    絵文字で照合する
  </button>
  <button type="button" class="secondary" onclick={toggle}>
    {legacy ? "8 桁の数字を枠に入力する" : "32 桁の英数字を入力する"}
  </button>
</form>

<style>
  /* The visually hidden announcement is absolutely positioned. Anchor it to the form, so it stays inside the
     sheet body's scroll area and cannot make the sheet itself scrollable. */
  form {
    position: relative;
  }
  .digits {
    --group-gap: min(1rem, 5cqi);
    --code-font: 700 min(1.875rem, 15cqi) / 1.2 ui-monospace, monospace;
    position: relative;
    container-type: inline-size;
    max-inline-size: 23rem;
    overflow: clip;
  }
  .digits input {
    --advance: 12.5cqi;
    position: absolute;
    inset: 0;
    /* Keep the native text hit targets near the painted cells and leave room
       for the trailing letter spacing, so the text does not scroll sideways. */
    width: calc(100% + var(--advance) / 2);
    height: 100%;
    min-width: 0;
    margin: 0;
    padding: 0 0 0 calc(var(--advance) / 2 - 0.5ch);
    border: 0;
    color: transparent;
    caret-color: transparent;
    background: transparent;
    font: var(--code-font);
    letter-spacing: calc(var(--advance) - 1ch);
  }
  .digits input::selection {
    color: transparent;
    background: transparent;
  }
  /* The browser can paint its own background and text for a filled suggestion. */
  .digits input:is(:autofill, :-webkit-autofill) {
    opacity: 0;
  }
  .digits input:focus {
    outline: none;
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
  [aria-invalid="true"] + .cells .group {
    color: var(--danger);
    border-color: var(--danger);
    background: var(--danger-bg);
  }
  [aria-invalid="true"] + .cells .active {
    outline-color: var(--danger);
  }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
