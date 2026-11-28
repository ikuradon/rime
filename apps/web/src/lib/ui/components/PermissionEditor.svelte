<script lang="ts">
  import { SvelteSet } from "svelte/reactivity";
  import type { Permissions } from "../../policy/index.ts";
  import {
    buildPermissions,
    formatKindRanges,
    GRANTABLE_METHODS,
    METHOD_LABELS,
    parseKindRanges,
  } from "../permissions.ts";

  let {
    initial,
    submitLabel,
    busy = false,
    onsubmit,
    oncancel,
    notice,
  }: {
    initial: Permissions;
    submitLabel: string;
    busy?: boolean;
    onsubmit: (permissions: Permissions) => void;
    oncancel?: () => void;
    /** 適用の前に読ませる注意（版 2 で保存される範囲と、消える許可）。 */
    notice?: string | undefined;
  } = $props();

  // 開いた時点の値で始める（編集中に親が変わっても上書きしない）。
  // svelte-ignore state_referenced_locally
  const methods = new SvelteSet<string>(initial.methods);
  // svelte-ignore state_referenced_locally
  let kinds = $state(formatKindRanges(initial.kinds));
  let problem = $state("");

  function toggle(method: string, on: boolean): void {
    if (on) methods.add(method);
    else methods.delete(method);
  }

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    const ranges = methods.has("sign_event") ? parseKindRanges(kinds) : [];
    if (ranges === null || (methods.has("sign_event") && ranges.length === 0)) {
      problem = "署名を許す kind を「1, 3-7」のように入れてください。";
      return;
    }
    problem = "";
    onsubmit(buildPermissions(methods, ranges));
  }
</script>

<form onsubmit={submit}>
  <fieldset>
    <legend>確認なしで許すこと</legend>
    {#each GRANTABLE_METHODS as method (method)}
      <label class="inline switch-row">
        <input
          type="checkbox"
          role="switch"
          class="sw"
          checked={methods.has(method)}
          onchange={(event) => {
            toggle(method, event.currentTarget.checked);
          }}
        />
        <span>{METHOD_LABELS[method]}</span>
      </label>
    {/each}
  </fieldset>
  {#if methods.has("sign_event")}
    <label for="kinds">署名を許す kind</label>
    <input
      id="kinds"
      type="text"
      bind:value={kinds}
      placeholder="例: 1, 3-7, 30023"
      autocomplete="off"
    />
    <p class="muted">kind 0〜65535。範囲は 3-7 のように書きます。kind 24133 は常に拒否します。</p>
  {/if}
  {#if notice !== undefined}
    <p class="warning" data-testid="editor-notice">
      <span class="note-title">適用する前に</span>
      {notice}
    </p>
  {/if}
  {#if problem}<p class="error" role="alert">{problem}</p>{/if}
  <div class="actions">
    <button type="submit" disabled={busy}>{submitLabel}</button>
    {#if oncancel !== undefined}
      <button type="button" class="secondary" onclick={oncancel}>やめる</button>
    {/if}
  </div>
</form>
