<script lang="ts">
  // シートの部品の試しのページ（docs/ui-sheets.md 6.1・6.3）。`VITE_RIME_UI_HARNESS=1` のビルドだけに入る。
  // ふだんのシート・ガードのシート・入力のあるシート・長い本文のシート・シートからシート・対象のあるシート。
  // ページの寿命は、実際のページと同じく、実際にルートを離れたときだけ終える（3.2）。
  import { onDestroy, onMount } from "svelte";
  import { afterNavigate, onNavigate } from "$app/navigation";
  import { resolve } from "$app/paths";
  import Sheet from "../../lib/ui/components/Sheet.svelte";
  import { createSheetController, type SheetGuard } from "../../lib/ui/sheet/controller.svelte.ts";
  import {
    autoNavigation,
    onAutoNavigationRelease,
    setPendingApprovals,
  } from "../../lib/ui/sheet/auto-navigation.svelte.ts";
  import Counted from "./Counted.svelte";
  import { harness, harnessHooks } from "./harness-state.svelte.ts";
  import { observeBusy, startHarnessWatcher, watch } from "./harness-watcher.svelte.ts";

  const TARGET = "0123456789abcdef";
  const KNOWN = new Set([TARGET]);

  const pageLifetime = new AbortController();
  function endLifetime(): void {
    if (pageLifetime.signal.aborted) return;
    pageLifetime.abort();
    harness.lifetimeAborts += 1;
  }
  afterNavigate(({ to }) => {
    if (to !== null && to.route.id !== "/ui-harness") endLifetime();
  });
  onDestroy(endLifetime);

  // 試しの長い操作（ガードのシート）。止めるのは、確かめの窓で決めたときと、ページを実際に離れたときだけ。
  type Op = {
    id: number;
    stage: "running" | "late" | "done" | "stopped";
    ticks: number;
    abortedAtStart: boolean;
  };
  let op = $state<Op | null>(null);
  let attempt: AbortController | undefined;
  let opSequence = 0;

  function startOp(): void {
    attempt?.abort();
    attempt = new AbortController();
    const signal = AbortSignal.any([pageLifetime.signal, attempt.signal]);
    opSequence += 1;
    const id = opSequence;
    op = { id, stage: "running", ticks: 0, abortedAtStart: signal.aborted };
    const timer = setInterval(() => {
      if (op?.id === id && !signal.aborted) op.ticks += 1;
    }, 100);
    signal.addEventListener("abort", () => {
      clearInterval(timer);
    });
  }

  function stopOp(): void {
    attempt?.abort();
    if (op !== null) op.stage = "stopped";
  }

  function advanceLater(): void {
    const id = op?.id;
    setTimeout(() => {
      if (op?.id === id && op?.stage === "running") op.stage = "late";
    }, 1000);
  }

  const guard = $derived<SheetGuard | null>(
    op === null || (op.stage !== "running" && op.stage !== "late")
      ? null
      : op.stage === "running"
        ? {
            stage: "running",
            reason: "操作中は、下に引いても外を押しても閉じません。",
            closeLabel: "中止",
            title: "試しの操作を中止しますか？",
            body: "中止すると、この操作は続けられません。",
            stay: "操作を続ける",
            leave: "中止して閉じる",
            protectLeave: true,
            stop: stopOp,
          }
        : {
            stage: "late",
            reason: "操作中は、下に引いても外を押しても閉じません。",
            closeLabel: "閉じる…",
            title: "閉じますか？",
            body: "閉じても、この画面を開いている間は操作を続けます。結果はこの画面の上に出ます。",
            stay: "シートに戻る",
            leave: "閉じる",
            protectLeave: true,
          },
  );

  // 起動と一覧の読み込みの試し（3.3）: 読み終えるまでは `sheet=target` を消さない。
  let listLoaded = $state(false);
  let listTimer: ReturnType<typeof setTimeout> | undefined;
  function loadList(delay: number): void {
    clearTimeout(listTimer);
    listLoaded = false;
    listTimer = setTimeout(() => {
      listLoaded = true;
    }, delay);
  }
  onMount(() => {
    loadList(600);
    const stopRecheck = onAutoNavigationRelease(() => {
      harness.rechecks += 1;
    });
    return () => {
      clearTimeout(listTimer);
      stopRecheck();
    };
  });

  const sheets = createSheetController({
    path: "/ui-harness",
    kinds: {
      plain: {},
      guard: {},
      input: {},
      long: {},
      target: { params: { t: /^[0-9a-f]{16}$/u } },
    },
    guard: () => guard,
    available: (target) => {
      if (target.kind !== "target") return "ok";
      if (!listLoaded) return "pending";
      return KNOWN.has(target.params["t"] ?? "") ? "ok" : "missing";
    },
  });

  observeBusy(() => sheets.busy);

  // 拒否した戻るの積み直し（ガードのシートの URL への浅い goto）を、試験が外すまで止める。止めている間、
  // 制御は `restacking` のまま（URL はもう積み直してあり、確かめの窓はまだ出ない）。
  let restackGate: PromiseWithResolvers<void> | undefined;
  const hooks = harnessHooks();
  hooks["pauseRestack"] = () => {
    restackGate = Promise.withResolvers<void>();
  };
  hooks["resumeRestack"] = () => {
    restackGate?.resolve();
    restackGate = undefined;
  };
  onNavigate(async (navigation) => {
    const gate = restackGate;
    if (gate === undefined || navigation.type !== "goto") return;
    if (navigation.to?.url.searchParams.get("sheet") !== "guard") return;
    await gate.promise;
  });

  let stopWatcher: (() => void) | undefined;
  onDestroy(() => {
    stopWatcher?.();
  });

  const filler = Array.from({ length: 40 }, (_, index) => index + 1);
</script>

<main>
  <h1>シートの試し</h1>
  {#if sheets.pageNotice !== null}
    <p class="notice" role="status">{sheets.pageNotice}</p>
  {/if}
  <div class="actions">
    <button type="button" onclick={() => void sheets.open("plain")}>ふだんのシート</button>
    <button type="button" onclick={() => void sheets.open("guard")}>ガードのシート</button>
    <button type="button" onclick={() => void sheets.open("input")}>入力のあるシート</button>
    <button type="button" onclick={() => void sheets.open("long")}>長い本文のシート</button>
    <button type="button" onclick={() => void sheets.open("target", { t: TARGET })}>
      対象のあるシート
    </button>
    <button
      type="button"
      class="secondary"
      onclick={() => {
        setPendingApprovals({
          count: 1,
          query: `account=${"a".repeat(64)}&job=${"c".repeat(64)}&deadline=4102444800000`,
        });
      }}
    >
      承認待ちを置く（試し）
    </button>
  </div>
  <div class="actions">
    <button type="button" class="secondary" onclick={() => loadList(3000)}>
      一覧を読み直す（3 秒）
    </button>
    <button
      type="button"
      class="secondary"
      onclick={() => void sheets.open("plain", { unexpected: "demo-input" })}
    >
      引数の違うシート（試し）
    </button>
    <button type="button" class="secondary" onclick={() => void sheets.open("connect")}>
      表に無いシート（試し）
    </button>
    <button
      type="button"
      class="secondary"
      onclick={() => void sheets.open("target", { t: "secret-value" })}
    >
      形の違う対象（試し）
    </button>
  </div>
  <div class="actions">
    <button
      type="button"
      class="secondary"
      onclick={() => {
        stopWatcher ??= startHarnessWatcher();
      }}
    >
      本物の見張りを始める（試し）
    </button>
  </div>
  <p><a href={resolve("/ui-harness/other")}>別のルートへ</a></p>
  <p>
    <a href={resolve(`/ui-harness?sheet=target&t=${TARGET}`)}>対象のあるシート（URL のリンク）</a>
  </p>
  <dl class="harness-status">
    <dt>ページの寿命の中止</dt>
    <dd data-testid="lifetime">{harness.lifetimeAborts}</dd>
    <dt>シートの中身</dt>
    <dd data-testid="mounts">{harness.mounts}/{harness.unmounts}</dd>
    <dt>操作</dt>
    <dd data-testid="op">
      {#if op === null}なし{:else}{op.id}
        {op.stage}
        {op.ticks > 0 ? "動いています" : "待っています"}
        {op.abortedAtStart ? "中止済みの signal" : "有効な signal"}{/if}
    </dd>
    <dt>操作の回数</dt>
    <dd data-testid="ticks">{op?.ticks ?? 0}</dd>
    <dt>自動遷移</dt>
    <dd data-testid="hold">{autoNavigation.holds > 0 ? "止めています" : "止めていません"}</dd>
    <dt>本物の見張り</dt>
    <dd data-testid="watcher">{watch.running ? "動いています" : "止まっています"}</dd>
    <dt>照合の問い合わせ</dt>
    <dd data-testid="outcome-requests">{watch.requests}</dd>
    <dt>照合を評価したときの制御</dt>
    <dd data-testid="outcome-evaluated">{watch.evaluated}</dd>
    <dt>見直し</dt>
    <dd data-testid="rechecks">{harness.rechecks}</dd>
    <dt>制御</dt>
    <dd data-testid="busy">{sheets.busy}</dd>
  </dl>
  {#each filler as line (line)}
    <p class="muted">試しの本文 {line}。後ろのページのスクロールの位置を確かめるための行です。</p>
    {#if line === 20}
      <button type="button" onclick={() => void sheets.open("plain")}>ふだんのシート（下）</button>
    {/if}
  {/each}
</main>

{#if sheets.sheet?.kind === "plain"}
  <Sheet controller={sheets} title="ふだんのシート">
    <Counted>
      <p>五つのどの手段でも、そのまま閉じます。</p>
      <button type="button" class="secondary" onclick={() => void sheets.switchTo("long")}>
        長い本文のシートへ
      </button>
    </Counted>
    {#snippet footer()}
      <button
        type="button"
        onclick={() => {
          sheets.requestClose("close");
        }}
      >
        完了
      </button>
    {/snippet}
  </Sheet>
{:else if sheets.sheet?.kind === "guard"}
  <Sheet controller={sheets} title="ガードのシート">
    <Counted>
      <p>「始める」を押すと、閉じない状態（ガード）になります。</p>
      <div class="actions">
        <button type="button" onclick={startOp}>始める</button>
        <button
          type="button"
          class="secondary"
          onclick={() => {
            if (op?.stage === "running") op.stage = "late";
          }}
        >
          段階を進める
        </button>
        <button type="button" class="secondary" onclick={advanceLater}>1 秒後に段階を進める</button>
        <button
          type="button"
          class="secondary"
          onclick={() => {
            if (op !== null) op.stage = "done";
          }}
        >
          終える
        </button>
        <button
          type="button"
          class="danger"
          onclick={() => {
            sheets.requestClose("stop");
          }}
        >
          中止する
        </button>
      </div>
      <p><a href={resolve("/ui-harness/other")}>シートの中のリンク（別のルート）</a></p>
      {#if op?.stage === "stopped"}<p role="status">試しの操作を中止しました。</p>{/if}
    </Counted>
  </Sheet>
{:else if sheets.sheet?.kind === "input"}
  <Sheet controller={sheets} title="入力のあるシート">
    <Counted>
      <label for="harness-name">名前</label>
      <input id="harness-name" type="text" autocomplete="off" />
      <label for="harness-note">メモ</label>
      <textarea id="harness-note" rows="4"></textarea>
    </Counted>
    {#snippet footer()}
      <button type="button" data-testid="input-submit">送る</button>
    {/snippet}
  </Sheet>
{:else if sheets.sheet?.kind === "long"}
  <Sheet controller={sheets} title="長い本文のシート">
    <Counted>
      {#each filler as line (line)}
        <p>長い本文 {line}。本文だけがスクロールし、見出しと下のボタンは動きません。</p>
      {/each}
    </Counted>
    {#snippet footer()}
      <button
        type="button"
        onclick={() => {
          sheets.requestClose("close");
        }}
      >
        閉じる
      </button>
    {/snippet}
  </Sheet>
{:else if sheets.sheet?.kind === "target"}
  <Sheet controller={sheets} title="対象のあるシート">
    <Counted>
      <p>対象 {sheets.sheet.params["t"]} を開きました。</p>
    </Counted>
  </Sheet>
{/if}

<style>
  .harness-status {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 0.2rem 1rem;
  }
</style>
