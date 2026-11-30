<script module lang="ts">
  declare const RIME_NOTIFICATION_PROBE: boolean;
</script>

<script lang="ts">
  import { onMount } from "svelte";
  import { Connection } from "../../lib/storage/connection.ts";
  import { WorkerDiagnostics } from "../../lib/worker/diagnostics.ts";

  const probe = RIME_NOTIFICATION_PROBE ? import("./NotificationProbe.svelte") : undefined;

  let output = $state("");
  let status = $state("");
  let db: Connection | undefined;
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
    const diagnostics = new WorkerDiagnostics(db);
    const failed = await diagnostics.readFailures();
    if (id !== refreshId) return;
    const failures = `診断の書き込み失敗 ${failed} 件`;
    try {
      const [events, registration] = await Promise.all([diagnostics.read(), workers()]);
      if (id !== refreshId) return;
      output = [
        ...registration,
        failures,
        "",
        ...events.map((row) => {
          const { at, event, attempt, job, count } = row;
          const variant =
            RIME_NOTIFICATION_PROBE && row.probeVariant !== undefined
              ? ` variant=${row.probeVariant.toUpperCase()}`
              : "";
          const landing =
            RIME_NOTIFICATION_PROBE && row.probeLanding !== undefined
              ? ` landing=${row.probeLanding}`
              : "";
          const fields = [
            ["instance", row.instance],
            ["source", row.source],
            ["route", row.route],
            ["notice", row.notice],
            ["result", row.result],
            ["http", row.http],
            ["durationMs", row.durationMs],
            ["controlled", row.controlled],
            ["uncontrolled", row.uncontrolled],
            ["lastAt", row.lastAt === undefined ? undefined : new Date(row.lastAt).toISOString()],
          ]
            .flatMap(([key, value]) => (value === undefined ? [] : [` ${key}=${value}`]))
            .join("");
          return `${new Date(at).toISOString()} ${attempt} ${event}${job === undefined ? "" : ` job=${job}`}${count === undefined ? "" : ` count=${count}`}${variant}${landing}${fields}`;
        }),
      ].join("\n");
      status = events.length === 0 ? "この端末に記録はありません。" : "";
    } catch {
      if (id === refreshId) {
        output = failures;
        status = "この端末の記録を読めませんでした。";
      }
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
    return () => {
      navigator.serviceWorker.removeEventListener("controllerchange", refresh);
      db = undefined;
      refreshId++;
      connection.close();
    };
  });
</script>

<svelte:head><title>通知の診断 | Rime</title></svelte:head>

<main>
  <h1>通知の診断</h1>
  <p>この端末の通知と確認の記録（直近 128 件、UTC）</p>
  {#if probe !== undefined}
    {#await probe then { default: NotificationProbe }}
      <NotificationProbe {refresh} />
    {/await}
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
