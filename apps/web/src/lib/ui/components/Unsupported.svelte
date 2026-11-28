<script lang="ts">
  import { APP_NAME } from "#lib";
  import {
    INSTALL_BODY,
    INSTALL_TITLE,
    UNSUPPORTED_BODY,
    UNSUPPORTED_TITLE,
    type UnsupportedReason,
  } from "../../platform/requirements.ts";

  let { reason = "version" }: { reason?: UnsupportedReason } = $props();
</script>

<svelte:head>
  <title>{APP_NAME}</title>
</svelte:head>

<main>
  {#if reason === "install"}
    <h1>{INSTALL_TITLE}</h1>
    <p role="alert">{INSTALL_BODY}</p>
  {:else}
    <h1>{UNSUPPORTED_TITLE}</h1>
    <p class="error" role="alert">{UNSUPPORTED_BODY}</p>
  {/if}
</main>
