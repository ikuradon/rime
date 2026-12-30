<script lang="ts">
  // oxlint-disable eslint/max-lines, import/max-dependencies -- 追加の待ち受けの配線の入口。
  import { onDestroy, onMount, untrack } from "svelte";
  import { beforeNavigate, goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import type { RecipientEnrollment } from "../../lib/account/index.ts";
  import { QrChecking } from "../../lib/account/qr-cleanup.ts";
  import { QrRetainedClosed } from "../../lib/account/qr-pin.ts";
  import { loadRecipientReservation, type RecipientReservation } from "../../lib/storage/index.ts";
  import { app } from "../../lib/ui/app.svelte.ts";
  import type { Account } from "../../lib/ui/account-flow.ts";
  import type { Runtime } from "../../lib/ui/runtime.ts";
  import { cancelJoining, pollJoining, startJoining } from "../../lib/ui/device-flow.ts";
  import { listenAccount } from "../../lib/ui/account-channel.ts";
  import { describeError } from "../../lib/ui/messages.ts";
  import { SelfRevoked } from "../../lib/ui/self-revocation.ts";
  import { ignore, sleep } from "../../lib/ui/time.ts";
  import { joinSas, sasRecipientWaiting, type SasUi } from "../../lib/ui/sas-flow.ts";
  import DiagnosticsLink from "../../lib/ui/components/DiagnosticsLink.svelte";
  import SasSession from "../../lib/ui/components/SasSession.svelte";
  import InviteQr from "../../lib/ui/components/InviteQr.svelte";
  import Starting from "../../lib/ui/components/Starting.svelte";
  import Steps from "../../lib/ui/components/Steps.svelte";

  const pageLifetime = new AbortController();
  beforeNavigate(({ from, to }) => {
    if (from?.route.id !== to?.route.id) pageLifetime.abort();
  });
  onDestroy(() => pageLifetime.abort());

  let invite = $state("");
  let until = $state(0);
  let now = $state(Date.now());
  let error = $state("");
  let done = $state(false);
  /** 登録は済み、この端末の準備だけが残る。使い終わったコードと、読み取る手順は出さない。 */
  let joined = $state(false);
  /** 許可が届いて、この端末も署名できると確かめた。 */
  const permitted = $derived(
    app.account !== undefined && app.publishedMembers?.has(app.account.key.publicKey) === true,
  );
  let persistent = $state<boolean>();
  let attempt: RecipientEnrollment | undefined;
  let stopped = false;
  // enrollment の知らせで、待ち時間を待たずに次の照会を走らせる。
  let wakeUp: (() => void) | undefined;
  let starting = $state(false);
  let cancelling = $state(false);
  let reserved = $state<RecipientReservation | null>(null);
  const cancelLabel = $derived(reserved?.kind === "recover" ? "復旧を中止" : "追加を中止");
  let polling: Promise<void> | undefined;
  let comparing = $state(false);

  const remaining = $derived(Math.max(0, Math.ceil((until - now) / 1000)));
  // 一度期限が来た試行は、端末の時計が戻っても期限切れのまま。「作り直す」でだけ戻る。
  let inviteEnd = $state<"expired" | "retained-closed" | "unconfirmed">();
  let retryingSigner = $state(false);
  const needsInvitation = $derived(inviteEnd !== undefined && !done);

  $effect(() => {
    if (
      app.phase !== "revoked" ||
      !untrack(() => starting || comparing || attempt !== undefined || reserved !== null)
    )
      return;
    pageLifetime.abort();
    stopped = true;
    invite = "";
    wakeUp?.();
    void goto(resolve("/")).catch(ignore);
  });

  $effect(() => {
    const rt = app.rt;
    if (app.phase === "loading" || rt === undefined) return;
    let visible = true;
    const restore = async () => {
      const saved = await loadRecipientReservation(rt.db, rt.origin);
      if (visible && !starting && !cancelling && !comparing && attempt === undefined)
        reserved = saved;
    };
    void restore().catch(ignore);
    return () => {
      visible = false;
    };
  });

  // 期限で招待の文字列への参照を落とし、期限切れの招待のセッション（pairing_secret）を解放する（設計 4.5）。
  // 登録が成功していても同じ（画面の表示とは別）。開封の最中は解放を見送るので、秒ごとに繰り返す。
  // 開封済みの登録の確認には触れない。
  $effect(() => {
    void now;
    if (until === 0) return;
    if (remaining === 0) inviteEnd ??= "expired";
    if (inviteEnd === undefined) return;
    invite = "";
    attempt?.expireInvite();
  });

  async function begin(): Promise<void> {
    const rt = app.rt;
    if (rt === undefined || starting) return;
    starting = true;
    error = "";
    try {
      const key = app.boot?.kind === "joining" ? app.boot.key : undefined;
      const joining = await startJoining(rt, key, pageLifetime.signal);
      if (joining === null) {
        error = "この端末はすでにアカウントに入っています。";
        if (app.phase === "joining") location.reload();
        return;
      }
      attempt = joining.attempt;
      reserved = joining.reservation;
      invite = joining.invite;
      until = joining.inviteUntil;
      inviteEnd = undefined;
      retryingSigner = joining.retryingSigner === true;
      polling = poll(joining.attempt, rt);
    } catch (cause) {
      if (cause instanceof SelfRevoked) app.markRevoked();
      else error = describeError(cause);
    } finally {
      starting = false;
    }
  }

  async function runSas(ui: SasUi, signal: AbortSignal): Promise<void> {
    const rt = app.rt;
    if (!rt) return;
    const key = app.boot?.kind === "joining" ? app.boot.key : undefined;
    const joining = await joinSas(rt, ui, key, signal).catch((cause: unknown) => {
      if (!(cause instanceof SelfRevoked)) throw cause;
      app.markRevoked();
      return null;
    });
    if (joining === null) {
      if (!signal.aborted && app.phase !== "revoked") location.reload();
      return;
    }
    reserved = joining.reservation;
    const current = joining.attempt;
    let keyHandedOff = false;
    try {
      while (!signal.aborted) {
        try {
          // oxlint-disable-next-line eslint/no-await-in-loop
          const result = await pollJoining(rt, current, signal);
          signal.throwIfAborted();
          if (result !== null) {
            persistent = result.persistent;
            // adopt can retain the account before its devices request finishes.
            keyHandedOff = true;
            // oxlint-disable-next-line eslint/no-await-in-loop
            await adopt(result);
            return;
          }
        } catch (cause) {
          if (!sasRecipientWaiting(cause)) throw cause;
        }
        // oxlint-disable-next-line eslint/no-await-in-loop
        await sleep(2000, signal);
      }
      signal.throwIfAborted();
    } catch (cause) {
      if (cause instanceof SelfRevoked) app.markRevoked();
      else throw cause;
    } finally {
      await current.releaseLease().catch(ignore);
      current.free();
      if (key === undefined && !keyHandedOff) current.key.free();
    }
  }

  /** 許可が届いているかはすぐに確かめる。まだなら、待っていると帯が言う。 */
  async function adopt(result: { account: Account; persistent: boolean }): Promise<void> {
    await app.adopt(result.account, result.persistent);
    done = true;
    void app.refreshMembership().catch(ignore);
  }

  async function closeSas(): Promise<void> {
    const rt = app.rt;
    if (rt) {
      try {
        reserved = await loadRecipientReservation(rt.db, rt.origin);
      } catch (cause) {
        error = describeError(cause);
      }
    }
    comparing = false;
  }

  async function cancel(): Promise<void> {
    const rt = app.rt;
    const reservation = reserved;
    if (!rt || reservation === null || starting || cancelling) return;
    cancelling = true;
    const previous = attempt;
    attempt = undefined;
    invite = "";
    until = 0;
    error =
      reservation.kind === "recover" ? "復旧の状態を確認中です。" : "追加の状態を確認中です。";
    try {
      await previous?.releaseLease().catch(ignore);
      wakeUp?.();
      await polling;
      if (
        (await cancelJoining(rt, reservation.key, pageLifetime.signal, reservation.kind)) ===
          "cancelled" &&
        !pageLifetime.signal.aborted
      )
        location.assign(resolve("/"));
      else error = "前の手続きの終了を確認できませんでした。時間をおいて、もう一度お試しください。";
    } catch (cause) {
      error = describeError(cause);
    } finally {
      previous?.free();
      cancelling = false;
    }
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

  async function poll(current: RecipientEnrollment, rt: Runtime): Promise<void> {
    /* oxlint-disable eslint/no-await-in-loop */
    for (;;) {
      if (stopped || current !== attempt) return;
      try {
        const result = await pollJoining(rt, current, pageLifetime.signal);
        if (current !== attempt || stopped) return;
        if (result !== null) {
          persistent = result.persistent;
          // 登録できたので、招待（pairing_secret を含む文字列）はもう要らない。
          invite = "";
          joined = true;
          await adopt(result);
          return;
        }
        error = "";
      } catch (cause) {
        if (current !== attempt || stopped) return;
        if (cause instanceof SelfRevoked) {
          app.markRevoked();
          return;
        }
        if (cause instanceof QrRetainedClosed) {
          inviteEnd = "retained-closed";
          invite = "";
          error = "";
          return;
        }
        if (cause instanceof DOMException && ["AbortError", "TimeoutError"].includes(cause.name)) {
          inviteEnd ??= Date.now() >= until ? "expired" : "unconfirmed";
          error = "";
          return;
        }
        error =
          cause instanceof QrChecking
            ? "追加の状態を確認できていません。確認を続けています。"
            : describeError(cause);
      }
      await pause();
    }
    /* oxlint-enable eslint/no-await-in-loop */
  }

  async function clearExpiredInvitation(): Promise<void> {
    if (starting || cancelling) return;
    starting = true;
    const previous = attempt;
    attempt = undefined;
    try {
      wakeUp?.();
      await previous?.releaseLease();
    } catch (cause) {
      error = describeError(cause);
    } finally {
      previous?.free();
      invite = "";
      until = 0;
      inviteEnd = undefined;
      retryingSigner = false;
      starting = false;
    }
  }

  onMount(() => {
    const timer = setInterval(() => {
      now = Date.now();
    }, 1000);
    const unlisten = listenAccount(["enrollment"], () => {
      wakeUp?.();
    });
    return () => {
      unlisten();
      stopped = true;
      clearInterval(timer);
      attempt?.free();
    };
  });
</script>

<svelte:head>
  <title>この端末を追加してもらう | Rime</title>
</svelte:head>

<main>
  <h1>この端末を追加してもらう</h1>

  {#if app.phase === "loading"}
    <Starting />
  {:else if app.phase === "ready" && !done}
    <p class="notice">この端末はすでに登録されています。</p>
    <a class="button" href={resolve("/")}>ホームへ</a>
  {:else if done}
    <p class="success" role="status">
      追加されました。{permitted ? "この端末でも署名の要求を受けられます。" : ""}
    </p>
    {#if app.push !== undefined && app.push !== "granted"}
      <p class="notice">この端末の通知はまだオフです。ホームで有効にしてください。</p>
    {/if}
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
  {:else if comparing}
    <SasSession role="d2" page={pageLifetime.signal} run={runSas} close={closeSas} />
  {:else if until === 0}
    <p>
      すでに Rime
      を使っている端末の「端末」のページで、下に出る招待コードを入力すると、この端末が追加されます。
    </p>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <div class="actions">
      <button
        type="button"
        onclick={begin}
        disabled={starting || cancelling || app.rt === undefined || reserved?.kind === "recover"}
      >
        招待コードを作る
      </button>
      <button
        type="button"
        class="secondary"
        onclick={() => {
          error = "";
          comparing = true;
        }}
        disabled={starting || cancelling || app.rt === undefined || reserved?.kind === "recover"}
      >
        カメラを使わず絵文字で照合する
      </button>
      {#if reserved !== null}
        <button type="button" class="secondary" onclick={cancel} disabled={starting || cancelling}>
          {cancelLabel}
        </button>
      {/if}
    </div>
  {:else if joined}
    <p role="status">この端末の登録が済みました。使う準備をしています…</p>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <p class="muted">進まないときは、読み込み直してください。登録は残ります。</p>
    <button type="button" class="secondary" onclick={() => location.reload()}>読み込み直す</button>
  {:else}
    {#if !needsInvitation}
      <section class="card" aria-label="追加の進み具合">
        <Steps
          label="この端末を追加してもらう手順"
          steps={[
            {
              title: "コードを作る",
              detail: "この端末で、招待コードを作りました。",
              state: "done",
            },
            {
              title: "ほかの端末で、この QR を読み取る",
              detail: "すでに Rime を使っている端末の「端末」のページで読み取ります。",
              state: "now",
            },
            {
              title: "ほかの端末で承認する",
              detail: "承認するまで、この端末は使えません。",
              state: "todo",
            },
            { title: "この端末で使えるようになる", detail: "", state: "todo" },
          ]}
        />
      </section>
    {/if}
    <section class="card">
      <h2>招待コード</h2>
      <p class="muted">
        既存の端末の「端末」のページにある「端末を追加する」へ、このコードを貼り付けてください。このコードは
        10 分で使えなくなります。
      </p>
      {#if !needsInvitation}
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
      {#if needsInvitation}
        <p class="error" role="alert">
          {#if inviteEnd === "retained-closed"}
            前の追加で済んでいた登録が終了しました。招待コードを作り直してください。
          {:else if inviteEnd === "expired"}
            コードの期限が切れました。もう一度作ってください。
          {:else}
            追加の結果を確認できていません。招待コードを作り直してください。
          {/if}
        </p>
        <div class="actions">
          <button type="button" onclick={clearExpiredInvitation} disabled={starting || cancelling}>
            作り直す
          </button>
        </div>
      {:else}
        <p role="status">
          {retryingSigner ? "残りの追加を待っています…" : "追加を待っています…"} 残り
          {Math.floor(remaining / 60)} 分 {remaining % 60} 秒
        </p>
      {/if}
    </section>
    {#if reserved !== null}
      <button type="button" class="secondary" onclick={cancel} disabled={cancelling}>
        {cancelLabel}
      </button>
    {/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
  {/if}
  {#if app.phase === "failed"}<DiagnosticsLink />{/if}
</main>
