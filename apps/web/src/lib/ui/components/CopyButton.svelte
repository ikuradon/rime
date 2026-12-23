<script lang="ts">
  let { value, label = "コピーする" }: { value: string; label?: string } = $props();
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

<div class="actions">
  <button type="button" class="secondary" onclick={copy}>{label}</button>
  {#if copied}<span role="status" class="muted">コピーしました。</span>{/if}
</div>
