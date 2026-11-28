<script lang="ts">
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { Connection } from "../../lib/storage/connection.ts";
  import { WorkerDiagnostics } from "../../lib/worker/diagnostics.ts";
  import { probeEnabled, probePath } from "../../lib/worker/notification-probe.ts";

  let output = $state("");
  let status = $state("");
  let db: Connection | undefined;
  let showing = $state(false);
  let refreshId = 0;

  function address(url: string): string {
    const { origin, pathname } = new URL(url);
    return origin + pathname;
  }

  async function workers(): Promise<string[]> {
    const serviceWorker = navigator.serviceWorker;
    try {
      const registrations = await serviceWorker.getRegistrations();
      const controller = serviceWorker.controller;
      const lines = [
        `controller ${controller === null ? "none" : address(controller.scriptURL)}`,
        `registrations ${registrations.length}`,
      ];
      for (const registration of registrations) {
        lines.push(
          `scope ${address(registration.scope)} updateViaCache=${registration.updateViaCache}`,
        );
        for (const worker of [registration.active, registration.waiting, registration.installing]) {
          if (worker === null) continue;
          lines.push(
            `  ${worker.state} ${address(worker.scriptURL)}${worker === controller ? " (controller)" : ""}`,
          );
        }
      }
      return lines;
    } catch {
      return ["registrations unavailable"];
    }
  }

  async function refresh(): Promise<void> {
    if (db === undefined) return;
    const id = ++refreshId;
    try {
      const [events, registration] = await Promise.all([
        new WorkerDiagnostics(db).read(),
        workers(),
      ]);
      if (id !== refreshId) return;
      output = [
        ...registration,
        "",
        ...events.map(
          ({ at, event, attempt, job, count }) =>
            `${new Date(at).toISOString()} ${attempt} ${event}${job === undefined ? "" : ` job=${job}`}${count === undefined ? "" : ` count=${count}`}`,
        ),
      ].join("\n");
      status = events.length === 0 ? "この端末に記録はありません。" : "";
    } catch {
      if (id === refreshId) status = "この端末の記録を読めませんでした。";
    }
  }

  async function showProbe(): Promise<void> {
    if (!probeEnabled || db === undefined || showing) return;
    showing = true;
    const diagnostics = new WorkerDiagnostics(db);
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

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(output);
      status = "記録をコピーしました。";
    } catch {
      status = "記録欄のテキストを選択してコピーしてください。";
    }
  }

  onMount(() => {
    const connection = new Connection();
    db = connection;
    void refresh();
    navigator.serviceWorker.addEventListener("controllerchange", refresh);
    if (probeEnabled) window.addEventListener("pageshow", refresh);
    return () => {
      navigator.serviceWorker.removeEventListener("controllerchange", refresh);
      if (probeEnabled) window.removeEventListener("pageshow", refresh);
      db = undefined;
      refreshId++;
      connection.close();
    };
  });

  $effect(() => {
    if (probeEnabled && page.url.searchParams.get("tap") === "1") void refresh();
  });
</script>

<svelte:head><title>通知の診断 | Rime</title></svelte:head>

<main>
  <h1>通知の診断</h1>
  <p>この端末の通知と確認の記録（直近 128 件、UTC）</p>
  {#if probeEnabled}
    <button type="button" onclick={showProbe} disabled={showing}>試験通知を出す</button>
    {#if page.url.searchParams.get("tap") === "1"}
      <p role="status">試験通知から開きました。</p>
    {/if}
  {/if}
  <div class="actions">
    <button type="button" onclick={refresh}>更新</button>
    <button type="button" onclick={copy} disabled={!output}>コピー</button>
  </div>
  <p role="status">{status}</p>
  {#if output}
    <pre aria-label="サービスワーカーの記録">{output}</pre>
  {/if}
</main>

<style>
  pre {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: text;
  }
</style>
