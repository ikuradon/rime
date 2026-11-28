<script lang="ts">
  // oxlint-disable import/max-dependencies -- QR と SAS の二つの追加方式を一つの画面で選ぶ
  import { onMount } from "svelte";
  import { resolve } from "$app/paths";
  import type { RecipientEnrollment } from "../../lib/account/index.ts";
  import { app } from "../../lib/ui/app.svelte.ts";
  import type { Runtime } from "../../lib/ui/runtime.ts";
  import {
    abandonJoining,
    pollJoining,
    releaseRetained,
    sasRecipient,
    startJoining,
    startSasJoining,
    type SasJoining,
  } from "../../lib/ui/device-flow.ts";
  import { RetainedLost } from "../../lib/account/recipient.ts";
  import { Deadline, ENROLLMENT_MS } from "../../lib/pairing/deadline.ts";
  import type { SasView } from "../../lib/pairing/sas-driver.ts";
  import type { Trial } from "../../lib/pairing/trial.ts";
  import SasComparison from "../../lib/ui/components/SasComparison.svelte";
  import { listenAccount } from "../../lib/ui/account-channel.ts";
  import { describeError } from "../../lib/ui/messages.ts";
  import { ignore } from "../../lib/ui/time.ts";
  import InviteQr from "../../lib/ui/components/InviteQr.svelte";

  let invite = $state("");
  let until = $state(0);
  let now = $state(Date.now());
  let error = $state("");
  let done = $state(false);
  let persistent = $state<boolean>();
  let attempt = $state.raw<RecipientEnrollment>();
  let stopped = false;
  // 画面の寿命。終わると、開始の途中の試行も照合・送信・待機を止めてロックを手放す。
  const lifetime = new AbortController();
  // 登録の期限（単調時計と壁時計の早い方）。ポーリングとは独立に、1 秒ごとの刻みで見る。
  let registration: Deadline | undefined;
  // 試行ごとに増やす。古い試行の非同期の応答が、新しい試行の画面や処理に入らないようにする。
  let epoch = 0;
  let trial: Trial | undefined;
  let sas = $state.raw<SasJoining>();
  let sasView = $state.raw<SasView>();
  let busy = $state(false);
  // enrollment の知らせで、待ち時間を待たずに次の照会を走らせる。
  let wakeUp: (() => void) | undefined;
  let starting = $state(false);

  const remaining = $derived(Math.max(0, Math.ceil((until - now) / 1000)));
  const sasRemaining = $derived(
    (void now, sas === undefined ? 0 : Math.ceil(sas.driver.remainingMs() / 1000)),
  );
  // 一度期限が来た試行は、端末の時計が戻っても期限切れのまま。「作り直す」でだけ戻る。
  let lapsed = $state(false);
  const expired = $derived(lapsed && !done);

  // 期限で招待の文字列への参照を落とし、期限切れの招待のセッション（pairing_secret）を解放する（設計 4.5）。
  // 登録が成功していても同じ（画面の表示とは別）。開封の最中は解放を見送るので、秒ごとに繰り返す。
  // 開封済みの登録の確認には触れない。
  $effect(() => {
    void now;
    if (until === 0) return;
    if (remaining === 0) lapsed = true;
    if (!lapsed) return;
    invite = "";
    attempt?.expireInvite();
  });

  async function begin(): Promise<void> {
    const rt = app.rt;
    if (rt === undefined || starting) return;
    starting = true;
    error = "";
    try {
      const joining = await startJoining(rt, lifetime.signal);
      if (joining === null) {
        error = "この端末はすでにアカウントに入っています。";
        return;
      }
      if (stopped) {
        // 開始を待つ間に画面を離れた。返ってきた試行は、ここで閉じて旧登録を片付ける。
        await abandonJoining(rt, joining.trial, joining.attempt.key, "page-closed").catch(ignore);
        return;
      }
      epoch += 1;
      attempt = joining.attempt;
      trial = joining.trial;
      invite = joining.invite;
      until = joining.inviteUntil;
      lapsed = false;
      registration = new Deadline(ENROLLMENT_MS);
      void poll(joining.attempt, rt, epoch);
    } catch (cause) {
      error = describeError(cause);
    } finally {
      starting = false;
    }
  }

  /** 「絵文字で照合する」。同じ画面から選べ、QR と同じ排他・世代・試行枠の管理を通る。 */
  async function beginSas(): Promise<void> {
    const rt = app.rt;
    if (rt === undefined || starting) return;
    starting = true;
    error = "";
    try {
      // 世代の印を先に進める。最初の表示（コード作成中）は開始の途中で届く。
      epoch += 1;
      const mine = epoch;
      const joining = await startSasJoining(
        rt,
        (view) => {
          if (epoch === mine) sasView = view;
        },
        lifetime.signal,
      );
      if (joining === null) {
        error = "この端末はすでにアカウントに入っています。";
        return;
      }
      if (stopped || epoch !== mine) {
        // 開始を待つ間に画面を離れた（または切り替えた）。返ってきた試行はここで閉じる。
        await abandonJoining(
          rt,
          joining.trial,
          joining.key,
          stopped ? "page-closed" : "switch",
        ).catch(ignore);
        return;
      }
      sas = joining;
      trial = joining.trial;
      void settleSas(joining, rt, mine);
    } catch (cause) {
      error = describeError(cause);
    } finally {
      starting = false;
    }
  }

  async function settleSas(joining: SasJoining, rt: Runtime, mine: number): Promise<void> {
    const outcome = await joining.driver.result();
    if (epoch !== mine) return;
    if (!outcome.ok) {
      // 終わった試行はロックも手放す。旧登録の片付けは取消・次の開始が行う。
      await abandonJoining(rt, joining.trial, joining.key, outcome.reason).catch(ignore);
      return;
    }
    try {
      attempt = sasRecipient(rt, joining, outcome);
    } catch (cause) {
      error = describeError(cause);
      return;
    }
    registration = outcome.enrollment;
    void poll(attempt, rt, mine);
  }

  /** 取消・切替。まず世代を閉じて表示と送受信を止め、旧登録の状態を片付けてから次を許す。 */
  async function closeCurrent(reason: string): Promise<void> {
    const rt = app.rt;
    const key = sas?.key ?? attempt?.key;
    const closing = trial;
    epoch += 1;
    registration = undefined;
    invite = "";
    until = 0;
    lapsed = false;
    attempt?.free();
    attempt = undefined;
    sas = undefined;
    sasView = undefined;
    trial = undefined;
    if (rt === undefined || key === undefined) {
      await closing?.close(reason);
      return;
    }
    busy = true;
    try {
      await abandonJoining(rt, closing, key, reason);
    } catch (cause) {
      error = describeError(cause);
    } finally {
      busy = false;
    }
  }

  async function switchTo(mode: "qr" | "sas"): Promise<void> {
    await closeCurrent("switch");
    if (error !== "") return;
    await (mode === "sas" ? beginSas() : begin());
  }

  /** 2 秒待つ。enrollment の知らせが来たらすぐ戻る。 */
  function pause(): Promise<void> {
    return new Promise<void>((resume) => {
      const timer = setTimeout(resume, 2000);
      wakeUp = () => {
        clearTimeout(timer);
        resume();
      };
    }).finally(() => {
      wakeUp = undefined;
    });
  }

  /** 登録の期限が来た。世代・ロック・開封のハンドルを手放し、旧登録を片付ける。 */
  async function expireRegistration(): Promise<void> {
    registration = undefined;
    await closeCurrent("expired");
    error = "時間内に追加が完了しませんでした。最初からやり直してください。";
  }

  async function poll(current: RecipientEnrollment, rt: Runtime, mine: number): Promise<void> {
    const mineTrial = trial;
    /* oxlint-disable eslint/no-await-in-loop */
    for (;;) {
      if (stopped || epoch !== mine) return;
      try {
        const result = await pollJoining(rt, current);
        if (epoch !== mine) return;
        if (result !== null) {
          persistent = result.persistent;
          // 登録できたので、招待（pairing_secret を含む文字列）はもう要らない。
          invite = "";
          await app.adopt(result.account, result.persistent);
          done = true;
          registration = undefined;
          await mineTrial?.close("done").catch(ignore);
          return;
        }
        error = "";
      } catch (cause) {
        // 切替・取消のあとに届いた古い試行の失敗は、新しい試行の画面にも世代にも触れない。
        if (epoch !== mine) return;
        if (cause instanceof RetainedLost) {
          // 保持した A は失効した。B 専用の試行を閉じて未完の B を片付け、新しい試行へ戻す。
          await retainedLost(rt, current, mineTrial);
          return;
        }
        error = describeError(cause);
      }
      await pause();
    }
    /* oxlint-enable eslint/no-await-in-loop */
  }

  /** 画面と試行の状態を、最初の選択に戻す。 */
  function resetView(): void {
    epoch += 1;
    invite = "";
    until = 0;
    lapsed = false;
    attempt?.free();
    attempt = undefined;
    sas = undefined;
    sasView = undefined;
    trial = undefined;
    registration = undefined;
  }

  async function retainedLost(
    rt: Runtime,
    current: RecipientEnrollment,
    closing: Trial | undefined,
  ): Promise<void> {
    const key = current.key;
    resetView();
    try {
      await releaseRetained(rt, closing, key);
    } catch (cause) {
      error = describeError(cause);
      return;
    }
    error = describeError(new RetainedLost());
  }

  onMount(() => {
    const timer = setInterval(() => {
      now = Date.now();
      if (registration?.expired() === true && !done) void expireRegistration();
    }, 1000);
    const unlisten = listenAccount(["enrollment"], () => {
      wakeUp?.();
    });
    return () => {
      unlisten();
      stopped = true;
      lifetime.abort();
      clearInterval(timer);
      attempt?.free();
      // 画面を離れるときも世代を閉じ、ロックの中で旧登録を片付けてから手放す。
      const rt = app.rt;
      const key = sas?.key ?? attempt?.key;
      if (rt !== undefined && key !== undefined)
        void abandonJoining(rt, trial, key, "page-closed").catch(ignore);
      else void trial?.close("page-closed");
    };
  });
</script>

<svelte:head>
  <title>この端末を追加してもらう | Rime</title>
</svelte:head>

<main>
  <h1>この端末を追加してもらう</h1>

  {#if app.phase === "loading"}
    <p role="status">読み込んでいます…</p>
  {:else if app.phase === "ready" && !done}
    <p class="notice">この端末はすでに登録されています。</p>
    <a class="button" href={resolve("/")}>ホームへ</a>
  {:else if done}
    <p class="success" role="status">追加されました。この端末でも署名の要求を受けられます。</p>
    {#if app.account !== undefined}
      <section class="card" aria-label="追加の確認">
        <h2>どのアカウントに加わったか</h2>
        <p class="muted">心当たりのあるアカウントか確かめてください。</p>
        <p class="muted">アカウント: <span class="mono">{app.account.accountId}</span></p>
        <p class="muted">
          署名の鍵（A）: <span class="mono">{app.account.identity.user.groupKey}</span>
        </p>
        <p class="muted">
          追加を承認した端末: <span class="mono">{app.account.identity.senderKey}</span>
        </p>
      </section>
    {/if}
    {#if persistent === false}
      <p class="warning" role="alert">
        このブラウザは保存データの保護を許可しませんでした。端末の持ち分が消えることがあります。
      </p>
    {/if}
    <a class="button" href={resolve("/")}>ホームへ</a>
  {:else if sas !== undefined && sasView !== undefined}
    <SasComparison
      role="d2"
      view={sasView}
      remainingSeconds={sasRemaining}
      {busy}
      onMatch={() =>
        void sas?.driver.confirm().catch((cause: unknown) => (error = describeError(cause)))}
      onDifferent={() => {
        sas?.driver.reject();
      }}
      onCancel={() => void closeCurrent("cancelled")}
    />
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if sasView.phase === "aborted"}
      <div class="actions">
        <button type="button" onclick={() => void closeCurrent("restart").then(beginSas)}>
          もう一度やり直す
        </button>
      </div>
    {:else if attempt === undefined && sasView.phase !== "verified"}
      <div class="actions">
        <button type="button" class="secondary" disabled={busy} onclick={() => switchTo("qr")}>
          QR で追加してもらう方法に切り替える
        </button>
      </div>
    {/if}
  {:else if until === 0}
    <p>
      すでに Rime
      を使っている端末の「端末」のページで、下に出る招待コードを入力すると、この端末が追加されます。
    </p>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <div class="actions">
      <button type="button" onclick={begin} disabled={starting || app.rt === undefined}>
        招待コードを作る
      </button>
      <button
        type="button"
        class="secondary"
        onclick={beginSas}
        disabled={starting || app.rt === undefined}
      >
        絵文字で照合する
      </button>
    </div>
    <p class="muted">
      既存の端末のカメラが使えないときは「絵文字で照合する」を選びます。両方の端末の画面に出る 7
      個の絵文字を見比べて確かめます。
    </p>
  {:else}
    <section class="card">
      <h2>招待コード</h2>
      <p class="muted">
        既存の端末の「端末」のページにある「端末を追加する」へ、このコードを貼り付けてください。このコードは
        10 分で使えなくなります。
      </p>
      {#if !expired}
        <p class="muted">既存の端末のカメラで、この QR コードを読み取ることもできます。</p>
        <InviteQr value={invite} />
        <textarea readonly rows="4" spellcheck="false" value={invite} aria-label="招待コード"
        ></textarea>
        <div class="actions">
          <button
            type="button"
            class="secondary"
            onclick={() => navigator.clipboard.writeText(invite).catch(ignore)}
          >
            コピーする
          </button>
        </div>
      {/if}
      {#if expired}
        <p class="error" role="alert">コードの期限が切れました。もう一度作ってください。</p>
        <div class="actions">
          <button type="button" onclick={() => void closeCurrent("expired")}>作り直す</button>
        </div>
      {:else}
        <p role="status">
          追加を待っています… 残り {Math.floor(remaining / 60)} 分 {remaining % 60} 秒
        </p>
        <div class="actions">
          <button type="button" class="secondary" disabled={busy} onclick={() => switchTo("sas")}>
            絵文字で照合する方法に切り替える
          </button>
          <button
            type="button"
            class="secondary"
            disabled={busy}
            onclick={() => void closeCurrent("cancelled")}
          >
            取り消す
          </button>
        </div>
      {/if}
    </section>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
  {/if}
</main>
