<script lang="ts">
  // この端末が失効した画面。Safari のタブで開けるのは「端末」と復旧だけなので、そこで開けない画面へは案内しない。
  import { resolve } from "$app/paths";
  import { kitOrigin } from "../../account/recovery-runtime.ts";
  import { unsupportedReason } from "../../platform/requirements.ts";

  const tab = unsupportedReason(globalThis) === "install";
</script>

{#if tab}
  <p class="notice" role="alert">
    このタブの端末は失効しました。このタブで Rime を使うことはできません。ホーム画面の Rime
    で署名できるなら、このタブは閉じてかまいません。
  </p>
  <p>
    ホーム画面の Rime
    が「アプリの許可が届くのを待っています」と言ったまま進まないときは、そのまま残し、復旧キットのページをこのブラウザで開いて、有効なキットのファイルで復旧してください。
  </p>
  <p>
    <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- 別オリジン（復旧キットのページ） -->
    <a class="button secondary" href={kitOrigin}>復旧キットのページを開く</a>
  </p>
{:else}
  <p class="error" role="alert">
    この端末は失効されています。署名はできません。引き続き使うには、別の端末から追加し直してもらってください。
  </p>
  <div class="actions">
    <a class="button secondary" href={resolve("/join")}>追加し直してもらう</a>
  </div>
{/if}
