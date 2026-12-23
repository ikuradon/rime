<script lang="ts">
  import { deriveSasSid, foldSasCode, normalizeSasCode } from "../../pairing/sas-code.ts";
  import SasCodeBoxes from "./SasCodeBoxes.svelte";

  let { disabled, onSubmit }: { disabled: boolean; onSubmit: (sid: string) => void } = $props();

  const errors = {
    digits_only:
      "数字だけを入力してください。追加する端末に 32 桁の英数字が出ているときは、その画面が古いので、開き直してください。",
    too_many_digits: "8 桁より多い数字が貼り付けられました。",
  };
  let input: HTMLInputElement;
  let cells = $state<HTMLElement | null>(null);
  let submitButton: HTMLButtonElement;
  let value = $state("");
  let error = $state("");
  let focused = $state(false);
  let selection = $state({ start: 0, end: 0 });
  const parsed = $derived(normalizeSasCode(value));
  const sid = $derived(parsed.kind === "code" ? deriveSasSid(parsed.digits) : null);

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
    if (cells !== null && input.selectionStart === input.selectionEnd) {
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
    void [focused, error];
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

  function change(raw: string, start: number, end: number, source: "input" | "paste"): void {
    const next = normalizeSasCode(raw);
    if (next.kind === "invalid") {
      input.value = value;
      input.setSelectionRange(selection.start, selection.end);
      // Keep a completed code usable if the user types one digit too many.
      if (source === "input" && next.reason === "too_many_digits") {
        if (sid === null) error = "照合コードは 8 桁です。";
        return;
      }
      error = errors[next.reason];
      return;
    }
    error = "";
    value = next.digits;
    input.value = value;
    input.setSelectionRange(
      foldSasCode(raw.slice(0, start)).length,
      foldSasCode(raw.slice(0, end)).length,
    );
    select();
  }

  function paste(event: ClipboardEvent): void {
    if (event.clipboardData === null) return;
    event.preventDefault();
    select();
    const pasted = event.clipboardData.getData("text");
    // A whole code (or something that cannot be part of one) stands for the whole field.
    if (normalizeSasCode(pasted).kind !== "partial") {
      change(pasted, pasted.length, pasted.length, "paste");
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
  <label for="sas-code">照合コード（8 桁の数字）</label>
  <p id="sas-code-help" class="muted">
    追加する端末の画面に出ている 8 桁の数字を入力してください。
  </p>
  <SasCodeBoxes
    {value}
    selection={focused ? selection : undefined}
    invalid={error !== ""}
    bind:cells
  >
    <input
      id="sas-code"
      class="code"
      bind:this={input}
      inputmode="numeric"
      autocomplete="one-time-code"
      pattern="[0-9]*"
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
          "input",
        );
      }}
      onpaste={paste}
    />
  </SasCodeBoxes>
  <div aria-live="polite" class:error={error !== ""}>{error}</div>
  <span aria-live="polite" class="sr-only">
    {sid !== null ? "8 桁を入力しました" : ""}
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
</form>

<style>
  /* The visually hidden announcement is absolutely positioned. Anchor it to the form, so it stays inside the
     sheet body's scroll area and cannot make the sheet itself scrollable. */
  form {
    position: relative;
  }
  .code {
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
  .code::selection {
    color: transparent;
    background: transparent;
  }
  /* The browser can paint its own background and text for a filled suggestion. */
  .code:is(:autofill, :-webkit-autofill) {
    opacity: 0;
  }
  .code:focus {
    outline: none;
  }
</style>
