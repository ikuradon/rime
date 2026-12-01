<script lang="ts">
  // 試験用のビルドだけ: 試しのページ（`/ui-harness`）の外のシート（端末の追加など）で、拒否した戻るの積み直し（`sheet=`
  // のある URL への `goto`）を、試験が外すまで止める（docs/ui-s5-plan.md 8.4 の F1。`Harness.svelte` の
  // `pauseRestack` と同じ形）。止めている間、制御は `restacking` のまま。
  import { onNavigate } from "$app/navigation";
  import { harnessHooks } from "./harness-state.svelte.ts";

  let gate: PromiseWithResolvers<void> | undefined;
  let reached = 0;
  const hooks = harnessHooks();
  hooks["pauseSheetRestack"] = () => {
    gate = Promise.withResolvers<void>();
  };
  hooks["resumeSheetRestack"] = () => {
    gate?.resolve();
    gate = undefined;
  };
  /** 止めた積み直しに着いた回数（試験が、積み直しの最中に入ったことを待つ）。 */
  hooks["sheetRestacks"] = () => reached;
  onNavigate(async (navigation) => {
    const held = gate;
    if (held === undefined || navigation.type !== "goto") return;
    const to = navigation.to?.url;
    if (to === undefined || to.pathname === "/ui-harness" || !to.searchParams.has("sheet")) return;
    reached += 1;
    await held.promise;
  });
</script>
