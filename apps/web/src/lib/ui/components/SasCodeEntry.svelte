<script lang="ts">
  import { flushSync } from "svelte";
  import { deriveSasSid, foldSasCode, normalizeSasCode } from "../../pairing/sas-code.ts";

  let { disabled, onSubmit }: { disabled: boolean; onSubmit: (sid: string) => void } = $props();

  const errors = {
    digits_only: "数字だけを入力してください。",
    too_many_digits: "8 桁より多い数字が貼り付けられました。",
    zero_sid: "この照合コードは使えません。新しいコードを入力してください。",
  };
  const cells = Array.from({ length: 8 }, (_, index) => index);
  let input: HTMLInputElement;
  let legacy = $state(false);
  let value = $state("");
  let error = $state("");
  let focused = $state(false);
  let selection = $state({ start: 0, end: 0 });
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
      // Keep a completed numeric code usable if the user types one digit too many.
      if (next.reason === "too_many_digits" && source === "input") {
        if (legacy || parsed.kind !== "code") {
          error = legacy ? "照合コードは 32 桁です。" : "照合コードは 8 桁です。";
        }
        return;
      }
      error = errors[next.reason];
      return;
    }
    error = "";
    if (next.kind === "legacy") legacy = true;
    if (source === "paste-replace" && next.kind === "code") legacy = false;
    value = "sid" in next ? next.sid : next.digits;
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
      onclick={select}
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
      <div class="cells" aria-hidden="true">
        {#each cells as index (index)}
          <span
            class:next={index === value.length}
            class:cursor={focused &&
              selection.start === selection.end &&
              index === Math.min(selection.start, 7)}
            class:selected={focused && index >= selection.start && index < selection.end}
          >
            {value[index] ?? ""}
          </span>
        {/each}
      </div>
    {/if}
  </div>
  <p id="sas-code-help" class="muted">
    {legacy
      ? "追加する端末の画面に出ている 32 桁の英数字を入力してください。"
      : "追加する端末の画面に出ている 8 桁の数字を入力してください。"}
  </p>
  <div aria-live="polite" class:error={error !== ""}>{error}</div>
  <span aria-live="polite" class="sr-only">
    {!legacy && sid !== null ? "8 桁を入力しました" : ""}
  </span>
  <button type="button" class="secondary" onclick={toggle}>
    {legacy ? "8 桁の数字のコードを入力する" : "32 桁の英数字のコードを入力する（古い形）"}
  </button>
  <button type="submit" class="secondary" disabled={disabled || error !== "" || sid === null}>
    絵文字で照合する
  </button>
</form>

<style>
  .digits {
    position: relative;
    container-type: inline-size;
    max-inline-size: 28rem;
  }
  .digits input {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    min-width: 0;
    margin: 0;
    padding: 0 0 0 calc(6.25cqi - 0.5ch);
    border: 0;
    color: transparent;
    caret-color: transparent;
    background: transparent;
    font: 1.25rem monospace;
    letter-spacing: calc(12.5cqi - 1ch);
  }
  .cells {
    display: grid;
    grid-template-columns: repeat(8, minmax(0, 1fr));
    pointer-events: none;
    font: 1.25rem monospace;
  }
  .cells span {
    display: grid;
    place-items: center;
    border: 1px solid currentColor;
    border-radius: 0.35rem;
    margin-inline: 0.12rem;
    min-block-size: 2.75rem;
  }
  .cells span:nth-child(4) {
    margin-inline-end: 0.37rem;
  }
  .cells span:nth-child(5) {
    margin-inline-start: 0.37rem;
  }
  .cells .next {
    border-width: 2px;
  }
  .cells .cursor {
    outline: 2px solid currentColor;
    outline-offset: 1px;
  }
  .cells .selected {
    background: Highlight;
    color: HighlightText;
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
