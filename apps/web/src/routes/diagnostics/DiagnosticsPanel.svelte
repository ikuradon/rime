<script module lang="ts">
  declare const RIME_NOTIFICATION_PROBE: boolean;
</script>

<script lang="ts">
  // 通知の診断の中身（docs/ui-sheets.md 1 章・3.5）。`/diagnostics` のページと、通知の設定から開くシート
  // （`/settings/notifications?sheet=diagnostics`）が同じ部品を使う。
  // - ページ（`landing`）: 今のまま。試験の通知の着地（`tap`・`variant`・`probe`）は、ページだけが `page.url` から
  //   読み、記録の後に消す（NotificationProbe）。
  // - シート（`sheet`）: 記録と試験の通知の操作を畳む。着地の問い合わせは読まない・消さない。
  // 試験の通知の操作は、今のとおり検証のビルド（`RIME_NOTIFICATION_PROBE`）だけで読み込む。
  import { onMount } from "svelte";
  import { Connection } from "../../lib/storage/connection.ts";
  import { WorkerDiagnostics } from "../../lib/worker/diagnostics.ts";

  let { sheet = false }: { sheet?: boolean } = $props();

  const probe = RIME_NOTIFICATION_PROBE ? import("./NotificationProbe.svelte") : undefined;

  let output = $state("");
  let status = $state("");
  let total = $state<number>();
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

  function line(row: Awaited<ReturnType<WorkerDiagnostics["read"]>>[number]): string {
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
      // R1d-2: 承認待ちの発見と案内、SW の実行の場。
      ["fence", row.fence],
      ["trigger", row.trigger],
      ["state", row.state],
      ["surface", row.surface],
      ["errorName", row.errorName],
      ["doc", row.doc],
      ["run", row.run],
    ]
      .flatMap(([key, value]) => (value === undefined ? [] : [` ${key}=${value}`]))
      .join("");
    return `${new Date(at).toISOString()} ${attempt} ${event}${job === undefined ? "" : ` job=${job}`}${count === undefined ? "" : ` count=${count}`}${variant}${landing}${fields}`;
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
      output = [...registration, failures, "", ...events.map((row) => line(row))].join("\n");
      total = events.length;
      status = events.length === 0 ? "この端末に記録はありません。" : "";
    } catch {
      if (id === refreshId) {
        output = failures;
        total = undefined;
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

{#if sheet}
  <p>この端末の通知と確認の記録（直近 128 件、UTC）。困ったときに、コピーして伝えてください。</p>
  <div class="tools">
    <button type="button" class="secondary small" onclick={refresh}>更新</button>
    <button type="button" class="secondary small" onclick={copy} disabled={!output}>
      コピー
    </button>
  </div>
  <p role="status">{status}</p>
  {#if output}
    <details class="fold">
      <summary>記録{total === undefined ? "" : ` ${total} 件`}</summary>
      <pre aria-label="サービスワーカーの記録">{output}</pre>
    </details>
  {/if}
  {#if probe !== undefined}
    <details class="fold probe">
      <summary>試験の通知（検証ビルドだけ）</summary>
      {#await probe then { default: NotificationProbe }}
        <NotificationProbe {refresh} landing={false} />
      {/await}
    </details>
  {/if}
{:else}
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
{/if}

<style>
  pre {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: text;
  }

  .tools {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin: 0 0 0.5rem;
  }

  .tools button {
    width: auto;
  }

  .fold {
    margin: 0 0 0.75rem;
    padding: 0.6rem 0.9rem;
    border: 1px solid var(--rule);
    border-radius: var(--radius);
    background: var(--card2);
  }

  .fold summary {
    cursor: pointer;
    font-weight: 600;
  }

  .fold.probe {
    border-style: dashed;
    border-color: var(--warn);
  }
</style>
