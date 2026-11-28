<script lang="ts">
  import { onDestroy } from "svelte";
  import { beforeNavigate } from "$app/navigation";
  import {
    type BrowserSlotsFull,
    type RecoveryKit,
  } from "../../../web/src/lib/account/recovery-kit.ts";
  import { recoveryError } from "../../../web/src/lib/account/recovery-runtime.ts";

  let {
    kit,
    browsers,
    onready,
  }: {
    kit: RecoveryKit;
    browsers: BrowserSlotsFull["browsers"];
    onready: () => void;
  } = $props();

  let selected = $state("");
  let confirmed = $state(false);
  let busy = $state(false);
  let error = $state("");
  const lifetime = new AbortController();
  beforeNavigate(({ from, to }) => {
    if (from?.route.id !== to?.route.id) lifetime.abort();
  });
  onDestroy(() => lifetime.abort());

  async function revoke() {
    if (busy || !confirmed || !selected) return;
    busy = true;
    error = "";
    try {
      await kit.revokeLostBrowser(selected, lifetime.signal);
      if (!lifetime.signal.aborted) onready();
    } catch (cause) {
      error = recoveryError(cause);
    } finally {
      confirmed = false;
      busy = false;
    }
  }
</script>

<p role="status">
  ブラウザの登録枠がいっぱいの可能性があります。失った端末を選び、失効させると登録枠を空けられます。
  使用中のキットが失効の猶予中の場合は、先にキットの失効を取り消します。
</p>
<label for="lost-browser">失ったブラウザ端末</label>
<select
  id="lost-browser"
  bind:value={selected}
  disabled={busy}
  onchange={() => {
    confirmed = false;
  }}
>
  <option value="" disabled>端末を選んでください</option>
  {#each browsers as browser (browser.device_key)}
    <option value={browser.device_key}>{browser.name} ({browser.device_key})</option>
  {/each}
</select>
<label>
  <input type="checkbox" bind:checked={confirmed} disabled={busy || !selected} />
  選んだ端末を失効させます。この操作は取り消せません。
</label>
<p>
  <button type="button" disabled={busy || !selected || !confirmed} onclick={revoke}>
    選んだ端末を失効
  </button>
  <button type="button" disabled={busy} onclick={onready}>失効せず再試行</button>
</p>
{#if error}
  <p role="alert">{error}</p>
{/if}

<style>
  select {
    display: block;
    max-width: 100%;
    margin: 0.4rem 0 1rem;
    font: inherit;
  }

  button {
    font: inherit;
  }
</style>
