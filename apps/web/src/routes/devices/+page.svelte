<script lang="ts">
  import { onDestroy, onMount, untrack } from "svelte";
  import type { DeviceKind, DeviceInfo, TransferInfo } from "@rime/api-types";
  import {
    cancelRevocation,
    cancelTransfer,
    pairingInvite,
    revokeDevice,
    transfers,
  } from "../../lib/account/index.ts";
  import { kitOrigin } from "../../lib/account/recovery-runtime.ts";
  import { addDevice } from "../../lib/ui/device-flow.ts";
  import { app } from "../../lib/ui/app.svelte.ts";
  import {
    KIND_LABELS,
    kitGraceEnded,
    kitGraceMessage,
    knownShareLoad,
    MAX_KNOWN_SHARES,
    STATE_LABELS,
  } from "../../lib/ui/devices.ts";
  import { syncMembership } from "../../lib/ui/membership.ts";
  import { describeError, failureCode } from "../../lib/ui/messages.ts";
  import { ignore, sleep } from "../../lib/ui/time.ts";

  let invite = $state("");
  let name = $state("");
  let kind = $state<DeviceKind>("browser");
  let error = $state("");
  let notice = $state("");
  let busy = $state(false);
  let incoming = $state<TransferInfo[]>([]);
  let outgoing = $state<TransferInfo[]>([]);
  // サーバ時刻（API の時刻）で、猶予の期限を判断する。
  let now = $state(0);
  type KitJob = { key: string; finish: () => Promise<void> };
  let kitJob = $state.raw<KitJob>();
  let waitingForKit = $state(false);
  let closed = false;

  onDestroy(() => {
    closed = true;
  });

  const list = $derived(app.list);
  const load = $derived(list === undefined ? null : knownShareLoad(list));
  const visible = $derived(
    list?.devices.filter((device) => device.state !== "revoked" || false) ?? [],
  );
  const revoked = $derived(list?.devices.filter((device) => device.state === "revoked") ?? []);
  const self = $derived(app.account?.key.publicKey);

  async function load2(): Promise<void> {
    const account = app.account;
    if (account === undefined) return;
    try {
      const all = await transfers(account.api);
      outgoing = all.outgoing.filter((t) => t.state === "pending");
      incoming = all.incoming;
    } catch {
      outgoing = [];
    }
    await app.refresh();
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
      void untrack(() => app.refresh());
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

  function add(): Promise<void> {
    return guarded(async () => {
      const account = app.account;
      if (account === undefined) return;
      const kitKey =
        kind === "recovery_kit"
          ? pairingInvite(invite.trim(), account.api.origin).device_key
          : null;
      if (kitKey !== null && kitJob !== undefined) return;
      const job = await addDevice(
        account,
        invite.trim(),
        name.trim() === "" ? "新しい端末" : name.trim(),
        kind,
      );
      invite = "";
      name = "";
      if (kitKey === null) {
        notice = "追加の準備ができました。新しい端末の画面で完了を待っています。";
        void settle(job.finish);
      } else {
        const jobToPublish = { key: kitKey, finish: job.finish };
        kitJob = jobToPublish;
        notice =
          "このページを開いたまま、キットのページでファイルを保存して読み戻してください。保存を確認すると、ここで権限ログを公開します。";
        void settleKit(jobToPublish);
      }
    });
  }

  async function settleKit(job: KitJob): Promise<void> {
    const account = app.account;
    if (account === undefined || waitingForKit || closed) return;
    waitingForKit = true;
    error = "";
    const deadline = performance.now() + 15 * 60_000;
    try {
      /* oxlint-disable eslint/no-await-in-loop */
      while (performance.now() < deadline) {
        if (closed) return;
        await app.refresh();
        if (closed || app.account !== account) return;
        const device = app.list?.devices.find((entry) => entry.device_key === job.key);
        if (device?.state === "revoked" || (device && kitGraceEnded(device, account.api.now())))
          break;
        if (
          device?.kind === "recovery_kit" &&
          (device.state === "active" || device.state === "revocation_pending")
        ) {
          await syncMembership(account);
          kitJob = undefined;
          notice = "キットの権限ログを公開しました。キットのページで確認を完了してください。";
          await job.finish().catch(ignore);
          return;
        }
        await sleep(1500);
      }
      /* oxlint-enable eslint/no-await-in-loop */
      if (!closed) {
        kitJob = undefined;
        notice = "";
        error = "キットの登録を確認できませんでした。キットのページからやり直してください。";
      }
    } catch (cause) {
      notice = "";
      error = `キットの権限ログを公開できませんでした。${describeError(cause)}`;
    } finally {
      waitingForKit = false;
    }
  }

  /** 相手が終えて一覧に現れたら後片付けする。 */
  async function settle(finish: () => Promise<void>): Promise<void> {
    /* oxlint-disable eslint/no-await-in-loop */
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await sleep(3000);
      await app.refresh();
      const before = app.list?.devices.filter((d) => d.state === "active").length ?? 0;
      if (before > 0 && app.list?.devices.every((d) => d.state !== "enrolling")) {
        await finish().catch(ignore);
        const account = app.account;
        if (account !== undefined) await syncMembership(account).catch(ignore);
        notice = "端末が追加されました。";
        return;
      }
    }
    /* oxlint-enable eslint/no-await-in-loop */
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
      await syncMembership(account).catch(ignore);
      notice =
        result.state === "revocation_pending"
          ? "キットを失効する手続きを始めました。72 時間後に効きます。それまでは取り消せます。"
          : "失効しました。";
      await app.refresh();
    });
  }

  function cancelGrace(device: DeviceInfo): Promise<void> {
    return guarded(async () => {
      const account = app.account;
      if (account === undefined) return;
      await cancelRevocation(account.api, device.device_key);
      notice = "キットの失効を取り消しました。";
      await app.refresh();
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
          <li class="card">
            <div class="row">
              <div>
                <strong>{device.name}</strong>
                {#if device.device_key === self}<span class="badge ok">この端末</span>{/if}
                <div class="muted">
                  {KIND_LABELS[device.kind]}・{STATE_LABELS[device.state]}・追加 {when(
                    device.created_at,
                  )}
                  {#if device.kit_generation !== undefined}
                    ・世代 {device.kit_generation}{device.kit_generation ===
                    list?.current_kit_generation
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
      <p class="muted">
        新しい端末の「この端末を追加してもらう」に出るコード（rime-pair:…）を貼り付けます。
        復旧キットの場合は、キットのページで「最初のキットを作る・作り直す」を選んでコードを作り、ここで種類を「復旧キット」にしてください。
      </p>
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
            disabled={busy || kitJob !== undefined || invite.trim() === "" || load?.full === true}
          >
            追加する
          </button>
        </div>
      </form>
      {#if kitJob && !waitingForKit}
        {@const job = kitJob}
        <button type="button" onclick={() => settleKit(job)}>キットの権限ログの公開を再試行</button>
      {/if}
    </section>

    <section class="card">
      <h2>復旧キット</h2>
      <p>
        キットは、全端末を失ったときの最後の手段です。別のオリジンのページでファイルを作り、安全な場所に保管してください。作り直すと、古いキットは
        72 時間後に失効します。
      </p>
      <div class="actions">
        <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- 別オリジン（復旧キットのページ） -->
        <a class="button secondary" href={kitOrigin} target="_blank" rel="noopener noreferrer">
          キットのページを開く
        </a>
      </div>
    </section>
    {#if incoming.length > 0}
      <p class="muted">この端末から申請した移管があります。</p>
    {/if}
  {/if}
</main>
