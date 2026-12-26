<script module lang="ts">
  declare const RIME_NOTIFICATION_PROBE: boolean;
  declare const RIME_UI_HARNESS: boolean;
  declare const window: Window & typeof globalThis & { rimeTap?: MessageEvent<unknown> | null };
</script>

<script lang="ts">
  // oxlint-disable import/max-dependencies, eslint/max-lines -- 画面の配線の入口。観測（既定のビルドでは何もしない）と機能の検査の import がある
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { afterNavigate, goto } from "$app/navigation";
  import { asset, resolve } from "$app/paths";
  import { APP_NAME } from "#lib";
  // oxlint-disable-next-line import/no-unassigned-import -- 共通の CSS（副作用だけの読み込み）
  import "../lib/ui/app.css";
  import { app } from "../lib/ui/app.svelte.ts";
  import { confirmationJob, landingRoute } from "../lib/ui/confirmation-diagnostics.ts";
  import { listenForConfirmationNavigation } from "../lib/ui/confirm-navigation.ts";
  import { listenForNotificationLanding } from "../lib/ui/notification-landing.ts";
  import { watchApprovalsForSheets } from "../lib/ui/sheet/approval-watch.ts";
  import {
    approvalMayWait,
    approvals,
    autoNavigation,
    enrolling,
    pageKept,
    provideLandingProbe,
  } from "../lib/ui/sheet/auto-navigation.svelte.ts";
  import { READ_STALLED_NOTICE } from "../lib/ui/storage-stall.ts";
  import {
    pageDocument,
    reportApprovalSurface,
    startApprovalPageDiagnostics,
    type SurfaceHead,
  } from "../lib/ui/approval-diagnostics.ts";
  import type { OpenedBy } from "../lib/ui/shared-navigation.ts";
  import { settleForm } from "../lib/ui/settle-form.ts";
  import { leaveFromPage } from "../lib/ui/sheet/leave-guard.ts";
  import { startPageObserver, type PageObserver } from "../lib/observability/page.ts";
  import { CLEANUP_NOTIFICATIONS } from "../lib/worker/notification-cleanup.ts";
  import { Connection } from "../lib/storage/connection.ts";
  import {
    startAbortRows,
    startHiddenPages,
    startStallJournal,
    startWriteMarks,
  } from "../lib/storage/index.ts";
  import { recordAppState } from "../lib/ui/app-state.ts";
  import { WorkerDiagnostics } from "../lib/worker/diagnostics.ts";
  import { jobProtocol } from "../lib/ui/runtime.ts";
  import { workerUpdates } from "../lib/ui/worker-update.ts";
  import { followNewerVersion } from "../lib/ui/newer-version.ts";
  import { rimeAnswers } from "../lib/ui/page-reopen.ts";
  import Unsupported from "../lib/ui/components/Unsupported.svelte";
  import Icon from "../lib/ui/components/Icon.svelte";
  import PermissionNotice from "../lib/ui/components/PermissionNotice.svelte";
  import RepairStatus from "../lib/ui/components/RepairStatus.svelte";
  import type { IconName } from "../lib/ui/icons.ts";
  import { allowedInSafariTab, unsupportedReason } from "../lib/platform/requirements.ts";
  import type { LayoutProps } from "./$types";

  let { children }: LayoutProps = $props();
  // 必要な機能が足りない環境では、画面・登録・承認・SW の登録のどれも始めない。
  const reason = unsupportedReason(globalThis);
  const unsupported = reason !== null;
  // Safari のタブ（ホーム画面に追加していないだけ）。キットで復旧したタブは、復旧と「端末」の画面だけを開ける。
  // それでも SW・通知・承認の見張り・署名の画面は始めない（下の onMount は `unsupported` のまま返す）。
  const safariTab = reason === "install";
  // 画面を出さないか。ページの移動のたびに決め直す（タブで「端末」から別の画面へ移ると、追加の案内に戻る）。
  const blocked = $derived(
    reason === "version" || (safariTab && !allowedInSafariTab(page.url.pathname)),
  );
  let approvalBanner = $state<{ count: number; query: string; head?: SurfaceHead }>();
  let diagnostics: WorkerDiagnostics | undefined;
  let pendingLanding: URL | undefined;
  /** 前面に戻ったときの着地（t541）の行き先。通知のアドレスによる着地（`pendingLanding`）と診断で分ける。 */
  let returnLanding: URL | undefined;
  let approvalWatcher: ReturnType<typeof watchApprovalsForSheets> | undefined;
  // 開発・検証のビルドで実行時の設定が有効なときだけ送る観測。既定のビルドでは何もしない。
  let observer = $state<PageObserver>();

  $effect(() => {
    observer?.route(page.route.id);
  });

  afterNavigate(({ from, to, type }) => {
    if (to === null) return;
    void approvalWatcher?.recordConfirmation(to.url);
    // t556: 自分でホームへ移った利用者を、もう待っていた依頼へ連れ戻さない（行には残る）。
    if (from !== null && from.url.pathname !== "/" && to.url.pathname === "/")
      approvalWatcher?.wentHome();
    if (type === "enter") return;
    const job = confirmationJob(to.url);
    if (job === undefined) return;
    const landed = [
      { source: "native", target: pendingLanding },
      { source: "return", target: returnLanding },
    ] as const;
    const source = landed.find(({ target }) => target?.href === to.url.href)?.source;
    diagnostics?.local("confirmation-route-committed", {
      job,
      ...(source !== undefined && { source }),
      ...(from !== null && { route: landingRoute(from.url.pathname) }),
    });
    if (source !== undefined) diagnostics?.local("approval-landed", { job, source });
  });

  // 下のタブ（広い画面では左のメニュー）。`match` はそのタブの下にある画面。
  const tabs = [
    { href: "/", label: "ホーム", icon: "home", match: ["/"] },
    { href: "/clients", label: "アプリ", icon: "apps", match: ["/clients", "/connect"] },
    { href: "/history", label: "履歴", icon: "clock", match: ["/history"] },
    { href: "/devices", label: "端末", icon: "phone", match: ["/devices"] },
    {
      href: "/settings",
      label: "設定",
      icon: "gear",
      match: ["/settings", "/settings/notifications", "/settings/transfer", "/diagnostics"],
    },
  ] as const satisfies readonly {
    href: string;
    label: string;
    icon: IconName;
    match: readonly string[];
  }[];
  // 確認ページは、一つの判断に集中する画面なので、メニューを出さない。
  const focused = $derived(page.url.pathname === "/confirm");

  // 試験用のビルドだけ、本物の入口の試験のために作り物の起動を選べる（docs/ui-sheets.md 6.3）。製品には入らない。
  const harnessApp = RIME_UI_HARNESS ? import("./ui-harness/harness-app.ts") : undefined;
  // 試験用のビルドだけ、シートの積み直しを止める仕掛け（docs/ui-s5-plan.md 8.4）。
  const harnessGate = RIME_UI_HARNESS ? import("./ui-harness/RestackGate.svelte") : undefined;

  // 復旧ページは自分で IndexedDB とロックを扱うので、そこでは起動しない（出たあとに起動する）。
  // Safari のタブで起動するのは「端末」の画面だけ。
  $effect(() => {
    if (blocked || page.url.pathname === "/recover") return;
    if (harnessApp === undefined) void app.init();
    else void harnessApp.then(({ startHarnessApp }) => startHarnessApp(app));
  });

  /** 見張りが確認ページを開く: ホームの決まり、または前面に戻ったときの着地（`by`。t541）。 */
  function openConfirmation(url: string, by?: OpenedBy): void {
    if (pendingLanding !== undefined) return;
    const target = new URL(url, window.location.origin);
    const job = confirmationJob(target);
    const details = {
      source: by ?? "automatic",
      route: landingRoute(location.pathname),
      ...(job !== undefined && { job }),
    } as const;
    diagnostics?.local("confirmation-route-requested", details);
    if (by === "return") {
      returnLanding = target;
      settleForm(job);
    }
    const path = resolve(`/confirm?${target.searchParams.toString()}`);
    // 前の依頼の確認ページからは置き換える（終わった結果や前の依頼を、戻る先に積まない）。
    const moved = location.pathname === "/confirm" ? goto(path, { replace: true }) : goto(path);
    void moved
      .catch(() => {
        diagnostics?.local("confirmation-route-failed", details);
        window.location.assign(url);
      })
      .finally(() => {
        if (returnLanding === target) returnLanding = undefined;
      });
  }

  $effect(() => {
    const account = app.account;
    // シートの開き始めから閉じる確定まで自動遷移を止め、閉じる確定で見直す（docs/ui-sheets.md 3.4）。
    // Safari のタブでは承認を見張らない（確認ページへ自動で移らず、バナーも出さない）。
    approvalWatcher =
      !safariTab && app.phase === "ready" && account?.api.protocol === 2
        ? watchApprovalsForSheets(account, openConfirmation, (count, url, head) => {
            if (url === undefined) {
              approvalBanner = undefined;
              return;
            }
            const query = new URL(url, location.origin).searchParams.toString();
            approvalBanner = head === undefined ? { count, query } : { count, query, head };
          })
        : undefined;
    return () => {
      approvalWatcher?.stop();
      approvalWatcher = undefined;
      approvalBanner = undefined;
    };
  });

  // バナーを操作できる間（確認ページ以外で、シートが開いていない間）だけ、表示の診断に渡す（R1d-2）。
  $effect(() => {
    const banner = approvalBanner;
    reportApprovalSurface(
      "banner",
      banner === undefined || focused || autoNavigation.holds > 0
        ? undefined
        : (banner.head ?? { count: banner.count }),
    );
  });

  function navigateLanding(target: URL): void {
    pendingLanding = target;
    const job = confirmationJob(target);
    const details = {
      source: "native",
      route: landingRoute(location.pathname),
      ...(job !== undefined && { job }),
    } as const;
    const path =
      RIME_NOTIFICATION_PROBE && target.pathname === "/diagnostics"
        ? resolve("/diagnostics?tap=1")
        : target.pathname === "/clients"
          ? resolve(`/clients?${target.searchParams.toString()}`)
          : resolve(`/confirm?${target.searchParams.toString()}`);
    void goto(path, { replace: true })
      .catch(() => {
        if (job !== undefined) diagnostics?.local("confirmation-route-failed", details);
        if (pendingLanding === target)
          leaveFromPage(() => {
            window.location.replace(path);
          });
      })
      .finally(() => {
        if (pendingLanding === target) pendingLanding = undefined;
      });
  }

  function startLanding(): () => void {
    return listenForNotificationLanding(
      window,
      navigateLanding,
      RIME_NOTIFICATION_PROBE
        ? (attempt, probeLanding) => {
            diagnostics?.local("probe-landed", { attempt, probeVariant: "v6a", probeLanding });
            void diagnostics?.flush();
          }
        : undefined,
      diagnostics,
    );
  }

  // ページの側から確認ページへ移る前に、試験用のビルドの離脱の確かめを外す（docs/ui-sheets.md 4.4）。
  const pageLocation = {
    get origin() {
      return window.location.origin;
    },
    get href() {
      return window.location.href;
    },
    assign: (url: string | URL) => {
      void openTapped(new URL(url, window.location.origin));
    },
  };

  /**
   * SW が知らせた、押された通知の行き先。文書の読み込みで移るが、つながらないときは Rime の画面ごと失うので、この文書の
   * まま移る（t568）。行き先のファイルがまだ無ければ、エラーの画面がアドレスを保ち、つながったら開き直す。
   */
  async function openTapped(target: URL): Promise<void> {
    if (await rimeAnswers()) {
      leaveFromPage(() => {
        window.location.assign(target);
      });
    } else if (window.location.href !== target.href) navigateLanding(target);
  }

  // 通知からの着地（R1c）は、シートのガードを通さない。
  onMount(() => provideLandingProbe(() => pendingLanding !== undefined));

  // oxlint-disable-next-line eslint/max-lines-per-function -- the app shell owns these listeners and their cleanup
  onMount(() => {
    // `blocked` ではなく `unsupported`: Safari のタブで開ける画面でも、SW の登録と通知・診断の受け口は始めない。
    if (unsupported) return;
    observer = startPageObserver();
    const worker = navigator.serviceWorker;
    // SvelteKit の自動登録は使わない（機能の検査の前に登録されるため）。検査を通ったあとだけ登録する。
    // SvelteKit の自動登録と同じ時機（load のあと）に揃える。
    const updates = workerUpdates(worker);
    if (document.readyState === "complete") void updates.register();
    else window.addEventListener("load", updates.register, { once: true });
    // t548: メモリに残っていた画面も、前面に戻れば更新を終える。読み込み直しは、作成中のキットの待ちも失う。
    // SW の入れ替えでは失わない。待ちは「端末」を離れても残るので、新しい版を尋ねることは止めない（t556）。
    const newer = followNewerVersion({
      ask: updates.ask,
      stopped: () => app.permissionDiagnostic?.reason === "rules_mismatch",
      underWay: () => (focused ? approvalMayWait() : enrolling()),
      busy: () => pageKept() || approvalMayWait() || app.kitWait !== undefined,
    });
    const db = new Connection();
    // t511: 始まって終わらないメインの保存を持つのがこの画面かを、別の画面から分かるようにする。
    const recordHolder = startWriteMarks(db, "page", pageDocument);
    diagnostics = new WorkerDiagnostics(db);
    // B1: 3 秒を超えて終わらない保存の処理を localStorage に控え、前の文書の分を記録へ写す。
    const stopStallJournal = startStallJournal(pageDocument, diagnostics, recordHolder);
    // t544: ブラウザが自分で中断した保存と、新しい接続で続けた処理を数えられるようにする。
    const stopAbortRows = startAbortRows(diagnostics, { holder: "page", doc: pageDocument });
    // t534: 隠れるときに開いていた保存の取引を localStorage に控え、前の画面の分を記録へ写す。
    const stopHiddenPages = startHiddenPages(pageDocument, diagnostics);
    // 承認待ちの発見と案内の時刻の診断（R1d-2）。版 2 だけ。
    const stopApprovalDiagnostics =
      jobProtocol === 2 ? startApprovalPageDiagnostics(diagnostics) : () => {};
    const initialJob = confirmationJob(new URL(location.href));
    if (initialJob !== undefined)
      diagnostics.local("confirmation-route-committed", { job: initialJob, source: "load" });
    const stopLanding = startLanding();
    const stop = listenForConfirmationNavigation(worker, pageLocation, {
      shared: jobProtocol === 2,
      diagnostics,
      pendingLanding: () => pendingLanding,
      ...(window.rimeTap && { held: { tap: window.rimeTap, open: navigateLanding } }),
      report: (valid, job) => {
        diagnostics?.local(
          valid ? "click-page-received" : "click-page-ignored",
          job === undefined ? {} : { job },
        );
      },
    });
    window.rimeTap = null;
    if (jobProtocol === 2 || RIME_NOTIFICATION_PROBE) worker.startMessages?.();
    const clean = (): void => {
      if (document.visibilityState === "visible") {
        // t521: 入れ替わる途中の古い SW は起こさない。入れ替わったあとの controllerchange で、新しい SW に頼む。
        void updates.tell(CLEANUP_NOTIFICATIONS);
        if (diagnostics !== undefined) void recordAppState(diagnostics);
      }
    };
    clean();
    document.addEventListener("visibilitychange", clean);
    worker?.addEventListener("controllerchange", clean);
    const cleanupTimer = setInterval(() => {
      clean();
      newer.look();
    }, 30_000);
    return () => {
      document.removeEventListener("visibilitychange", clean);
      worker?.removeEventListener("controllerchange", clean);
      clearInterval(cleanupTimer);
      window.removeEventListener("load", updates.register);
      newer.stop();
      updates.stop();
      stop();
      stopLanding();
      stopApprovalDiagnostics();
      stopHiddenPages();
      stopStallJournal();
      stopAbortRows();
      diagnostics = undefined;
      db.close();
      observer?.stop();
      observer = undefined;
      app.close();
    };
  });
</script>

{#if blocked}
  <Unsupported reason={reason ?? "version"} />
{:else}
  <div class="shell">
    <header>
      <!-- Safari のタブではホームを開けないので、復旧の続きへ戻る。 -->
      <a class="brand" href={resolve(safariTab ? "/recover" : "/")}>
        <img src={asset("favicon.svg")} alt="" width="30" height="30" />
        {APP_NAME}
      </a>
    </header>
    <div class="body">
      {#if app.phase === "ready" && app.list?.repair_target_count !== undefined && page.url.pathname !== "/devices"}
        <RepairStatus count={app.list.repair_target_count} mode="banner" />
      {/if}
      <PermissionNotice />
      {#if approvalBanner !== undefined && !focused}
        <a
          class="banner"
          href={resolve(`/confirm?${approvalBanner.query}`)}
          onclick={() => {
            const job = confirmationJob(
              new URL(`/confirm?${approvalBanner?.query ?? ""}`, location.origin),
            );
            diagnostics?.local("confirmation-route-requested", {
              source: "banner",
              surface: "banner",
              route: landingRoute(location.pathname),
              doc: pageDocument,
              ...(job !== undefined && { job }),
            });
          }}
          aria-label={`承認待ち ${approvalBanner.count} 件`}
        >
          <Icon name="lock" size="l" />
          <span>
            <b>承認待ち {approvalBanner.count} 件</b>
            <span>タップして、内容を確かめてください</span>
          </span>
        </a>
      {:else if approvals.stalled && !focused}
        <p class="error" role="alert">承認待ちを確かめられません。{READ_STALLED_NOTICE}</p>
      {/if}
      {@render children()}
    </div>
    {#if harnessGate !== undefined}
      {#await harnessGate then gate}<gate.default />{/await}
    {/if}
    {#if app.phase === "ready" && !focused && !safariTab}
      <nav class="tabbar" aria-label="メインメニュー">
        {#each tabs as tab (tab.href)}
          <a
            href={resolve(tab.href)}
            aria-current={tab.match.some((path) => path === page.url.pathname) ? "page" : undefined}
          >
            <Icon name={tab.icon} />
            {tab.label}
          </a>
        {/each}
      </nav>
    {/if}
  </div>
{/if}
