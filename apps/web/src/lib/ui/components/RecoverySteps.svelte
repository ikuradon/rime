<script lang="ts">
  // oxlint-disable import/max-dependencies -- The steps join the device list, its revocation sheet and the saved answer.
  // 復旧の続き（docs/architecture.md 4.7）: 失くした端末の失効 → 新しいキット → 残りの準備を、一つずつ進める。
  // 失効を先にするのは、失効させるまで、失くした端末が署名・承認も、このブラウザの失効もできるため。後の段は、
  // 先の段の答えが出るまで開かない。どの段かは一覧と保存した答えから決めるので、開き直しても続きから始まる。
  import type { DeviceInfo, DeviceList } from "@rime/api-types";
  import { onMount, untrack } from "svelte";
  import { resolve } from "$app/paths";
  import { kitOrigin } from "../../account/recovery-runtime.ts";
  import { unsupportedReason } from "../../platform/requirements.ts";
  import {
    answerRecovery,
    isStorageStalled,
    recoveryFollowup,
    type RecoveryFollowup,
  } from "../../storage/index.ts";
  import { app } from "../app.svelte.ts";
  import { DEVICE_PARAM, DEVICE_SENDING_GUARD, devicePrefix } from "../device-sheets.ts";
  import { DeviceRevocation } from "../device-revocation.svelte.ts";
  import { deviceFacts, kitGraceMessage } from "../devices.ts";
  import { describeError } from "../messages.ts";
  import {
    activeKeys,
    addedAfter,
    handedOver,
    hasKit,
    liveOthers,
    otherBrowsers,
    pendingBefore,
    revokedAfter,
    sameDevices,
  } from "../recovery-steps.ts";
  import { LIST_OLD, LIST_READING, ListReading } from "../list-reading.svelte.ts";
  import { storageWatchdog, within } from "../storage-stall.ts";
  import { ignore, sleep } from "../time.ts";
  import { afterStartup } from "../sheet/availability.ts";
  import { createSheetController } from "../sheet/controller.svelte.ts";
  import DeviceDetailSheet from "./DeviceDetailSheet.svelte";
  import DeviceRevoked from "./DeviceRevoked.svelte";
  import DiagnosticsLink from "./DiagnosticsLink.svelte";
  import Starting from "./Starting.svelte";
  import Steps, { type Step, type StepState } from "./Steps.svelte";

  const tab = unsupportedReason(globalThis) === "install";
  const LIST_UNREAD =
    "端末の一覧を読めませんでした。失くした端末が今も有効かどうかは、確かめられていません。";

  /** 保存が応答しない。書き込みは後から済むこともあるので、保存していないとは言わない。 */
  const ANSWER_STALLED =
    "この端末の保存が応答しません。答えを保存できたかは確認できていません。この画面では、このまま次へ進めます。保存できていなければ、次に開いたときにもう一度たずねます。";

  /** 許可が渡ったかを確かめ直す間隔と、一回の確かめを待つ上限。 */
  const HANDOVER_RETRY_MS = 5000;
  const HANDOVER_WAIT_MS = 30_000;

  /** 保存した答えの読み取り。失効と問いはこれを待たない（読めるまでは、まだ答えていないとみなす）。 */
  let savedAnswer: Promise<RecoveryFollowup | undefined> | undefined;
  /** 答えた（保存してあるか、保存が応答しないまま、この画面だけで次へ進んだ）。 */
  let answered = $state(false);
  let failure = $state("");
  let changed = $state(false);
  let busy = $state(false);
  /** 一覧をいつ読めたか。読み直しを待つ間も失効はできる（`busy` にしない）。 */
  const reading = new ListReading();
  /** 「失くした端末はない」を押して、一覧を待っている。失くした端末を選んだら取り下げる。 */
  let answering = $state(false);
  const message = $state({ error: "", notice: "" });
  const life = new AbortController();

  const list = $derived(app.list);
  const self = $derived(app.account?.key.publicKey ?? "");
  const now = $derived.by(() => {
    void reading.clock;
    return app.account?.api.now() ?? 0;
  });
  const others = $derived(list === undefined ? [] : liveOthers(list, self, now));
  const revoked = $derived(list === undefined ? [] : revokedAfter(list, self));
  /** 失効した端末か、失効の手続きに入ったキットがもうある。問いと答えは「ほかには」にする。 */
  const some = $derived(
    revoked.length > 0 || others.some((device) => device.state === "revocation_pending"),
  );
  const stale = $derived(reading.stale);
  const kit = $derived(list !== undefined && hasKit(list));
  const current = $derived(answered ? (kit ? 3 : 2) : 1);
  const added = $derived(list === undefined ? [] : addedAfter(list, self));
  /** 最後の段で、このタブの後にブラウザが加わった。許可が渡っていれば、残るのはこのタブの端末の失効だけ。 */
  const joined = $derived(tab && current === 3 && added.length > 0 ? list : undefined);
  /** 許可が渡ったことを、権限ログを読んで確かめた、有効な端末とキットの組。読めなければ捨てる。 */
  let verified = $state<string>();
  /** 確かめた組が、今の一覧の組と同じ。違えば、確かめ直すまで失効を勧めず、名前も出さない。 */
  const handed = $derived(joined !== undefined && !stale && activeKeys(joined) === verified);

  function progress(step: number): StepState {
    return step < current ? "done" : step === current ? "now" : "todo";
  }

  const steps = $derived<Step[]>([
    {
      title: "失くした端末を失効させる",
      detail: "失効させるまで、失くした端末は署名も承認もできます",
      state: progress(1),
    },
    {
      title: "新しい復旧キットを作る",
      detail: "使ったキットは失効したので、もう使えません",
      state: progress(2),
    },
    {
      title: tab ? "ホーム画面の Rime を使えるようにする" : "このブラウザで使えるようにする",
      detail: tab ? "このタブでは署名と通知を使えません" : "通知と、つないだアプリを確かめます",
      state: progress(3),
    },
  ]);

  onMount(() => {
    void app.init();
    if (reading.inherited !== undefined) void reading.reload();
    return () => {
      life.abort();
    };
  });

  $effect(() => {
    const rt = app.phase === "ready" ? app.account?.rt : undefined;
    if (rt === undefined || life.signal.aborted) return;
    const saved = recoveryFollowup(rt.db, rt.origin);
    savedAnswer = saved;
    void untrack(async () => {
      try {
        if ((await saved)?.answered === true) answered = true;
      } catch (cause) {
        failure = describeError(cause);
      }
    });
  });

  // このタブの端末の失効は、許可が渡ったと確かめてから勧める（t549）。一覧が新しくなるたびに確かめ直す。
  $effect(() => {
    const roster = stale ? undefined : joined;
    if (roster === undefined) {
      verified = undefined;
      return;
    }
    const watch = new AbortController();
    void untrack(() => confirmHandover(roster, watch.signal)).catch(ignore);
    return () => {
      watch.abort();
    };
  });

  async function confirmHandover(roster: DeviceList, signal: AbortSignal): Promise<void> {
    /* oxlint-disable eslint/no-await-in-loop -- One check at a time. */
    while (!signal.aborted) {
      const check = app
        .refreshMembership()
        .then((members) => members !== undefined && handedOver(roster, self, members));
      const confirmed = await within(check, HANDOVER_WAIT_MS, false);
      if (signal.aborted) return;
      verified = confirmed ? activeKeys(roster) : undefined;
      if (confirmed) return;
      await sleep(HANDOVER_RETRY_MS, signal);
    }
    /* oxlint-enable eslint/no-await-in-loop */
  }

  // ほかに有効な端末もキットも無ければ、たずねることが無い。失効の送信の間（`busy`）は待ち、終わったら改めて見る。
  // 保存に失敗しても繰り返さないよう、一つの一覧につき一度だけ試す（その後は「ほかにはない」か、次の一覧で）。
  let tried: DeviceList | undefined;
  $effect(() => {
    if (busy || answered || stale || list === undefined || others.length > 0) return;
    if (list === tried) return;
    tried = list;
    // 失効の結果の文（`message`）は消さない。
    untrack(() => void exclusive(save));
  });

  async function save(): Promise<void> {
    failure = "";
    try {
      answered = await storageWatchdog(store());
      if (!answered) failure = "答えを保存できませんでした。このページを読み込み直してください。";
    } catch (cause) {
      answered = isStorageStalled(cause);
      failure = answered ? ANSWER_STALLED : describeError(cause);
    }
  }

  async function store(): Promise<boolean> {
    const db = app.account?.rt.db;
    const followup = await savedAnswer;
    // 保存した答えの読み取りを待つ間に離れたときも、保存しない。
    if (db === undefined || followup === undefined || life.signal.aborted) return false;
    return followup.answered || answerRecovery(db, followup);
  }

  async function exclusive(action: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      await action();
    } catch (cause) {
      const text = describeError(cause);
      if (sheets.sheet === null) failure = text;
      else message.error = text;
    } finally {
      busy = false;
    }
  }

  function run(action: () => Promise<void>): Promise<void> {
    if (busy) return Promise.resolve();
    message.error = "";
    message.notice = "";
    failure = "";
    return exclusive(action);
  }

  /** 答えは、見ている一覧の端末についてのもの。読み直した一覧が違えば、もう一度見てもらう。 */
  async function nothingLost(): Promise<void> {
    const shown = others;
    changed = false;
    failure = "";
    answering = true;
    const read = await reading.reload();
    // ページを離れた後に届いた一覧は、利用者が見ていない。
    const kept = answering && sheets.sheet === null && !life.signal.aborted;
    answering = false;
    if (!read || !kept) return;
    if (sameDevices(shown, others)) await run(save);
    else changed = true;
  }

  const sheets = createSheetController({
    path: "/recover",
    kinds: { device: { params: { d: DEVICE_PARAM } } },
    guard: () => (revocation.sending ? DEVICE_SENDING_GUARD : null),
    available: (target) => {
      const started = afterStartup(app.phase);
      if (started !== "ok") return started;
      const prefix = target.params["d"] ?? "";
      const matches = app.list?.devices.filter(({ device_key: key }) => key.startsWith(prefix));
      // この端末自身のシートは、ここでは開かない（失くした端末ではない）。
      return matches?.length === 1 && matches[0]?.device_key !== self ? "ok" : "missing";
    },
  });
  const selected = $derived.by(() => {
    const prefix = sheets.sheet?.params["d"];
    return prefix === undefined
      ? undefined
      : list?.devices.find((device) => device.device_key.startsWith(prefix));
  });
  const revocation = new DeviceRevocation({
    sheets: () => sheets,
    selected: () => selected,
    detail: () => selected,
    life: () => life,
    busy: () => busy,
    run,
    message,
  });

  function open(device: DeviceInfo): void {
    message.error = "";
    message.notice = "";
    changed = false;
    answering = false;
    void sheets.open("device", { d: devicePrefix(device) });
  }

  function when(seconds: number): string {
    return new Date(seconds * 1000).toLocaleString("ja-JP");
  }
</script>

{#if app.phase === "loading"}
  <Starting />
{:else if app.phase === "revoked"}
  <DeviceRevoked />
{:else if app.phase !== "ready" || list === undefined}
  <p class="error" role="alert">
    {LIST_UNREAD}{app.phase === "failed" ? app.failure : ""}
  </p>
  {#if app.phase === "failed"}<DiagnosticsLink />{/if}
  <div class="actions">
    <button type="button" onclick={() => location.reload()}>もう一度読む</button>
  </div>
{:else}
  <p>
    続けて、次の 3 つを順に済ませてください。途中で閉じても、このページを開けば続きから始まります。
  </p>
  <Steps {steps} label="復旧の続き" />
  {#if failure}<p class="error" role="alert">{failure}</p>{/if}
  {#if selected === undefined && message.error}
    <!-- 送信の後に対象が一覧から外れてシートが閉じても、失敗の文を残す。 -->
    <p class="error" role="alert">{message.error}</p>
  {/if}
  {#if reading.refreshing && (stale || !answering)}
    <p role="status">{LIST_READING}</p>
  {/if}
  {#if stale && (reading.unread || reading.readAt !== undefined)}
    <p class="warning" role="alert">
      {reading.unread ? LIST_UNREAD : LIST_OLD}
    </p>
    <div class="actions">
      <button
        type="button"
        class="secondary"
        disabled={busy || reading.refreshing}
        onclick={() => void reading.reload()}
      >
        もう一度読む
      </button>
    </div>
  {/if}
  {#if revoked.length > 0}
    <section class="notice" aria-label="失効した端末">
      {#each revoked as device (device.device_key)}
        <p role="status">
          「{device.name}」は {when(device.at)} に失効しました。その端末は、それから署名も承認もできません。
        </p>
      {/each}
      <p>
        それまでに済ませた署名、許可、つないだアプリ、その端末が追加した端末は残ります。その端末に保存済みの内容は、見られることがあります。
      </p>
    </section>
  {/if}

  {#if current === 1 && others.length === 0 && (busy || stale)}
    <!-- たずねることがあるかは、一覧を読めてから決まる。読めていないことは、上の文が言う。 -->
    {#if !stale}<p role="status">確認しています…</p>{/if}
  {:else if current === 1}
    <section aria-labelledby="lost-title">
      <h2 class="section" id="lost-title">
        {some ? "ほかにも失くした端末はありますか？" : "失くした端末はどれですか？"}
      </h2>
      <p>
        失効させるまで、失くした端末は署名も承認もでき、このブラウザを失効させることもできます。先にこれを済ませてください。
      </p>
      {#if changed}
        <p class="warning" role="alert">端末の一覧が変わりました。もう一度確かめてください。</p>
      {/if}
      <ul class="plain lost">
        {#each others as device (device.device_key)}
          {@const grace = kitGraceMessage(device, now, pendingBefore(device, list, self))}
          <li class="card">
            <b>{device.name}</b>
            <p class="muted">
              {deviceFacts(device)}
            </p>
            {#if device.kind === "recovery_kit"}
              <p>
                復旧キットはすぐには失効しません。{device.state === "revocation_pending"
                  ? "失効の期限までは"
                  : "失効させても 72 時間は"}使え、その間は、キットを持っている人が失効を取り消せます。
              </p>
            {/if}
            {#if grace !== undefined}<p class="warning">{grace}</p>{/if}
            <button type="button" class="secondary" disabled={busy} onclick={() => open(device)}>
              {device.state === "revocation_pending"
                ? "このキットの詳細を見る"
                : device.kind === "recovery_kit"
                  ? "このキットを失くした"
                  : "この端末を失くした"}
            </button>
          </li>
        {/each}
      </ul>
      {#if !stale}
        <div class="actions">
          <!-- どちらの答えへも誘わないよう、端末ごとのボタンと同じ見た目にする。 -->
          <button
            type="button"
            class="secondary"
            disabled={busy || reading.refreshing}
            onclick={() => nothingLost()}
          >
            {some ? "ほかにはない" : "失くした端末はない（すべて手元にある）"}
          </button>
        </div>
        {#if reading.refreshing && answering}<p role="status">{LIST_READING}</p>{/if}
      {/if}
    </section>
  {:else if current === 2}
    <section aria-labelledby="kit-title">
      <h2 class="section" id="kit-title">新しい復旧キットを作ってください</h2>
      <p>
        復旧に使ったキットは失効しました。キットのページで「復旧済みのブラウザで新しいキットを作成」を選び、ファイルを安全な場所に保管してください。終わったら、この画面に戻ってください。
      </p>
      <p>
        <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- 別オリジン（復旧キットのページ） -->
        <a class="button" href={kitOrigin} target="_blank" rel="noopener noreferrer">
          キットのページを開く
        </a>
      </p>
    </section>
  {:else if tab}
    {#if joined !== undefined && !handed}
      <section aria-labelledby="rest-title">
        <h2 class="section" id="rest-title">このタブを開いたままにしてください</h2>
        <p role="status">
          ほかの有効な端末とキットのすべてに、アプリの許可が渡ったことを、まだ確かめられていません。確かめられるまで、このタブを閉じず、このタブの端末を失効させないでください。先に失効させると、許可を渡せる端末が無くなることがあります。
        </p>
      </section>
    {:else if joined !== undefined}
      <section aria-labelledby="rest-title">
        <h2 class="section" id="rest-title">このタブの端末を失効させてください</h2>
        <p>
          {added
            .map(({ name }) => `「${name}」`)
            .join("")}が読めるように、アプリの許可を渡しました。ホーム画面の Rime
          がこの中にあれば、それを開き、「アプリの許可が届くのを待っています」と出ていなければ、「端末」でこのタブの端末（このタブの「端末」で「この端末」と出る端末）を失効させると、復旧は終わりです。
        </p>
        <p>
          ホーム画面の Rime がこの中に無ければ、失効させる前に、このタブから<a
            href={resolve("/devices?sheet=add")}
          >
            端末を追加する
          </a>でホーム画面の Rime を加えてください。
        </p>
        <p><a href={resolve("/devices")}>端末の一覧で、この端末の名前を確かめる</a></p>
      </section>
    {:else}
      <section aria-labelledby="rest-title">
        <h2 class="section" id="rest-title">ホーム画面の Rime を追加してください</h2>
        <p>
          Safari の共有ボタンから「ホーム画面に追加」を選び、ホーム画面の Rime
          で「この端末を追加してもらう」を押して招待コードを作ります。そのコードを、このタブの「端末を追加する」に貼り付けてください。追加した後も、復旧が終わるまで、このタブを閉じないでください。
        </p>
        <p>
          ホーム画面にもう Rime
          のアイコンがあるときは、追加するときに名前を変えると見分けられます。開くのは、新しく追加したほうです。
        </p>
        <p><a class="button" href={resolve("/devices?sheet=add")}>端末を追加する</a></p>
        {#if list !== undefined && otherBrowsers(list, self).length > 0}
          <!-- 前からあるブラウザが今も動くかは分からないので、このタブからは失効を勧めない。開けることが証拠になる。 -->
          <p>
            ホーム画面の Rime がもう端末の一覧にあって署名もできるなら、追加は要りません。その Rime
            の「端末」で、このタブの端末（このタブの「端末」で「この端末」と出る端末）を失効させると、復旧は終わりです。許可が届くのを待っているなら、届くまでこのタブを開いたままにしてください。
          </p>
          <p><a href={resolve("/devices")}>端末の一覧で、この端末の名前を確かめる</a></p>
        {/if}
      </section>
    {/if}
  {:else if app.push === "granted"}
    <section aria-labelledby="rest-title">
      <h2 class="section" id="rest-title">つないだアプリを確かめてください</h2>
      <p>
        このブラウザで、署名の確認を受け取れます。失くした端末がつないだアプリも残っているので、見覚えのないアプリは切断してください。
      </p>
      <p><a class="button" href={resolve("/clients")}>つないだアプリを見る</a></p>
    </section>
  {:else}
    <section aria-labelledby="rest-title">
      <h2 class="section" id="rest-title">通知を有効にしてください</h2>
      <p>署名の確認をこのブラウザで受け取るには、通知の許可が要ります。</p>
      <p><a class="button" href={resolve("/settings/notifications")}>通知の設定を開く</a></p>
    </section>
  {/if}
{/if}

{#if sheets.sheet?.kind === "device" && selected !== undefined}
  {@const device = selected}
  <DeviceDetailSheet
    controller={sheets}
    {device}
    {self}
    {now}
    current={list?.current_kit_generation}
    pending={false}
    advise={list !== undefined && pendingBefore(device, list, self)}
    {busy}
    gate={revocation.gate.state}
    onRecheck={() => {
      revocation.gate.recheck();
    }}
    error={message.error}
    notice={message.notice}
    onRevoke={() => {
      revocation.ask(device);
    }}
    onCancelGrace={() => void revocation.cancelGrace(device)}
  />
{/if}

<style>
  .lost {
    margin: 0 0 1rem;
    padding: 0;
    list-style: none;
  }
</style>
