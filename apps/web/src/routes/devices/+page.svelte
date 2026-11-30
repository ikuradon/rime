<script lang="ts">
  /* oxlint-disable eslint/max-lines -- Device enrollment and cancellation share the page lifetime. */
  // oxlint-disable import/max-dependencies -- Route lifecycle, device operations and scanner wiring.
  import { onDestroy, onMount, untrack } from "svelte";
  import { beforeNavigate } from "$app/navigation";
  import type { DeviceKind, DeviceInfo, TransferInfo } from "@rime/api-types";
  import {
    cancelRevocation,
    cancelTransfer,
    pairingInvite,
    revokeDevice,
    transfers,
  } from "../../lib/account/index.ts";
  import QrScanner from "../../lib/ui/components/QrScanner.svelte";
  import { addDevice } from "../../lib/ui/device-flow.ts";
  import { offerSas, type SasUi } from "../../lib/ui/sas-flow.ts";
  import SasSession from "../../lib/ui/components/SasSession.svelte";
  import RecoveryKitSheet from "../../lib/ui/components/RecoveryKitSheet.svelte";
  import Icon from "../../lib/ui/components/Icon.svelte";
  import { afterStartup } from "../../lib/ui/sheet/availability.ts";
  import { createSheetController } from "../../lib/ui/sheet/controller.svelte.ts";
  import { isSid } from "../../lib/storage/index.ts";
  import { app, type KitJob } from "../../lib/ui/app.svelte.ts";
  import {
    countKits,
    KIND_LABELS,
    kitGraceEnded,
    kitGraceMessage,
    knownShareLoad,
    MAX_BROWSERS_NOTE,
    MAX_KNOWN_SHARES,
    STATE_LABELS,
  } from "../../lib/ui/devices.ts";
  import { describeError, failureCode } from "../../lib/ui/messages.ts";
  import { ignore, sleep } from "../../lib/ui/time.ts";

  let invite = $state("");
  let name = $state("");
  let kind = $state<DeviceKind>("browser");
  let error = $state("");
  let notice = $state("");
  let busy = $state(false);
  let scanning = $state(false);
  let incoming = $state<TransferInfo[]>([]);
  let outgoing = $state<TransferInfo[]>([]);
  // サーバ時刻（API の時刻）で、猶予の期限を判断する。
  let now = $state(0);
  let kitJob = $state.raw<KitJob>();
  let qrJob = $state.raw<Awaited<ReturnType<typeof addDevice>>>();
  let qrStarting = $state.raw<AbortController>();
  let waitingForKit = $state(false);
  let sid = $state("");
  const normalizedSid = $derived(sid.trim().toLowerCase());
  let comparing = $state(false);
  const pageLifetime = new AbortController();
  // 端末のページのシート（docs/ui-sheets.md 1 章・3.1）: 復旧キット（`/devices?sheet=kit`）。見るだけでガードは無い。
  // 浅い遷移（シートの開閉）は行き先のルートが同じなので、下の `pageLifetime` の中止は実行されない。
  const sheets = createSheetController({
    path: "/devices",
    kinds: { kit: {} },
    available: () => afterStartup(app.phase),
  });

  beforeNavigate(({ from, to }) => {
    if (from?.route.id !== to?.route.id) pageLifetime.abort();
  });

  onDestroy(() => {
    pageLifetime.abort();
  });

  const list = $derived(app.list);
  const load = $derived(list === undefined ? null : knownShareLoad(list));
  const visible = $derived(
    list?.devices.filter((device) => device.state !== "revoked" || false) ?? [],
  );
  const kitCount = $derived(countKits(list));
  const revoked = $derived(list?.devices.filter((device) => device.state === "revoked") ?? []);
  const self = $derived(app.account?.key.publicKey);
  const pendingPublication = $derived(visible.some((device) => kitPublicationPending(device)));

  function kitPublicationPending(device: DeviceInfo): boolean {
    return (
      device.kind === "recovery_kit" &&
      (device.state === "active" ||
        (device.state === "revocation_pending" && !kitGraceEnded(device, now))) &&
      app.publishedMembers?.has(device.device_key) !== true
    );
  }

  async function load2(): Promise<void> {
    const account = app.account;
    if (account === undefined) return;
    const refreshing = app.refreshDevices().catch(ignore);
    try {
      const all = await transfers(account.api);
      outgoing = all.outgoing.filter((t) => t.state === "pending");
      incoming = all.incoming;
    } catch {
      outgoing = [];
    }
    await refreshing;
  }

  $effect(() => {
    if (app.phase === "ready") void untrack(load2);
  });

  // 猶予の期限に達したキットがあれば、古い一覧のままにせず取り直す。
  let refreshedAt = 0;
  $effect(() => {
    const ended = app.list?.devices.some((device) => kitGraceEnded(device, now)) === true;
    if (ended && refreshedAt !== now) {
      refreshedAt = now;
      void untrack(() => app.refreshDevices().catch(ignore));
    }
  });

  onMount(() => {
    now = app.account?.api.now() ?? now;
    const timer = setInterval(() => {
      now = app.account?.api.now() ?? now;
    }, 5000);
    return () => {
      clearInterval(timer);
    };
  });

  async function guarded(action: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    error = "";
    notice = "";
    try {
      await action();
    } catch (cause) {
      error =
        failureCode(cause) === "conflict" && load?.full === true
          ? `既知の検証点が上限（${MAX_KNOWN_SHARES}）に達しているため、端末を追加できません。`
          : describeError(cause);
    } finally {
      busy = false;
    }
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- The page owns the offer from submission through cancellation.
  function add(): Promise<void> {
    // oxlint-disable-next-line eslint/max-lines-per-function -- Keep the start signal and the matching UI state together.
    return guarded(async () => {
      const account = app.account;
      if (account === undefined) return;
      if (qrJob !== undefined || comparing) return;
      if (kitJob !== undefined) {
        error = "作成中のキットがあります。キットのページで保存と確認を続けてください。";
        return;
      }
      const kitKey =
        kind === "recovery_kit"
          ? pairingInvite(invite.trim(), account.api.origin).device_key
          : null;
      const starting = kitKey === null ? new AbortController() : undefined;
      qrStarting = starting;
      if (starting) notice = "追加の準備中です。";
      const signal = starting
        ? AbortSignal.any([pageLifetime.signal, starting.signal])
        : pageLifetime.signal;
      let job: Awaited<ReturnType<typeof addDevice>>;
      try {
        job = await addDevice(
          account,
          invite.trim(),
          name.trim() === "" ? "新しい端末" : name.trim(),
          kind,
          signal,
        );
      } catch (cause) {
        notice = "";
        if (starting?.signal.aborted === true) {
          invite = "";
          notice =
            "追加の待機を終了しました。やり直すときは新しい端末で招待コードを作ってください。";
          return;
        }
        throw cause;
      } finally {
        qrStarting = undefined;
      }
      invite = "";
      name = "";
      if (kitKey === null) {
        qrJob = job;
        notice = job.retryingSigner
          ? "残りの追加の準備ができました。新しい端末の画面で完了を待っています。"
          : "追加の準備ができました。新しい端末の画面で完了を待っています。";
        void settle(job);
      } else {
        const jobToPublish = { key: kitKey, finish: job.finish };
        kitJob = jobToPublish;
        notice =
          "キットのページでファイルを保存して読み戻してください。登録が済むと権限ログを公開します。このページを閉じた場合は、開き直すと公開を再開します。";
        void settleKit(jobToPublish);
      }
    });
  }

  function startScan(): void {
    if (busy || scanning) return;
    error = "";
    scanning = true;
  }

  async function runSas(ui: SasUi, signal: AbortSignal): Promise<void> {
    const account = app.account;
    if (!account) return;
    const job = await offerSas(account, normalizedSid, name.trim() || "新しい端末", ui, signal);
    try {
      /* oxlint-disable eslint/no-await-in-loop -- Poll this attempt's account and exact device. */
      while (!signal.aborted) {
        if (await job.completed()) {
          signal.throwIfAborted();
          await app.refreshMembership().catch(ignore);
          if (!signal.aborted) notice = "端末が追加されました。";
          return;
        }
        await sleep(3000, signal);
      }
      /* oxlint-enable eslint/no-await-in-loop */
      signal.throwIfAborted();
    } finally {
      await job.finish().catch(ignore);
    }
  }

  // 検査だけ。承認（「追加する」）まで登録を始めず、読んだ文字列を記録も外部送信もしない。
  function scanned(text: string): void {
    if (!scanning) return;
    scanning = false;
    const origin = app.account?.api.origin;
    try {
      if (origin === undefined) throw new Error();
      pairingInvite(text, origin);
    } catch {
      error = "端末を追加する QR コードではありません。招待コードを貼り付けてください。";
      return;
    }
    invite = text;
    notice = "招待コードを読み取りました。内容を確かめて「追加する」を押してください。";
  }

  async function settleKit(job: KitJob): Promise<void> {
    if (waitingForKit || pageLifetime.signal.aborted) return;
    waitingForKit = true;
    error = "";
    try {
      const result = await app.settleKit(job, pageLifetime.signal);
      if (result === "closed" || pageLifetime.signal.aborted) return;
      kitJob = undefined;
      if (result === "expired") {
        notice = "";
        error = "キットの登録を確認できませんでした。キットのページからやり直してください。";
      } else {
        notice = "キットの権限ログを公開しました。キットのページで確認を完了してください。";
      }
    } catch (cause) {
      notice = "";
      error = `キットの権限ログを公開できませんでした。${describeError(cause)}`;
    } finally {
      waitingForKit = false;
    }
  }

  /** 相手が終えて一覧に現れたら後片付けする。 */
  async function settle(job: NonNullable<typeof qrJob>): Promise<void> {
    /* oxlint-disable eslint/no-await-in-loop */
    try {
      while (!pageLifetime.signal.aborted) {
        await sleep(3000);
        if (qrJob !== job || pageLifetime.signal.aborted) return;
        if ((await job.completed()) && qrJob === job) {
          await job.finish().catch(ignore);
          await app.refreshMembership().catch(ignore);
          if (qrJob === job) notice = "端末が追加されました。";
          return;
        }
      }
    } catch (cause) {
      if (qrJob !== job || pageLifetime.signal.aborted) return;
      notice = "";
      error =
        cause instanceof DOMException && cause.name === "AbortError"
          ? "追加の時間が切れました。新しい招待コードでやり直してください。"
          : describeError(cause);
    } finally {
      await job.finish().catch(ignore);
      if (qrJob === job) qrJob = undefined;
    }
    /* oxlint-enable eslint/no-await-in-loop */
  }

  function stopAdding(): void {
    if (qrStarting !== undefined) {
      qrStarting.abort();
      return;
    }
    void guarded(async () => {
      const job = qrJob;
      if (job === undefined) return;
      qrJob = undefined;
      await job.finish();
      notice = "追加の待機を終了しました。やり直すときは新しい端末で招待コードを作ってください。";
    });
  }

  function revoke(device: DeviceInfo): Promise<void> {
    const mine = device.device_key === self;
    const text = mine
      ? "この端末自身を失効します。このブラウザでは署名できなくなります。よろしいですか？"
      : device.kind === "recovery_kit"
        ? "このキットを失効します。72 時間の猶予のあとに効きます。よろしいですか？"
        : `「${device.name}」を失効します。すぐ署名できなくなります。よろしいですか？`;
    if (!confirm(text)) return Promise.resolve();
    return guarded(async () => {
      const account = app.account;
      if (account === undefined) return;
      const result = await revokeDevice(account.api, device.device_key);
      await app.refreshDevices().catch(ignore);
      notice =
        result.state === "revocation_pending"
          ? "キットを失効する手続きを始めました。72 時間後に効きます。それまでは取り消せます。"
          : "失効しました。";
    });
  }

  function cancelGrace(device: DeviceInfo): Promise<void> {
    return guarded(async () => {
      const account = app.account;
      if (account === undefined) return;
      await cancelRevocation(account.api, device.device_key);
      notice = "キットの失効を取り消しました。";
      await app.refreshDevices().catch(ignore);
    });
  }

  function cancelOutgoing(id: string): Promise<void> {
    return guarded(async () => {
      const account = app.account;
      if (account === undefined) return;
      await cancelTransfer(account.api, id);
      notice = "移管を取り消しました。";
      await load2();
    });
  }

  function when(seconds: number): string {
    return new Date(seconds * 1000).toLocaleString("ja-JP");
  }
</script>

<svelte:head>
  <title>端末 | Rime</title>
</svelte:head>

<main>
  <h1>端末</h1>
  <p class="lead">あなたの署名を受け持つ端末です。{MAX_BROWSERS_NOTE}</p>
  {#if sheets.pageNotice !== null}
    <p class="notice" role="status">{sheets.pageNotice}</p>
  {/if}

  {#if app.phase !== "ready"}
    <p class="notice">登録済みの端末でだけ使えます。</p>
  {:else}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if notice}<p class="success" role="status">{notice}</p>{/if}

    {#each outgoing as transfer (transfer.transfer_id)}
      <section class="warning" role="alert">
        <p>
          <strong>別の端末が、このアカウントの鍵（nsec）の移管を求めています。</strong>
          {when(transfer.effective_at)} に効きます。心当たりがなければ、取り消してください。
        </p>
        <div class="actions">
          <button
            type="button"
            class="danger"
            disabled={busy}
            onclick={() => cancelOutgoing(transfer.transfer_id)}
          >
            移管を取り消す
          </button>
        </div>
      </section>
    {/each}

    {#if load?.full === true}
      <p class="error" role="alert">
        既知の検証点が上限（{MAX_KNOWN_SHARES}）に達しています。端末を追加できません。古い端末を整理しても減らないので、運用者に相談してください。
      </p>
    {:else if load?.near === true}
      <p class="warning" role="alert">
        既知の検証点が {load.count} 件で、上限（{MAX_KNOWN_SHARES}）に近づいています。
      </p>
    {/if}

    <section class="card">
      <h2>一覧</h2>
      <ul class="plain">
        {#each visible as device (device.device_key)}
          {@const grace = kitGraceMessage(device, now)}
          {@const pending = kitPublicationPending(device)}
          <li class="card">
            <div class="row">
              <div>
                <strong>{device.name}</strong>
                {#if device.device_key === self}<span class="badge ok">この端末</span>{/if}
                <div class="muted">
                  {KIND_LABELS[device.kind]}・{pending
                    ? "権限ログの公開待ち"
                    : STATE_LABELS[device.state]}・追加 {when(device.created_at)}
                  {#if device.kit_generation !== undefined}
                    ・世代 {device.kit_generation}{!pending &&
                    device.kit_generation === list?.current_kit_generation
                      ? "（最新）"
                      : ""}
                  {/if}
                </div>
              </div>
              <div class="actions">
                {#if device.state === "active" || device.state === "revocation_pending"}
                  {#if device.state === "revocation_pending" && !kitGraceEnded(device, now)}
                    <button
                      type="button"
                      class="secondary"
                      disabled={busy}
                      onclick={() => cancelGrace(device)}
                    >
                      失効を取り消す
                    </button>
                  {/if}
                  <button
                    type="button"
                    class="danger"
                    disabled={busy}
                    onclick={() => revoke(device)}
                  >
                    失効する
                  </button>
                {/if}
              </div>
            </div>
            {#if grace !== undefined}
              <p class="warning" role="alert">{grace}</p>
            {:else if kitGraceEnded(device, now)}
              <p class="warning" role="status">
                失効の期限に達しました。もう取り消せません。一覧を更新しています。
              </p>
            {/if}
          </li>
        {/each}
      </ul>
      {#if revoked.length > 0}
        <details>
          <summary class="muted">失効済み（{revoked.length}）</summary>
          <ul class="plain">
            {#each revoked as device (device.device_key)}
              <li class="muted">{device.name}（{KIND_LABELS[device.kind]}）</li>
            {/each}
          </ul>
        </details>
      {/if}
    </section>

    <section class="card">
      <h2>端末を追加する</h2>
      <p class="warning">
        <span class="note-title">心当たりのある端末だけ追加してください</span>
        追加した端末は、あなたの署名の持ち分の一部を持ちます。知らない QR は読み取らないでください。
      </p>
      <p class="muted">
        新しい端末の「この端末を追加してもらう」に出るコード（rime-pair:…）を貼り付けます。
        復旧キットの場合は、キットのページで「最初のキットを作る・作り直す」を選んでコードを作り、ここで種類を「復旧キット」にしてください。
      </p>
      {#if comparing}
        <SasSession
          role="d1"
          page={pageLifetime.signal}
          run={runSas}
          close={() => {
            comparing = false;
            sid = "";
          }}
        />
      {:else}
        <form
          autocomplete="off"
          onsubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <label for="invite">招待コード</label>
          <textarea
            id="invite"
            bind:value={invite}
            required
            spellcheck="false"
            rows="3"
            placeholder="rime-pair:…"></textarea>
          {#if scanning}
            <QrScanner
              onText={scanned}
              pasteHint="招待コードを貼り付けてください。"
              onFailure={(message) => {
                scanning = false;
                error = message;
              }}
              onCancel={() => {
                scanning = false;
              }}
            />
          {/if}
          <div class="actions">
            <button
              type="button"
              class="secondary"
              onclick={startScan}
              disabled={busy || scanning || kitJob !== undefined}
            >
              QR を読み取る
            </button>
          </div>
          <label for="dname">名前</label>
          <input
            id="dname"
            type="text"
            bind:value={name}
            maxlength="64"
            placeholder="例: 仕事用のパソコン"
          />
          <label for="kind">種類</label>
          <select id="kind" bind:value={kind}>
            <option value="browser">ブラウザ</option>
            <option value="recovery_kit">復旧キット</option>
          </select>
          <div class="actions">
            <button
              type="submit"
              disabled={busy ||
                scanning ||
                kitJob !== undefined ||
                qrJob !== undefined ||
                invite.trim() === "" ||
                load?.full === true}
            >
              追加する
            </button>
          </div>
        </form>
        {#if kind === "browser" && !scanning && !qrJob && !qrStarting && !kitJob}
          <form
            autocomplete="off"
            onsubmit={(event) => {
              event.preventDefault();
              if (!busy && isSid(normalizedSid)) {
                error = "";
                notice = "";
                comparing = true;
              }
            }}
          >
            <label for="sas-code">照合コード（カメラなし）</label>
            <input
              id="sas-code"
              bind:value={sid}
              spellcheck="false"
              autocapitalize="off"
              autocorrect="off"
            />
            <p class="muted">追加する端末の画面に表示された 32 桁のコードを入力してください。</p>
            <button
              type="submit"
              class="secondary"
              disabled={busy || !isSid(normalizedSid) || load?.full === true}
            >
              絵文字で照合する
            </button>
          </form>
        {/if}
      {/if}
      {#if qrJob || qrStarting}
        <button type="button" class="secondary" onclick={stopAdding}> 追加を中止 </button>
      {/if}
      {#if kitJob && !waitingForKit}
        {@const job = kitJob}
        <button type="button" onclick={() => settleKit(job)}>キットの権限ログの公開を再試行</button>
      {:else if pendingPublication && !waitingForKit}
        <button type="button" disabled={busy} onclick={() => guarded(() => app.refreshDevices())}>
          キットの権限ログの公開を再試行
        </button>
      {/if}
    </section>

    <h2 class="section">復旧キット</h2>
    <ul class="list">
      <li class="linked">
        <button type="button" class="rowlink" onclick={() => void sheets.open("kit")}>
          <span class="ic"><Icon name="key" /></span>
          <span class="tx">
            <b>復旧キット</b>
            <span>
              {kitCount === undefined
                ? ""
                : kitCount === 0
                  ? "まだありません・"
                  : `${kitCount} 件・`}全端末を失ったときの最後の手段
            </span>
          </span>
          <span class="go"><Icon name="chev" /></span>
        </button>
      </li>
    </ul>
    {#if incoming.length > 0}
      <p class="muted">この端末から申請した移管があります。</p>
    {/if}
  {/if}
</main>

{#if sheets.sheet?.kind === "kit"}
  <RecoveryKitSheet controller={sheets} count={kitCount} onDevicesPage />
{/if}
