<script lang="ts">
  import CopyButton from "./CopyButton.svelte";

  let { label, value }: { label: string; value: string } = $props();
</script>

<label for="copy-{label}">{label}</label>
<textarea id="copy-{label}" readonly rows="3" spellcheck="false" {value}></textarea>
<CopyButton {value} />
