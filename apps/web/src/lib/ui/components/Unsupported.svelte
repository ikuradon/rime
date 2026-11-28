<script lang="ts">
  import { APP_NAME } from "#lib";
  import { UNSUPPORTED_BODY, UNSUPPORTED_TITLE } from "../../platform/requirements.ts";
</script>

<svelte:head>
  <title>{APP_NAME}</title>
</svelte:head>

<main>
  <h1>{UNSUPPORTED_TITLE}</h1>
  <p class="error" role="alert">{UNSUPPORTED_BODY}</p>
</main>
