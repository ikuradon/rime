<script lang="ts">
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { Connection } from "../../lib/storage/connection.ts";
  import { WorkerDiagnostics } from "../../lib/worker/diagnostics.ts";
  import { probePath } from "../../lib/worker/notification-probe.ts";

  let { refresh }: { refresh: () => Promise<void> } = $props();
  const db = new Connection();
  const diagnostics = new WorkerDiagnostics(db);
  let showing = $state(false);
  const arrived = $derived(page.url.searchParams.get("tap") === "1");

  async function showProbe(): Promise<void> {
    if (showing) return;
    showing = true;
    try {
      if (Notification.permission === "default") await Notification.requestPermission();
      const registration = await navigator.serviceWorker.getRegistration("/");
      if (registration?.active === null || registration?.active === undefined)
        throw new Error("inactive");
      await registration.showNotification("Rime 通知テスト", {
        body: "タップすると通知の診断を開きます。",
        tag: "rime-diagnostics-probe",
        data: { url: probePath },
      });
      diagnostics.local("probe-shown");
    } catch {
      diagnostics.local("probe-show-failed");
    } finally {
      await diagnostics.flush();
      await refresh();
      showing = false;
    }
  }

  onMount(() => {
    window.addEventListener("pageshow", refresh);
    return () => {
      window.removeEventListener("pageshow", refresh);
      db.close();
    };
  });

  $effect(() => {
    if (arrived) void refresh();
  });
</script>

<button type="button" onclick={showProbe} disabled={showing}>試験通知を出す</button>
{#if arrived}
  <p role="status">試験通知から開きました。</p>
{/if}
