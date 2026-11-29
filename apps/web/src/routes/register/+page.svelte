<script lang="ts">
  import { onDestroy, onMount, untrack } from "svelte";
  import { resolve } from "$app/paths";
  import { beforeNavigate, goto } from "$app/navigation";
  import { app } from "../../lib/ui/app.svelte.ts";
  import { Registration, type RegistrationInput } from "../../lib/ui/registration-flow.ts";
  import { listenAccount } from "../../lib/ui/account-channel.ts";
  import NsecInput from "../../lib/ui/components/NsecInput.svelte";
  import { RegistrationInviteNeeded } from "../../lib/ui/registration-invite-needed.ts";
  import { describeError, failureCode } from "../../lib/ui/messages.ts";
  import { SelfRevoked } from "../../lib/ui/self-revocation.ts";

  type Stage = "form" | "working" | "takeover" | "done";

  const pageLifetime = new AbortController();
  beforeNavigate(({ from, to }) => {
    if (from?.route.id !== to?.route.id) pageLifetime.abort();
  });
  onDestroy(() => pageLifetime.abort());

  let stage = $state<Stage>("form");
  let kind = $state<"dkg" | "import">("dkg");
  let name = $state("このブラウザ");
  let invite = $state("");
  let resumeInvite = $state(false);
  let nsec = $state("");
  let understood = $state(false);
  let error = $state("");
  let step = $state<"account" | "user" | "signer" | "finish">("account");
  let transferAt = $state(0);
  // 移管が確定している（nsec を入力して取り込みを完了できる）。状態の照会は nsec を使わない。
  let transferReady = $state(false);
  let persistent = $state<boolean>();
  let registration = $state.raw<Registration>();
  let busy = $state(false);

  const mode = $derived(app.info?.registration);
  const resuming = $derived(app.phase === "registering");
  const needsInvite = $derived(mode === "invite" && !resuming);
  const closed = $derived(mode === "closed" && !resuming);
  const importing = $derived(kind === "import");

  const steps = [
    ["account", "アカウントを作る"],
    ["user", "署名の鍵（A）を用意する"],
    ["signer", "通信の鍵（B）を用意する"],
    ["finish", "保存を確かめる"],
  ] as const;

  function savedKind(): "dkg" | "import" {
    return app.boot?.kind === "registering" ? app.boot.saved.kind : kind;
  }

  async function begin(): Promise<void> {
    const rt = app.rt;
    if (rt === undefined || busy || app.phase === "failed") return;
    busy = true;
    error = "";
    // 入力欄の値は、使う前に取り出して欄から消す（失敗しても画面の状態に残さない）。
    const secret = nsec.trim();
    nsec = "";
    try {
      if (registration === undefined) {
        if (app.boot?.kind === "registering") {
          registration = Registration.resume(rt, app.boot.key, app.boot.saved, pageLifetime.signal);
        } else {
          const input: RegistrationInput = {
            kind,
            name: name.trim() === "" ? "このブラウザ" : name.trim(),
            ...(needsInvite ? { invite: takeInvite() } : {}),
          };
          registration = await Registration.start(rt, input, pageLifetime.signal);
        }
      }
      stage = "working";
      await proceed(secret, resumeInvite ? takeInvite() : undefined);
    } catch (cause) {
      fail(cause);
    } finally {
      busy = false;
    }
  }

  function takeInvite(): string {
    const value = invite.trim();
    invite = "";
    return value;
  }

  async function proceed(secret: string, code?: string): Promise<void> {
    const current = registration;
    if (current === undefined) return;
    try {
      const secretInput = current.kind === "import" ? secret : undefined;
      const result =
        code === undefined ? await current.run(secretInput) : await current.run(secretInput, code);
      persistent = result.persistent;
      await app.adopt(result.account, result.persistent, true);
      stage = "done";
    } finally {
      step = current.step;
    }
  }

  function fail(cause: unknown): void {
    if (cause instanceof SelfRevoked) {
      app.markRevoked();
      return;
    }
    if (cause instanceof RegistrationInviteNeeded) {
      resumeInvite = true;
      error = "招待コードをもう一度入れてください。";
      return;
    }
    error = describeError(cause);
    step = registration?.step ?? step;
    if (failureCode(cause) === "key_in_use" && savedKind() === "import") {
      stage = "takeover";
    } else if (stage === "form") {
      stage = "form";
    }
  }

  async function retry(): Promise<void> {
    if (busy) return;
    busy = true;
    error = "";
    stage = "working";
    const secret = nsec.trim();
    nsec = "";
    try {
      await proceed(secret, resumeInvite ? takeInvite() : undefined);
    } catch (cause) {
      fail(cause);
    } finally {
      busy = false;
    }
  }

  async function takeover(): Promise<void> {
    if (registration === undefined || busy) return;
    busy = true;
    error = "";
    try {
      transferAt = (await registration.requestTakeover()).effective_at;
    } catch (cause) {
      error = describeError(cause);
    } finally {
      busy = false;
    }
  }

  async function checkTransfer(): Promise<void> {
    if (registration === undefined || busy) return;
    busy = true;
    error = "";
    try {
      const info = await registration.checkTransfer();
      transferAt = info.effective_at;
      transferReady = info.state === "completed";
      if (!transferReady && info.state !== "pending") {
        error = "移管は取り消されたか、期限が切れました。最初からやり直してください。";
      }
    } catch (cause) {
      fail(cause);
    } finally {
      busy = false;
    }
  }

  /** 確定している移管を、nsec で完了する。入力は受け取った直後に欄と状態から消し、どの結果でも残さない。 */
  async function finishTransfer(): Promise<void> {
    if (registration === undefined || busy || !transferReady) return;
    const secret = nsec.trim();
    nsec = "";
    busy = true;
    error = "";
    try {
      stage = "working";
      await proceed(secret);
    } catch (cause) {
      fail(cause);
    } finally {
      nsec = "";
      busy = false;
    }
  }

  async function abandon(): Promise<void> {
    if (busy) return;
    const rt = app.rt;
    const boot = app.boot;
    if (registration === undefined && rt && boot?.kind === "registering") {
      registration = Registration.resume(rt, boot.key, boot.saved, pageLifetime.signal);
    }
    if (registration === undefined) return;
    busy = true;
    error = "登録の状態を確認中です。";
    try {
      if ((await registration.abandon()) === "cancelled") {
        pageLifetime.signal.throwIfAborted();
        registration = undefined;
        location.assign(resolve("/"));
      } else if (stage !== "takeover" && step === "account") {
        error = "登録の状態を確認中です。確認のため「続ける」を押してください。";
      }
    } catch (cause) {
      error = describeError(cause);
    } finally {
      busy = false;
    }
  }

  // enrollment の知らせ（rime-account）で、この画面の既存の状態の照会を走らせる。ポーリングは別にある。
  onMount(() =>
    listenAccount(["enrollment"], () => {
      if (busy || registration === undefined) return;
      if (stage === "takeover" && transferAt !== 0) void checkTransfer();
      else if (stage === "working" && registration.kind === "dkg") void retry();
    }),
  );

  // 再読み込みのあと、移管を申請済みなら状態の確認に戻る。
  $effect(() => {
    const boot = app.boot;
    const rt = app.rt;
    if (app.phase === "failed") error = app.failure;
    if (boot?.kind !== "registering" || rt === undefined || boot.saved.transfer === undefined)
      return;
    if (registration !== undefined) return;
    registration = Registration.resume(rt, boot.key, boot.saved, pageLifetime.signal);
    stage = "takeover";
    transferAt = -1;
  });

  $effect(() => {
    if (app.phase !== "revoked" || !untrack(() => busy || registration !== undefined)) return;
    pageLifetime.abort();
    nsec = "";
    invite = "";
    void goto(resolve("/")).catch(() => {});
  });

  function when(seconds: number): string {
    return new Date(seconds * 1000).toLocaleString("ja-JP");
  }
</script>

<svelte:head>
  <title>アカウントの登録 | Rime</title>
</svelte:head>

<main>
  <h1>アカウントの登録</h1>

  {#if app.phase === "loading"}
    <p role="status">{app.loadingMessage}</p>
  {:else if app.phase === "ready" && stage !== "done"}
    <p class="notice">この端末はすでに登録されています。</p>
    <a class="button" href={resolve("/")}>ホームへ</a>
  {:else if stage === "done"}
    <p class="success" role="status">登録が終わりました。</p>
    {#if persistent === false}
      <p class="warning" role="alert">
        このブラウザは保存データの保護を許可しませんでした。端末の持ち分が消えることがあるので、すぐ復旧キットを作ってください。
      </p>
    {/if}
    {#if savedKind() === "import" || kind === "import"}
      <p class="warning">
        取り込み元の nsec が残っているアプリ、メモ、バックアップから、nsec を消してください。Rime
        はそれを確かめられません。
      </p>
    {/if}
    <p>次に、復旧キットを作って安全な場所に保管してください。</p>
    <div class="actions">
      <a class="button" href={resolve("/devices")}>端末のページでキットを作る</a>
      <button type="button" class="secondary" onclick={() => goto(resolve("/"))}>あとで</button>
    </div>
  {:else if closed}
    <p class="warning" role="status">このサーバーは新しいアカウントの登録を受け付けていません。</p>
  {:else if stage === "takeover"}
    <p class="error" role="alert">{error}</p>
    <section class="card">
      <h2>この鍵は別のアカウントにあります</h2>
      <p>
        あなたがこの nsec の持ち主なら、そのアカウントから移管を申請できます。移管は申請の 72
        時間後に効きます（古いアカウントに現役の端末がなければすぐ）。元のアカウントに使える端末があるときだけ、確定の予定の時刻より前に元の端末から取り消せます。
      </p>
      {#if transferAt === 0}
        <div class="actions">
          <button type="button" onclick={takeover} disabled={busy}>移管を申請する</button>
          <button type="button" class="secondary" onclick={abandon} disabled={busy}>やめる</button>
        </div>
      {:else}
        <p class="notice" role="status">
          {#if transferAt > 0}申請しました。効く日時: <strong>
              {when(transferAt)}
            </strong>{:else}申請済みです。「状態を確かめる」で、効く日時と進み具合を読み直せます。{/if}
          このページを閉じても大丈夫です。nsec は保存していないので、確定のときにもう一度入力が要ります。
        </p>
        <div class="actions">
          <button type="button" onclick={checkTransfer} disabled={busy}>状態を確かめる</button>
        </div>
        {#if transferReady}
          <p class="success" role="status">
            移管が確定しました。nsec を入力して、取り込みを完了してください。
          </p>
          <label for="transfer-nsec">nsec</label>
          <NsecInput id="transfer-nsec" bind:value={nsec} />
          <div class="actions">
            <button type="button" onclick={finishTransfer} disabled={busy || nsec.trim() === ""}>
              取り込みを完了する
            </button>
          </div>
        {/if}
      {/if}
    </section>
  {:else if stage === "working" || resuming}
    <ol class="plain">
      {#each steps as [id, label] (id)}
        <li>
          {steps.findIndex(([s]) => s === id) < steps.findIndex(([s]) => s === step)
            ? "✔"
            : id === step
              ? "▶"
              : "・"}
          {label}
        </li>
      {/each}
    </ol>
    {#if error}
      <p class="error" role="alert">{error}</p>
    {/if}
    {#if busy}
      <p role="status">進めています。このページを閉じないでください。</p>
    {:else}
      {#if resumeInvite}
        <label for="invite">招待コード</label>
        <input
          id="invite"
          type="text"
          bind:value={invite}
          required
          autocomplete="off"
          spellcheck="false"
        />
        <p class="muted">このサーバーは招待制です。管理者から受け取ったコードを入れてください。</p>
      {/if}
      {#if savedKind() === "import" && (step === "user" || step === "account")}
        <label for="resume-nsec">nsec をもう一度入力してください</label>
        <NsecInput id="resume-nsec" bind:value={nsec} />
      {/if}
      <div class="actions">
        <button
          type="button"
          onclick={resuming && registration === undefined ? begin : retry}
          disabled={resumeInvite && invite.trim() === ""}
        >
          {step === "signer" ? "B をやり直す" : "続ける"}
        </button>
        <button type="button" class="secondary" onclick={abandon}>最初からやり直す</button>
      </div>
    {/if}
  {:else}
    <form
      autocomplete="off"
      onsubmit={(event) => {
        event.preventDefault();
        void begin();
      }}
    >
      {#if error}
        <p class="error" role="alert">{error}</p>
      {/if}

      <fieldset>
        <legend>鍵の作り方</legend>
        <label class="inline">
          <input
            type="radio"
            name="kind"
            value="dkg"
            bind:group={kind}
            onchange={() => {
              nsec = "";
              understood = false;
            }}
          />
          <span>新しい鍵を作る（おすすめ）。完全な鍵はどこにも作られません。</span>
        </label>
        <label class="inline">
          <input type="radio" name="kind" value="import" bind:group={kind} />
          <span>いま使っている鍵（nsec）を取り込む。</span>
        </label>
      </fieldset>

      {#if importing}
        <div class="warning" role="note">
          <p>
            <strong>取り込む前に読んでください。</strong>
            この nsec を入れたことのあるアプリ・端末・メモは、取り込み後も同じ鍵で署名できます。Rime の失効や端末の管理は、その人たちには効きません。暗号文も（過去も未来も）読めます。
          </p>
          <p>漏れた疑いのある鍵は取り込まず、新しい鍵を作ってください。</p>
          <p>
            取り込みの間、この端末は完全な鍵を一度だけ扱います。拡張機能や同じオリジンのスクリプトからは守れません。クリップボードに残った値は、ブラウザから消せません。取り込んだあとは、ほかのアプリ・保管場所から
            nsec を消してください。
          </p>
          <label class="inline">
            <input type="checkbox" bind:checked={understood} />
            <span>読みました。この限界を理解したうえで取り込みます。</span>
          </label>
        </div>
      {/if}

      <label for="device-name">この端末の名前</label>
      <input id="device-name" type="text" bind:value={name} maxlength="64" autocomplete="off" />

      {#if needsInvite}
        <label for="invite">招待コード</label>
        <input
          id="invite"
          type="text"
          bind:value={invite}
          required
          autocomplete="off"
          spellcheck="false"
        />
        <p class="muted">このサーバーは招待制です。管理者から受け取ったコードを入れてください。</p>
      {/if}

      {#if importing}
        <label for="nsec">nsec</label>
        <NsecInput id="nsec" bind:value={nsec} required />
        <p class="muted">入力した値は送信したらこの欄から消します。保存も記録もしません。</p>
      {/if}

      <div class="actions">
        <button
          type="submit"
          disabled={busy ||
            app.rt === undefined ||
            (importing && (!understood || nsec.trim() === "")) ||
            (needsInvite && invite.trim() === "")}
        >
          {importing ? "取り込んで登録する" : "登録する"}
        </button>
      </div>
    </form>
  {/if}
</main>
