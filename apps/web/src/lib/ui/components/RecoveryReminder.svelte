<script lang="ts">
  // 復旧の後、失くした端末を決めないまま離れた利用者への知らせ。答えるまで、ホームと「端末」に出す。
  import { resolve } from "$app/paths";
  import { recoveryFollowup } from "../../storage/index.ts";
  import { app } from "../app.svelte.ts";
  import { ignore } from "../time.ts";
  import { liveOthers } from "../recovery-steps.ts";

  let open = $state(false);
  const others = $derived(
    app.account === undefined || app.list === undefined
      ? 0
      : liveOthers(app.list, app.account.key.publicKey, app.account.api.now()).length,
  );

  $effect(() => {
    const rt = app.account?.rt;
    if (rt === undefined) return;
    let live = true;
    void (async () => {
      // 保存を読めない障害は、ほかの表示が伝える。ここでは何も言わない。
      const followup = await recoveryFollowup(rt.db, rt.origin).catch(ignore);
      if (live) open = followup?.answered === false;
    })();
    return () => {
      live = false;
    };
  });
</script>

{#if open && others > 0}
  <div class="warning" role="note">
    <p>
      <span class="note-title">失くした端末がないか、まだ確かめていません</span>
      このブラウザのほかにも、有効な端末かキットがあります。失くした端末があれば、失効させるまで、その端末は署名も承認もでき、このブラウザを失効させることもできます。
    </p>
    <p><a href={resolve("/recover")}>失くした端末を確かめる</a></p>
  </div>
{/if}
