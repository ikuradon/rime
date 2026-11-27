<script lang="ts">
  let { label, value }: { label: string; value: string } = $props();
  let copied = $state(false);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      copied = true;
    } catch {
      copied = false;
    }
  }
</script>

<label for="copy-{label}">{label}</label>
<textarea id="copy-{label}" readonly rows="3" spellcheck="false" {value}></textarea>
<div class="actions">
  <button type="button" class="secondary" onclick={copy}>コピーする</button>
  {#if copied}<span role="status" class="muted">コピーしました。</span>{/if}
</div>
