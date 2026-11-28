<script lang="ts">
  // oxlint-disable import/max-dependencies, eslint/max-lines -- この画面は QR・SAS・キット・移管の入口を一つにまとめる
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
  import QrScanner from "../../lib/ui/components/QrScanner.svelte";
  import {
    addAfterSas,
    addDevice,
    closeAdding,
    startSasAdding,
    type AddedDevice,
    type SasAdding,
  } from "../../lib/ui/device-flow.ts";
  import type { SasView } from "../../lib/pairing/sas-driver.ts";
  import { isSid } from "../../lib/storage/index.ts";
  import SasComparison from "../../lib/ui/components/SasComparison.svelte";
  import { app, type KitJob } from "../../lib/ui/app.svelte.ts";
  import {
    KIND_LABELS,
    kitGraceEnded,
    kitGraceMessage,
    knownShareLoad,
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
  let waitingForKit = $state(false);
  const pageLifetime = new AbortController();
  // 絵文字で照合する（SAS）。試行ごとに epoch を進め、古い試行の応答を新しい画面に入れない。
  let sid = $state("");
  let sasAdding = $state.raw<SasAdding>();
  let sasView = $state.raw<SasView>();
  let sasBusy = $state(false);
  let currentAdd: AddedDevice | undefined;
  let epoch = 0;
  let sasName = "新しい端末";
  let sasNameInput = $state("");

  onDestroy(() => {
    pageLifetime.abort();
    epoch += 1;
    // 画面を離れるときも世代を閉じ、ロックの中で既知の登録を取り消してから手放す。
    const account = app.account;
    if (sasAdding !== undefined) {
      sasAdding.driver.stop();
      if (account === undefined) {
        void sasAdding.trial.close("page-closed");
      } else {
        void closeAdding(account, sasAdding, "page-closed").catch(ignore);
      }
    }
    void currentAdd?.close("page-closed").catch(ignore);
  });

  const list = $derived(app.list);
  const load = $derived(list === undefined ? null : knownShareLoad(list));
  const visible = $derived(
    list?.devices.filter((device) => device.state !== "revoked" || false) ?? [],
  );
  const revoked = $derived(list?.devices.filter((device) => device.state === "revoked") ?? []);
  const self = $derived(app.account?.key.publicKey);
  const sasRemaining = $derived(
    (void now, sasAdding === undefined ? 0 : Math.ceil(sasAdding.driver.remainingMs() / 1000)),
  );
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

  function add(): Promise<void> {
    return guarded(async () => {
      const account = app.account;
      if (account === undefined) return;
      if (kitJob !== undefined) {
        error = "作成中のキットがあります。キットのページで保存と確認を続けてください。";
        return;
      }
      if (sasAdding !== undefined) {
        error = "絵文字での照合が進んでいます。先に中止するか、終えてください。";
        return;
      }
      // 進行中の別の追加があれば、閉じてから新しい方式を始める（切替）。
      await closeAdd("switch");
      const kitKey =
        kind === "recovery_kit"
          ? pairingInvite(invite.trim(), account.api.origin).device_key
          : null;
      const job = await addDevice(
        account,
        invite.trim(),
        name.trim() === "" ? "新しい端末" : name.trim(),
        kind,
        pageLifetime.signal,
      );
      if (pageLifetime.signal.aborted) {
        // 追加を始める間に画面を離れた。返ってきた登録は、ここで取り消して手放す。
        await job.close("page-closed").catch(ignore);
        return;
      }
      invite = "";
      name = "";
      if (kitKey === null) {
        notice = "追加の準備ができました。新しい端末の画面で完了を待っています。";
        currentAdd = job;
        void settle(job, epoch);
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
    if (busy || scanning || sasAdding !== undefined) return;
    error = "";
    scanning = true;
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
  async function settle(job: AddedDevice, mine: number): Promise<void> {
    /* oxlint-disable eslint/no-await-in-loop */
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await sleep(3000);
      if (epoch !== mine) return;
      await app.refresh();
      // 対象の端末の A/B が有効になったことを、新鮮な一覧で確かめてから完了にする。
      const confirmed = await job.confirmed().catch(() => false);
      if (epoch !== mine) return;
      if (confirmed) {
        await job.finish().catch(ignore);
        if (currentAdd === job) currentAdd = undefined;
        await app.refreshMembership().catch(ignore);
        notice = "端末が追加されました。";
        return;
      }
    }
    /* oxlint-enable eslint/no-await-in-loop */
    // 時間内に終わらなかった。所有権を手放し、既知の登録は取り消す。
    if (epoch === mine) await closeAdd("timeout");
  }

  /** 世代を閉じて（送受信が止まる）から、既知の登録 ID を取り消す。 */
  async function closeAdd(reason: string): Promise<void> {
    const job = currentAdd;
    currentAdd = undefined;
    epoch += 1;
    if (job !== undefined) await job.close(reason).catch(ignore);
  }

  // ---- 絵文字で照合する（SAS） ----

  async function startSas(): Promise<void> {
    const account = app.account;
    if (account === undefined || sasBusy) return;
    error = "";
    notice = "";
    const code = sid.trim();
    if (!isSid(code)) {
      error = "照合コードは、新しい端末に出る 32 桁の英数字（0-9 と a-f）です。";
      return;
    }
    sasBusy = true;
    sasName = sasNameInput.trim() === "" ? "新しい端末" : sasNameInput.trim();
    try {
      // 進行中の QR での追加があれば先に閉じる（切替）。
      await closeAdd("switch");
      // 世代の印を先に進める。最初の表示（コード待ち）は開始の途中で届く。
      epoch += 1;
      const mine = epoch;
      const adding = await startSasAdding(
        account,
        code,
        (view) => {
          if (epoch === mine) sasView = view;
        },
        pageLifetime.signal,
      );
      if (pageLifetime.signal.aborted || epoch !== mine) {
        // 開始を待つ間に画面を離れた（または切り替えた）。返ってきた試行はここで閉じる。
        adding.driver.stop();
        await closeAdding(
          account,
          adding,
          pageLifetime.signal.aborted ? "page-closed" : "switch",
        ).catch(ignore);
        return;
      }
      sasAdding = adding;
      sid = "";
      void settleSas(adding, mine);
    } catch (cause) {
      error = describeError(cause);
    } finally {
      sasBusy = false;
    }
  }

  async function settleSas(adding: SasAdding, mine: number): Promise<void> {
    const account = app.account;
    const outcome = await adding.driver.result();
    if (epoch !== mine || account === undefined) return;
    if (!outcome.ok) {
      await closeAdding(account, adding, outcome.reason).catch(ignore);
      return;
    }
    try {
      const job = await addAfterSas(account, adding, outcome, sasName);
      if (epoch !== mine) {
        await job.close("switch");
        return;
      }
      currentAdd = job;
      sasAdding = undefined;
      sasView = undefined;
      notice = "照合できました。追加の準備ができました。新しい端末の画面で完了を待っています。";
      void settle(job, mine);
    } catch (cause) {
      error = describeError(cause);
      await closeAdding(account, adding, "add-failed").catch(ignore);
      sasAdding = undefined;
      sasView = undefined;
    }
  }

  async function cancelSas(reason: string): Promise<void> {
    const adding = sasAdding;
    const account = app.account;
    epoch += 1;
    sasAdding = undefined;
    sasView = undefined;
    if (adding === undefined) return;
    adding.driver.stop();
    if (account === undefined) await adding.trial.close(reason);
    else await closeAdding(account, adding, reason).catch(ignore);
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
            disabled={busy || kitJob !== undefined || invite.trim() === "" || load?.full === true}
          >
            追加する
          </button>
        </div>
      </form>
      {#if kitJob && !waitingForKit}
        {@const job = kitJob}
        <button type="button" onclick={() => settleKit(job)}>キットの権限ログの公開を再試行</button>
      {:else if pendingPublication && !waitingForKit}
        <button type="button" disabled={busy} onclick={() => guarded(() => app.refreshDevices())}>
          キットの権限ログの公開を再試行
        </button>
      {/if}
    </section>

    <section class="card">
      <h2>絵文字で照合して追加する</h2>
      <p class="muted">
        カメラが使えないときの方法です。新しい端末の「絵文字で照合する」に出る照合コード（32
        桁）を入力し、両方の画面に出る 7 個の絵文字を見比べます。QR の方法とは同時に使えません。
      </p>
      {#if sasAdding !== undefined && sasView !== undefined}
        <SasComparison
          role="d1"
          view={sasView}
          remainingSeconds={sasRemaining}
          busy={sasBusy}
          onMatch={() =>
            void sasAdding?.driver
              .confirm()
              .catch((cause: unknown) => (error = describeError(cause)))}
          onDifferent={() => {
            sasAdding?.driver.reject();
          }}
          onCancel={() => void cancelSas("cancelled")}
        />
        {#if sasView.phase === "aborted"}
          <div class="actions">
            <button type="button" onclick={() => void cancelSas("restart")}>閉じる</button>
          </div>
        {/if}
      {:else}
        <form
          autocomplete="off"
          onsubmit={(event) => {
            event.preventDefault();
            void startSas();
          }}
        >
          <label for="sid">照合コード</label>
          <input
            id="sid"
            type="text"
            bind:value={sid}
            maxlength="32"
            inputmode="text"
            spellcheck="false"
            autocapitalize="off"
            placeholder="32 桁の英数字"
          />
          <label for="sasname">名前</label>
          <input
            id="sasname"
            type="text"
            bind:value={sasNameInput}
            maxlength="64"
            placeholder="例: 仕事用のパソコン"
          />
          <div class="actions">
            <button
              type="submit"
              class="secondary"
              disabled={sasBusy ||
                busy ||
                kitJob !== undefined ||
                load?.full === true ||
                sid.trim() === ""}
            >
              絵文字で照合する
            </button>
          </div>
        </form>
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
