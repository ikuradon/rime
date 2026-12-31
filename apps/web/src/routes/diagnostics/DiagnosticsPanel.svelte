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
  // B1: IndexedDB that never answers. The SW lines and the stall journal (localStorage) need no IndexedDB.
  import {
    buildId,
    failureReason,
    hiddenPageRows,
    isKept,
    isStorageStalled,
    loadWriteMarks,
    readStallJournal,
    stallRow,
    type DiagnosticFailureDetails,
    type DiagnosticFailureSummary,
  } from "../../lib/storage/index.ts";
  import { READ_STALLED_NOTICE } from "../../lib/ui/storage-stall.ts";
  import { buildLabel, markRowFields, writeMarkLines } from "./write-mark-lines.ts";

  let { sheet = false }: { sheet?: boolean } = $props();

  const probe = RIME_NOTIFICATION_PROBE ? import("./NotificationProbe.svelte") : undefined;

  // The panel is never blank (B1): the SW lines do not wait for IndexedDB.
  // t511: whoever holds or held storage comes first.
  let holderLines = $state<string[]>([]);
  let workerLines = $state<string[]>([]);
  let journal = $state<string[]>([]);
  let hiddenPages = $state<string[]>([]);
  let failures = $state<string[]>([]);
  let records = $state<string[]>([]);
  let keptRecords = $state<string[]>([]);
  /** t580: the rows of the last reading that worked and its time. A later one that fails keeps them, and says so. */
  let lastRows: Awaited<ReturnType<WorkerDiagnostics["read"]>> = [];
  let lastAt = 0;
  let old = $state("");
  const output = $derived(
    [
      `アプリの版 ${buildLabel(buildId())}`,
      ...holderLines,
      ...workerLines,
      ...failures,
      ...journal,
      ...section("記録へまだ写していない、前の画面（UTC）", hiddenPages),
      ...(old === "" ? [] : ["", old]),
      ...section("失敗と停止の記録（UTC）", keptRecords),
      ...section("記録（UTC）", records),
    ].join("\n"),
  );
  let status = $state("");
  let total = $state<number>();
  let db: Connection | undefined;
  let refreshId = 0;
  /** While the ring is being read: the seconds so far are shown, and after this long, that it does not answer. */
  const LOADING_STALLED_S = 6;
  let loading: ReturnType<typeof setInterval> | undefined;

  function section(title: string, lines: string[]): string[] {
    return lines.length > 0 ? ["", title, ...lines] : [];
  }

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

  // oxlint-disable-next-line eslint/max-lines-per-function -- one entry per stored field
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
      // B1: an unsettled transaction (storage-stalled).
      ["op", row.op],
      ["mode", row.mode],
      ["stores", row.stores],
      ["abortMs", row.abortMs],
      // B1: a SW event's start and end, and the transactions it left open in the main database.
      ["swEvent", row.swEvent],
      // t534: 隠れた・置き換えられた画面（page-hidden）が、戻る/進むのキャッシュに残りうるか。
      ["persisted", row.persisted],
      ["pending", row.pending],
      // t480: those transactions by mode, store names and age in ms, oldest first.
      ["txs", row.txs],
      ...markRowFields(row),
      // t511: ビルド・通知の許可・購読の変化。
      ["permission", row.permission],
      ["subscription", row.subscription],
      ["build", row.build === undefined ? undefined : buildLabel(row.build)],
    ]
      .flatMap(([key, value]) => (value === undefined ? [] : [` ${key}=${value}`]))
      .join("");
    return `${new Date(at).toISOString()} ${attempt} ${event}${job === undefined ? "" : ` job=${job}`}${count === undefined ? "" : ` count=${count}`}${variant}${landing}${fields}`;
  }

  function iso(at: number | undefined): string {
    return at === undefined ? "-" : new Date(at).toISOString();
  }

  function failureLine(label: string, summary: DiagnosticFailureSummary): string {
    return `  ${label} ${summary.count} 件 first=${iso(summary.firstAt)} last=${iso(summary.lastAt)} event=${summary.event ?? "-"} error=${summary.error ?? "-"}`;
  }

  function failureLines({
    persisted,
    unpersisted,
    unconfirmed,
  }: DiagnosticFailureDetails): string[] {
    const count = (persisted?.count ?? 0) + unpersisted.count;
    const reason =
      count === 0 ? "" : `（理由: ${failureReason(persisted?.error ?? unpersisted.error)}）`;
    const head =
      persisted === undefined
        ? `診断の書き込み失敗 ${unpersisted.count} 件以上（保存した件数を読めませんでした）${reason}`
        : `診断の書き込み失敗 ${count} 件${reason}`;
    return [
      head,
      ...(persisted !== undefined && persisted.count > 0
        ? [failureLine("保存済み", persisted)]
        : []),
      ...(unpersisted.count > 0 ? [failureLine("未保存", unpersisted)] : []),
      // B1: timed-out writes whose outcome is not known yet (not counted as failures).
      ...(unconfirmed.count > 0 ? [failureLine("未確認（時間切れ）", unconfirmed)] : []),
    ];
  }

  function journalLines(): string[] {
    const entries = readStallJournal();
    if (entries.length === 0) return [];
    return [
      `保存の応答待ち ${entries.length} 件（3 秒を超えた処理）`,
      ...entries.map((entry) => {
        const { doc, op, mode, stores, abortMs, durationMs, result } = stallRow(entry);
        return `  ${iso(entry.startedAt)} storage-stalled op=${op} mode=${mode} stores=${stores} abortMs=${abortMs ?? "-"} durationMs=${durationMs ?? "-"} result=${result} doc=${doc}${entry.count === undefined ? "" : ` count=${entry.count} last=${iso(entry.lastStartedAt)}`}${entry.copied === true ? " copied" : ""}`;
      }),
    ];
  }

  function stopLoading(): void {
    clearInterval(loading);
    loading = undefined;
  }

  function startLoading(id: number): void {
    stopLoading();
    const started = performance.now();
    const show = (): void => {
      if (id !== refreshId) return;
      const seconds = Math.floor((performance.now() - started) / 1000);
      status =
        seconds < LOADING_STALLED_S
          ? `記録を読み込み中 ${seconds} 秒`
          : `記録の読み込みが ${seconds} 秒応答しません。${READ_STALLED_NOTICE}`;
    };
    show();
    loading = setInterval(show, 1000);
  }

  function showRows(uncopied: typeof lastRows): void {
    records = lastRows.filter((row) => !isKept(row)).map((row) => line(row));
    keptRecords = lastRows.filter((row) => isKept(row)).map((row) => line(row));
    const copied = new Set(lastRows.map(({ attempt }) => attempt));
    hiddenPages = uncopied.filter(({ attempt }) => !copied.has(attempt)).map((row) => line(row));
  }

  async function refresh(): Promise<void> {
    if (db === undefined) return;
    const id = ++refreshId;
    const diagnostics = new WorkerDiagnostics(db);
    journal = journalLines();
    // t534: 診断のデータベースが応答しなくても出す。読む前に控えを取るので、読む間に写された行も抜けない。
    const uncopied = hiddenPageRows();
    const startedAt = Date.now();
    hiddenPages = uncopied.map((row) => line(row));
    startLoading(id);
    void (async () => {
      const lines = await workers();
      if (id === refreshId) workerLines = lines;
    })();
    const [details, events, marks] = await Promise.allSettled([
      diagnostics.readFailureDetails(),
      diagnostics.read(),
      loadWriteMarks(),
    ]);
    if (id !== refreshId) return;
    stopLoading();
    journal = journalLines();
    if (events.status === "fulfilled") {
      lastRows = events.value;
      lastAt = startedAt;
    }
    holderLines = writeMarkLines(
      marks.status === "fulfilled" ? marks.value : [],
      lastRows,
      Date.now(),
    );
    if (details.status === "fulfilled") failures = failureLines(details.value);
    showRows(uncopied);
    old = "";
    if (events.status === "fulfilled") {
      total = lastRows.length;
      status = total === 0 ? "この端末に記録はありません。" : "";
      return;
    }
    const reason = isStorageStalled(events.reason) ? READ_STALLED_NOTICE : "";
    if (lastRows.length === 0) {
      total = undefined;
      status = `この端末の記録を読めませんでした。${reason}`;
    } else {
      const at = iso(lastAt).slice(0, 19).replace("T", " ");
      old = `この端末の記録をもう一度読めませんでした。下の記録は、${at}（UTC）に読んだものです。${reason}`;
      status = old;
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
      stopLoading();
      connection.close();
    };
  });
</script>

{#if sheet}
  <p>この端末の通知と確認の記録（UTC）。困ったときに、コピーして伝えてください。</p>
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
  <p>この端末の通知と確認の記録（UTC）</p>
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
